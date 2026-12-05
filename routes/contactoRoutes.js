// routes/contactoRoutes.js — Mensajes del formulario «Envíanos un mensaje» (/contacto)
//
// El mensaje se guarda en core.tblcontacto_mensajes y llega al negocio por
// dos vías: un correo al buzón configurado en Contacto (con «responder a» el
// cliente, para contestarle directo) y un aviso en la campana de dirección,
// gerencia y empleados. El personal lo contesta desde el panel
// (POST /:id/responder): correo al cliente y aviso en su cuenta, si tiene.
// Exento del sanitizador global: aquí se valida campo
// por campo, el SQL es parametrizado, el correo escapa el HTML y React escapa
// al mostrar.
const express = require('express');
const validator = require('validator');
const router = express.Router();
const { pool } = require('../config/database');
const { verifyToken, verifyRole } = require('../middleware/auth');
const { notificarRoles, enviarEmailNotificacion } = require('../services/notificacionHelper');
const { registrarAuditoria } = require('../utils/auditoria');

// Opciones de «tipo de producto», con su nombre legible. La web manda la
// clave ('cafeteria') y la app Flutter la etiqueta ('Cafetería',
// 'Información general'): las dos se normalizan a la misma clave.
const TIPOS_PRODUCTO = new Map([
  ['pasteles', 'Pasteles'],
  ['roscas', 'Roscas'],
  ['pays', 'Pays'],
  ['postres', 'Postres'],
  ['cafeteria', 'Cafetería'],
  ['otro', 'Otro'],
  // Solo en la app
  ['informacion_general', 'Información general'],
  ['pedidos', 'Pedidos'],
  ['reembolsos', 'Reembolsos'],
  ['sugerencias', 'Sugerencias'],
  ['quejas', 'Quejas'],
]);
const claveTipo = (valor) => valor.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim().replace(/\s+/g, '_');
const ROLES_AVISO = ['direccion_general', 'gerencia', 'empleado'];
const MENSAJE_RECIBIDO = 'Recibimos tu mensaje. Te responderemos pronto.';

// Antiabuso: hasta 5 mensajes por IP cada 15 minutos (en memoria, como los
// demás límites del backend)
const VENTANA_MS = 15 * 60 * 1000;
const MAX_POR_VENTANA = 5;
const enviosPorIp = new Map();
setInterval(() => {
  const corte = Date.now() - VENTANA_MS;
  for (const [ip, marcas] of enviosPorIp) {
    const vigentes = marcas.filter((t) => t > corte);
    if (vigentes.length) enviosPorIp.set(ip, vigentes);
    else enviosPorIp.delete(ip);
  }
}, 10 * 60 * 1000).unref();

function excedeLimite(ip) {
  const ahora = Date.now();
  const marcas = (enviosPorIp.get(ip) || []).filter((t) => t > ahora - VENTANA_MS);
  if (marcas.length >= MAX_POR_VENTANA) {
    enviosPorIp.set(ip, marcas);
    return true;
  }
  marcas.push(ahora);
  enviosPorIp.set(ip, marcas);
  return false;
}

const texto = (valor) => (typeof valor === 'string' ? valor.normalize('NFC').replace(/\r\n?/g, '\n').trim() : '');
const escaparHtml = (s) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

/** Correo del negocio: el de Contacto; si no hay, el general */
async function buzonDelNegocio() {
  const { rows } = await pool.query(
    `SELECT valor #>> '{}' AS email FROM core.tblconfiguracion_sistema
     WHERE (seccion = 'contacto' AND clave = 'email') OR (seccion = 'general' AND clave = 'email_contacto')
     ORDER BY (seccion = 'contacto') DESC
     LIMIT 1`
  );
  const email = rows[0] ? rows[0].email : null;
  return email && validator.isEmail(email) ? email : null;
}

