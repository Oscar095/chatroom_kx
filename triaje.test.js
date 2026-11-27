// Pruebas de la decisión del triaje de leads.
//
//   cd chatroom && node triaje.test.js
//
// No usa ninguna librería ni toca la base: decidir() es una función pura. Existe
// porque una decisión equivocada del triaje es un error MUDO: no lanza
// excepción, solo mueve o archiva una conversación que no debía.
const { decidir } = require('./triaje');

let fallos = 0;
const ok = (nombre, real, esperado) => {
    const bien = JSON.stringify(real) === JSON.stringify(esperado);
    if (!bien) fallos++;
    console.log((bien ? '  ok   ' : '  FALLA') + '  ' + nombre +
        (bien ? '' : `\n         esperado ${JSON.stringify(esperado)}, dio ${JSON.stringify(real)}`));
};

const VISTO = '2026-11-26T20:41:13.852-05:00';
const MISMO_EN_UTC = '2026-11-27T01:41:13.852Z';
const DESPUES = '2026-11-27T09:15:00.000Z';
const contacto = { lastSeen: VISTO };
const chatNuevo = { _id: 'x', sessionId: '573000000000' };
const atender = { decision: 'atender', lastSeenVisto: MISMO_EN_UTC, motivo: 'Pide 2.000 vasos' };
const descartar = { decision: 'descartar', lastSeenVisto: MISMO_EN_UTC };

ok('atender en una tarjeta que nadie tocó se mueve a En proceso',
    decidir({ veredicto: atender, chat: chatNuevo, contacto }), { accion: 'mover', etapa: 'en_proceso' });
ok('descartar en una tarjeta que nadie tocó se archiva',
    decidir({ veredicto: descartar, chat: chatNuevo, contacto }), { accion: 'archivar' });
ok('seguir no hace nada',
    decidir({ veredicto: { decision: 'seguir', lastSeenVisto: MISMO_EN_UTC }, chat: chatNuevo, contacto }),
    { accion: 'omitir', razon: 'sin_accion' });
ok('un veredicto con error no hace nada',
    decidir({ veredicto: { decision: 'error' }, chat: chatNuevo, contacto }),
    { accion: 'omitir', razon: 'sin_accion' });
ok('el chat ya no existe',
    decidir({ veredicto: atender, chat: null, contacto }), { accion: 'omitir', razon: 'chat_no_existe' });

ok('una tarjeta que un asesor movió a cotización no se toca',
    decidir({ veredicto: atender, chat: { ...chatNuevo, pipeline: { etapa: 'cotizacion' } }, contacto }),
    { accion: 'omitir', razon: 'ya_movida' });
ok('una tarjeta que un asesor devolvió a Sin asignar tampoco',
    decidir({ veredicto: descartar, chat: { ...chatNuevo, pipeline: { etapa: 'sin_asignar',
        historial: [{ etapa: 'sin_asignar', desde: 'desiste', en: '2026-11-26T22:00:00Z', usuario: 'oscaro' }] } }, contacto }),
    { accion: 'omitir', razon: 'tocada_por_persona' });

ok('archivada y sin mensajes nuevos no se mueve',
    decidir({ veredicto: atender, chat: { ...chatNuevo, archivedAt: '2026-11-27T02:00:00Z' }, contacto }),
    { accion: 'omitir', razon: 'archivada' });
ok('archivada pero el cliente volvió a escribir: cuenta como abierta',
    decidir({ veredicto: { ...atender, lastSeenVisto: VISTO }, chat: { ...chatNuevo, archivedAt: '2026-11-26T12:00:00Z' }, contacto }),
    { accion: 'mover', etapa: 'en_proceso' });

ok('si el cliente escribió después del veredicto, se espera el siguiente',
    decidir({ veredicto: atender, chat: chatNuevo, contacto: { lastSeen: DESPUES } }),
    { accion: 'omitir', razon: 'cliente_escribio_despues' });
ok('un veredicto sin fecha con un contacto que sí la tiene no se aplica',
    decidir({ veredicto: { decision: 'descartar', lastSeenVisto: '' }, chat: chatNuevo, contacto }),
    { accion: 'omitir', razon: 'cliente_escribio_despues' });
ok('el mismo instante en -05:00 y en UTC cuenta como el mismo',
    decidir({ veredicto: { decision: 'descartar', lastSeenVisto: VISTO }, chat: chatNuevo, contacto: { lastSeen: MISMO_EN_UTC } }),
    { accion: 'archivar' });
ok('un chat sin contacto se decide con el veredicto',
    decidir({ veredicto: descartar, chat: chatNuevo, contacto: null }), { accion: 'archivar' });

console.log(fallos ? `\n${fallos} prueba(s) fallan` : '\ntodas las pruebas pasan');
process.exit(fallos ? 1 : 0);
