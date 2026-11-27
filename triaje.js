// El triaje de leads en modo activo: aplica los veredictos que el workflow de
// n8n «Pipeline - Triaje de leads» escribe cada hora en la colección `triaje`.
//
// n8n clasifica y el panel aplica, y no al revés, por la misma razón que el
// catálogo de etapas vive en server.js: la regla de cómo se mueve una tarjeta
// (historial, `desde`, sello de cierre) y de cómo se archiva una conversación
// tiene que existir en un solo lugar. n8n solo sabe hacer `$set` y tendría que
// llevar su propia copia de esa regla; así, además, no hay que abrirle a n8n
// una ruta del panel.
//
//   atender   -> la tarjeta pasa a «En proceso», con el motivo en la nota
//   descartar -> la conversación se archiva. Se reabre sola si el cliente
//                vuelve a escribir, cosa que «Desistió» no haría.
//   seguir    -> nada
//
// Se enciende con el documento `triaje` de la colección `ajustes`
// ({ activo: true }); `node mongo/triaje-activo.js on|off` lo cambia. Sin ese
// documento, o con activo: false, el flujo sigue en modo sombra: n8n anota
// veredictos y nadie los aplica.

const { ObjectId } = require('mongodb');

const COLECCION = 'triaje';
const AJUSTE = 'triaje';
const CADA_MS = 5 * 60 * 1000;
// Tope por pasada: si algo sale mal, el daño de una pasada queda acotado y la
// siguiente sigue donde quedó.
const TOPE = 200;
const USUARIO = 'ia';
// auditoria.registrar() lee el usuario de la petición; el triaje no tiene una.
const PETICION = { usuario: { usuario: USUARIO, nombre: 'Clasificador de leads' }, headers: {} };

// Una tarjeta que ninguna persona ha movido: sigue en «Sin asignar» y no tiene
// historial. Va en el filtro de cada escritura, para que una tarjeta que un
// asesor movió en el mismo instante no quede pisada.
const SIN_TOCAR = { $and: [
    { $or: [{ 'pipeline.etapa': { $exists: false } }, { 'pipeline.etapa': 'sin_asignar' }] },
    { $or: [{ 'pipeline.historial': { $exists: false } }, { 'pipeline.historial': { $size: 0 } }] }
] };

const aMs = v => {
    if (v == null || v === '') return null;
    const t = new Date(v).getTime();
    return Number.isFinite(t) ? t : null;
};

// Qué hacer con un veredicto, con el chat y el contacto tal como están ahora.
// Es una función pura: una decisión equivocada aquí no lanza ningún error, solo
// mueve o archiva lo que no debía. Por eso tiene sus pruebas en triaje.test.js.
function decidir({ veredicto, chat, contacto }) {
    if (!veredicto || !['atender', 'descartar'].includes(veredicto.decision)) {
        return { accion: 'omitir', razon: 'sin_accion' };
    }
    if (!chat) return { accion: 'omitir', razon: 'chat_no_existe' };

    const p = chat.pipeline || {};
    if (p.etapa && p.etapa !== 'sin_asignar') return { accion: 'omitir', razon: 'ya_movida' };
    if (Array.isArray(p.historial) && p.historial.length) {
        return { accion: 'omitir', razon: 'tocada_por_persona' };
    }

    // Archivada y sin mensajes nuevos: no hay nada que mover. Si el cliente
    // escribió después de archivarla, la conversación está reabierta y cuenta
    // como cualquier otra (es la misma regla de /api/sessions).
    const ultimo = aMs(contacto && contacto.lastSeen);
    const archivada = aMs(chat.archivedAt);
    if (archivada != null && !(ultimo != null && ultimo > archivada)) {
        return { accion: 'omitir', razon: 'archivada' };
    }

    // El veredicto vale para la conversación que leyó el modelo. Si el cliente
    // escribió después, se espera: n8n la vuelve a leer en la siguiente pasada.
    // Se comparan instantes y no textos, porque `lastSeen` llega en dos formatos.
    if (ultimo != null && aMs(veredicto.lastSeenVisto) !== ultimo) {
        return { accion: 'omitir', razon: 'cliente_escribio_despues' };
    }

    return veredicto.decision === 'atender'
        ? { accion: 'mover', etapa: 'en_proceso' }
        : { accion: 'archivar' };
}