/** Aviso en la campana del personal y correo al buzón; nunca lanza */
async function avisarAlNegocio({ id, nombre, email, telefono, tipo, mensaje }) {
  const tipoLegible = tipo ? TIPOS_PRODUCTO.get(tipo) : null;
  const datos = [email, telefono, tipoLegible].filter(Boolean).join(' · ');
  let buzon = null;
  try {
    buzon = await buzonDelNegocio();
  } catch (error) {
    console.error('Contacto: no se pudo leer el buzón del negocio:', error.message);
  }

  const filas = [
    ['Nombre', nombre],
    ['Correo', email],
    ['Teléfono', telefono],
    ['Le interesa', tipoLegible],
  ].filter(([, valor]) => valor);
  const contenido = `
    <h2>Nuevo mensaje desde la página de contacto</h2>
    <div class="highlight-box">
      ${filas.map(([etiqueta, valor]) => `<p style="margin:4px 0"><strong>${etiqueta}:</strong> ${escaparHtml(valor)}</p>`).join('')}
    </div>
    <p style="white-space:pre-line">${escaparHtml(mensaje)}</p>`;

  const [avisos, correo] = await Promise.all([
    notificarRoles(ROLES_AVISO, {
      tipo: 'aviso',
      titulo: `Mensaje de contacto: ${nombre}`.slice(0, 200),
      mensaje: `${datos}\n${mensaje}`,
    }),
    buzon
      ? enviarEmailNotificacion({
        email: buzon,
        nombre: 'Pier Repostería',
        asunto: `Nuevo mensaje de contacto de ${nombre}`,
        contenido,
        responderA: { email, nombre },
        pie: 'Responde a este correo para contestarle directamente al cliente.',
      })
      : Promise.resolve(false),
  ]);
  if (!avisos && !correo) console.error(`Contacto: el mensaje ${id} se guardó, pero no se pudo avisar por campana ni por correo`);
}

// Enviar mensaje de contacto (público)
router.post('/', async (req, res) => {
  const cuerpo = req.body && typeof req.body === 'object' ? req.body : {};

  // Trampa para bots: un campo oculto que una persona nunca llena
  if (texto(cuerpo.sitio_web)) return res.status(201).json({ success: true, message: MENSAJE_RECIBIDO });

  const nombre = texto(cuerpo.nombre).replace(/\s+/g, ' ');
  const email = texto(cuerpo.email).toLowerCase();
  const telefono = texto(cuerpo.telefono).replace(/[\s().-]/g, '');
  const tipo = claveTipo(texto(cuerpo.tipo_producto));
  const mensaje = texto(cuerpo.mensaje).replace(/\n{3,}/g, '\n\n');

  const errores = [];
  if (nombre.length < 2 || nombre.length > 80) errores.push('Escribe tu nombre (de 2 a 80 caracteres).');
  if (email.length > 120 || !validator.isEmail(email)) errores.push('Escribe un correo válido.');
  if (telefono && !/^(\+?52)?\d{10}$/.test(telefono)) errores.push('El teléfono debe tener 10 dígitos.');
  if (tipo && !TIPOS_PRODUCTO.has(tipo)) errores.push('Elige un tipo de producto de la lista.');
  if (mensaje.length < 10 || mensaje.length > 2000) errores.push('Escribe un mensaje de 10 a 2000 caracteres.');
  if (errores.length) return res.status(400).json({ success: false, message: errores[0], errores });

  // Solo cuentan los mensajes válidos: un error al escribir no gasta el límite
  if (excedeLimite(req.ip)) {
    return res.status(429).json({ success: false, message: 'Ya recibimos varios mensajes desde tu conexión. Espera unos minutos o escríbenos por WhatsApp.' });
  }

  const telefono10 = telefono ? telefono.slice(-10) : null;
  let id;
  try {
    const result = await pool.query(
      `INSERT INTO core.tblcontacto_mensajes (nombre, email, telefono, tipo_producto, mensaje, leido, created_at)
       VALUES ($1, $2, $3, $4, $5, false, NOW()) RETURNING id`,
      [nombre, email, telefono10, tipo || null, mensaje]
    );
    id = result.rows[0].id;
  } catch (error) {
    console.error('Error POST /contacto:', error.message);
    return res.status(500).json({ success: false, message: 'No pudimos enviar tu mensaje. Inténtalo de nuevo o escríbenos por WhatsApp.' });
  }

  // Ya quedó guardado: los avisos no frenan la respuesta
  res.status(201).json({ success: true, message: MENSAJE_RECIBIDO });
  avisarAlNegocio({ id, nombre, email, telefono: telefono10, tipo, mensaje }).catch((error) => {
    console.error('Contacto: error al avisar al negocio:', error.message);
  });
});

