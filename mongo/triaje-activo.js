// Enciende o apaga el modo activo del triaje de leads, sin desplegar nada.
//
//   cd chatroom && node mongo/triaje-activo.js          # muestra el estado
//   cd chatroom && node mongo/triaje-activo.js on       # aplica los veredictos
//   cd chatroom && node mongo/triaje-activo.js off      # vuelve a modo sombra
//
// El interruptor es el documento `triaje` de la colección `ajustes`, que
// triaje.js lee en cada pasada (cada cinco minutos): el panel no hay que
// reiniciarlo. Apagado, el workflow de n8n sigue anotando veredictos y nadie
// los aplica. Encenderlo aplica también los que se acumularon apagado.
//
// Además muestra cuántos veredictos hay y cuántos están pendientes, para saber
// qué va a pasar antes de encenderlo.
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env'), quiet: true });
const { MongoClient } = require('mongodb');
const { AJUSTE, COLECCION } = require('../triaje');

(async () => {
    const orden = (process.argv[2] || '').toLowerCase();
    if (orden && !['on', 'off'].includes(orden)) {
        console.error('uso: node mongo/triaje-activo.js [on|off]');
        process.exit(1);
    }
    const cli = new MongoClient(process.env.MONGO_URI);
    await cli.connect();
    const db = cli.db(process.env.MONGO_DB);

    if (orden) {
        await db.collection('ajustes').updateOne(
            { _id: AJUSTE },
            { $set: { activo: orden === 'on', cambiadoEn: new Date().toISOString(), cambiadoPor: 'script' } },
            { upsert: true });
    }

    const ajuste = await db.collection('ajustes').findOne({ _id: AJUSTE });
    const pendientes = await db.collection(COLECCION).aggregate([
        { $match: { decision: { $in: ['atender', 'descartar'] },
                    $or: [{ aplicadoEn: { $exists: false } }, { $expr: { $lt: ['$aplicadoEn', '$evaluadoEn'] } }] } },
        { $group: { _id: '$decision', n: { $sum: 1 } } }
    ]).toArray();
    const aplicados = await db.collection(COLECCION).aggregate([
        { $match: { aplicado: { $exists: true } } },
        { $group: { _id: { aplicado: '$aplicado', razon: '$razon' }, n: { $sum: 1 } } }
    ]).toArray();

    console.log('triaje activo:', ajuste && ajuste.activo === true ? 'sí' : 'no (modo sombra)',
        ajuste && ajuste.cambiadoEn ? '· cambiado el ' + ajuste.cambiadoEn : '');
    console.log('veredictos:', await db.collection(COLECCION).countDocuments());
    console.log('pendientes de aplicar:', pendientes.map(p => p._id + ' ' + p.n).join(', ') || 'ninguno');
    if (aplicados.length) {
        console.log('ya aplicados:', aplicados.map(a => a._id.aplicado + (a._id.razon ? ' (' + a._id.razon + ')' : '') + ' ' + a.n).join(', '));
    }
    await cli.close();
})().catch(e => { console.error(e.message); process.exit(1); });