// Una pasada: aplica los veredictos pendientes. `deps` trae del servidor las
// mismas funciones que usan las rutas, para que la regla no se duplique.
async function aplicarPendientes(deps) {
    const { db, moverTarjeta, archivarConversacion, etapaDe, auditoria, colecciones } = deps;

    const ajuste = await db.collection('ajustes').findOne({ _id: AJUSTE });
    if (!ajuste || ajuste.activo !== true) return { activo: false };

    // Pendiente = un veredicto con acción que nunca se aplicó, o uno que n8n
    // reescribió después de la última vez (el cliente volvió a escribir).
    const pendiente = { $or: [
        { aplicadoEn: { $exists: false } },
        { $expr: { $lt: ['$aplicadoEn', '$evaluadoEn'] } }
    ] };
    const veredictos = await db.collection(COLECCION)
        .find({ decision: { $in: ['atender', 'descartar'] }, ...pendiente })
        .sort({ evaluadoEn: 1 })
        .limit(TOPE)
        .toArray();

    const cuenta = { movidas: 0, archivadas: 0, omitidas: 0 };
    for (const v of veredictos) {
        let aplicado = 'omitido';
        let razon = null;
        const ref = v.coleccion + '/' + v.chatId;

        if (!colecciones.includes(v.coleccion) || !ObjectId.isValid(v.chatId)) {
            razon = 'referencia_invalida';
        } else {
            const chat = await db.collection(v.coleccion).findOne(
                { _id: new ObjectId(v.chatId) },
                { projection: { pipeline: 1, archivedAt: 1, sessionId: 1 } });
            const contacto = chat && chat.sessionId != null
                ? await db.collection('contacts').findOne(
                    { phone: String(chat.sessionId) }, { projection: { lastSeen: 1 } })
                : null;
            const d = decidir({ veredicto: v, chat, contacto });
            razon = d.razon || null;

            if (d.accion === 'mover') {
                // El motivo va a la nota para que el vendedor sepa por qué está
                // ahí sin abrir el chat. Si ya hay una nota, es del asesor y no
                // se toca.
                const nota = chat.pipeline && chat.pipeline.nota;
                const r = await moverTarjeta({
                    collection: v.coleccion, id: v.chatId, destino: etapaDe(d.etapa),
                    anterior: 'sin_asignar', usuario: USUARIO, condicion: SIN_TOCAR,
                    extraSet: nota ? null : {
                        'pipeline.nota': ('IA: ' + (v.motivo || '')).slice(0, 280),
                        'pipeline.notaPor': USUARIO
                    }
                });
                if (r) {
                    aplicado = d.etapa;
                    auditoria.registrar(PETICION, 'pipeline.mover', ref,
                        { de: 'sin_asignar', a: d.etapa, via: 'triaje', motivo: v.motivo || '' });
                } else {
                    razon = 'cambio_antes_de_escribir';
                }
            } else if (d.accion === 'archivar') {
                const mismoArchivo = chat.archivedAt
                    ? { archivedAt: chat.archivedAt } : { archivedAt: { $exists: false } };
                const r = await archivarConversacion({
                    collection: v.coleccion, id: v.chatId, usuario: USUARIO,
                    condicion: { $and: [SIN_TOCAR, mismoArchivo] }
                });
                if (r.modifiedCount === 1) {
                    aplicado = 'archivado';
                    auditoria.registrar(PETICION, 'chat.archivar', ref,
                        { via: 'triaje', motivo: v.motivo || '' });
                } else {
                    razon = 'cambio_antes_de_escribir';
                }
            }
        }

        if (aplicado === 'en_proceso') cuenta.movidas++;
        else if (aplicado === 'archivado') cuenta.archivadas++;
        else cuenta.omitidas++;

        // Se marca solo si sigue pendiente y es el mismo veredicto: si n8n lo
        // reescribió mientras tanto, o si otra instancia del panel ya lo
        // aplicó, esta marca no pisa la suya.
        await db.collection(COLECCION).updateOne(
            { _id: v._id, evaluadoEn: v.evaluadoEn, ...pendiente },
            { $set: { aplicadoEn: new Date().toISOString(), aplicado, razon } });
    }

    if (veredictos.length) {
        console.log(`[triaje] movidas ${cuenta.movidas}, archivadas ${cuenta.archivadas}, ` +
            `omitidas ${cuenta.omitidas}`);
    }
    return { activo: true, ...cuenta };
}

// Corre una pasada al arrancar y luego cada cinco minutos. Las pasadas no se
// solapan, y un error queda en la consola sin tumbar el panel.
function iniciar(deps) {
    let corriendo = false;
    const pasada = async () => {
        if (corriendo) return;
        corriendo = true;
        try {
            await aplicarPendientes(deps);
        } catch (err) {
            console.warn('[triaje] no se pudieron aplicar los veredictos:', err.message);
        } finally {
            corriendo = false;
        }
    };
    setTimeout(pasada, 30 * 1000);
    setInterval(pasada, CADA_MS);
}

module.exports = { decidir, aplicarPendientes, iniciar, AJUSTE, COLECCION };