// Cuenta de cliente activa con el correo del remitente (para dejarle el aviso)
const SQL_CUENTA_CLIENTE = `(SELECT u.id FROM core.tblusuarios u
   WHERE LOWER(u.email) = LOWER(m.email) AND u.rol = 'cliente' AND u.activo
   ORDER BY u.id LIMIT 1)`;

// Listar mensajes (empleado+). Además de las columnas de la tabla: quién
// respondió y si el remitente tiene cuenta (ahí también le llega el aviso)
router.get('/', verifyToken, verifyRole('empleado', 'gerencia', 'direccion_general'), async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT m.*,
             NULLIF(TRIM(CONCAT_WS(' ', r.nombre, r.apellido)), '') AS respondido_por_nombre,
             ${SQL_CUENTA_CLIENTE} IS NOT NULL AS tiene_cuenta
        FROM core.tblcontacto_mensajes m
        LEFT JOIN core.tblusuarios r ON r.id = m.respondido_por
       ORDER BY m.created_at DESC`);
    res.json({ success: true, mensajes: result.rows });
  } catch (error) {
    console.error('Error GET /contacto:', error.message);
    res.status(500).json({ success: false, message: 'Error al obtener mensajes' });
  }
});

// Marcar como leído
router.put('/:id/leer', verifyToken, verifyRole('empleado', 'gerencia', 'direccion_general'), async (req, res) => {
  try {
    await pool.query('UPDATE core.tblcontacto_mensajes SET leido = true WHERE id = $1', [req.params.id]);
    res.json({ success: true, message: 'Marcado como leído' });
  } catch (error) {
    console.error('Error PUT /contacto/:id/leer:', error.message);
    res.status(500).json({ success: false, message: 'Error al marcar' });
  }
});

// Responder desde el panel (empleado+). La respuesta le llega al remitente
// por correo, desde la cuenta de Pier, y además como aviso en su cuenta si
// tiene una de cliente con ese correo. Si no le llega por ninguna de las dos
// vías no se guarda. Responder de nuevo reemplaza la respuesta guardada.
const LARGO_MIN_RESPUESTA = 10;
const LARGO_MAX_RESPUESTA = 2000;
const TITULO_AVISO = 'Respuesta a tu mensaje de contacto';
const formatoFecha = new Intl.DateTimeFormat('es-MX', { dateStyle: 'long', timeStyle: 'short', timeZone: 'America/Mexico_City' });

router.post('/:id/responder', verifyToken, verifyRole('empleado', 'gerencia', 'direccion_general'), async (req, res) => {
  if (!/^\d{1,9}$/.test(req.params.id)) return res.status(404).json({ success: false, message: 'Mensaje no encontrado' });
  const respuesta = texto(req.body && req.body.respuesta);
  if (respuesta.length < LARGO_MIN_RESPUESTA || respuesta.length > LARGO_MAX_RESPUESTA) {
    return res.status(400).json({
      success: false,
      message: `Escribe una respuesta de ${LARGO_MIN_RESPUESTA} a ${LARGO_MAX_RESPUESTA} caracteres.`,
    });
  }

  let mensaje;
  try {
    const { rows } = await pool.query(
      `SELECT m.id, m.nombre, m.email, m.mensaje, m.created_at, ${SQL_CUENTA_CLIENTE} AS cliente_id
         FROM core.tblcontacto_mensajes m WHERE m.id = $1`,
      [Number(req.params.id)]
    );
    if (rows.length === 0) return res.status(404).json({ success: false, message: 'Mensaje no encontrado' });
    mensaje = rows[0];
  } catch (error) {
    console.error('Error POST /contacto/:id/responder (lectura):', error.message);
    return res.status(500).json({ success: false, message: 'No se pudo enviar la respuesta. Inténtalo de nuevo.' });
  }

  // 1. Correo (llamada externa: fuera de la transacción). Si el cliente le
  //    contesta al correo, le llega al buzón del negocio.
  let buzon = null;
  try {
    buzon = await buzonDelNegocio();
  } catch (error) {
    console.error('Contacto: no se pudo leer el buzón del negocio:', error.message);
  }
  const primerNombre = mensaje.nombre.trim().split(/\s+/)[0] || mensaje.nombre;
  const correo = await enviarEmailNotificacion({
    email: mensaje.email,
    nombre: mensaje.nombre,
    asunto: 'Respuesta a tu mensaje · Pier Repostería',
    contenido: `
      <h2>Hola, ${escaparHtml(primerNombre)}</h2>
      <p style="white-space:pre-line">${escaparHtml(respuesta)}</p>
      <div class="highlight-box">
        <p style="margin:0 0 4px"><strong>Tu mensaje del ${escaparHtml(formatoFecha.format(new Date(mensaje.created_at)))}:</strong></p>
        <p style="margin:0;white-space:pre-line">${escaparHtml(mensaje.mensaje)}</p>
      </div>`,
    responderA: buzon ? { email: buzon, nombre: 'Pier Repostería' } : null,
    pie: buzon ? 'Si quieres agregar algo, responde a este correo.' : undefined,
  });

  if (!correo && !mensaje.cliente_id) {
    return res.status(502).json({
      success: false,
      message: 'No se pudo enviar el correo y esta persona no tiene cuenta en Pier. Inténtalo de nuevo o usa «Responder por correo».',
    });
  }

  // 2. Aviso en su cuenta y respuesta guardada, juntos
  const cliente = await pool.connect();
  try {
    await cliente.query('BEGIN');
    if (mensaje.cliente_id) {
      await cliente.query(
        `INSERT INTO core.tblnotificaciones (usuario_id, tipo, titulo, mensaje, leida, created_at)
         VALUES ($1, 'aviso', $2, $3, false, NOW())`,
        [mensaje.cliente_id, TITULO_AVISO, respuesta]
      );
    }
    const { rows } = await cliente.query(
      `UPDATE core.tblcontacto_mensajes
          SET respuesta = $1, respondido_por = $2, respondido_at = NOW(), leido = true
        WHERE id = $3
      RETURNING respuesta, respondido_por, respondido_at, leido`,
      [respuesta, req.user.userId, mensaje.id]
    );
    await cliente.query('COMMIT');
    registrarAuditoria({
      usuario_id: req.user.userId,
      accion: 'Respondió mensaje de contacto',
      entidad: 'contacto_mensaje',
      entidad_id: mensaje.id,
      detalles: `${mensaje.nombre} <${mensaje.email}>${correo ? ' · correo' : ''}${mensaje.cliente_id ? ' · aviso en su cuenta' : ''}`,
      ip: req.ip,
    });
    res.json({
      success: true,
      message: 'Respuesta enviada',
      mensaje: rows[0],
      entregas: { correo, aviso: Boolean(mensaje.cliente_id) },
    });
  } catch (error) {
    await cliente.query('ROLLBACK').catch(() => {});
    console.error('Error POST /contacto/:id/responder:', error.message);
    res.status(500).json({
      success: false,
      message: correo
        ? 'El correo se envió, pero no se pudo guardar la respuesta. Recarga la página antes de volver a enviarla.'
        : 'No se pudo enviar la respuesta. Inténtalo de nuevo.',
    });
  } finally {
    cliente.release();
  }
});

module.exports = router;
