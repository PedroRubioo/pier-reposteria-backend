const express = require('express');
const router = express.Router();
const axios = require('axios');
const { accesoVigente } = require('../middleware/usuarioVigente');
const { pool } = require('../config/database');
const { registrarAuditoria, recortar } = require('../utils/auditoria');
const { revisarRestauracion } = require('../utils/restauracionSQL');
const { fraseRespaldos, descifrarRespaldo } = require('../utils/cifradoRespaldo');
const { entradasZip, extraerEntrada } = require('../utils/zipSimple');
const zlib = require('zlib');

const GITHUB_REPO = 'PedroRubioo/pier-reposteria';
const WORKFLOW_FILE = 'backup-neon.yml';
const API_REPO = `https://api.github.com/repos/${GITHUB_REPO}`;

// Desde el 5-dic-2026 el workflow cifra cada respaldo (el repositorio es
// público) y lo sube como neon-backup-cifrado-<run>; los anteriores
// (neon-backup-<run>) vienen en claro y se entregan tal cual.
const PREFIJO_RESPALDO = 'neon-backup';
const PREFIJO_CIFRADO = 'neon-backup-cifrado-';
const PAGINAS_ARTEFACTOS = 10;
const LIMITE_DESCARGA = 200 * 1024 * 1024;

// Solo Dirección General, con el rol leído de la base (no el del JWT)
const SOLO_DIRECCION = accesoVigente(['direccion_general']);

function getGitHubHeaders() {
  return {
    'Authorization': `token ${process.env.GITHUB_TOKEN}`,
    'Accept': 'application/vnd.github.v3+json'
  };
}

// GitHub devuelve 100 artefactos por página y los del pipeline de seguridad
// también cuentan: se recorren varias páginas para no esconder respaldos.
async function artefactosDeRespaldo() {
  const lista = [];
  for (let pagina = 1; pagina <= PAGINAS_ARTEFACTOS; pagina++) {
    const { data } = await axios.get(`${API_REPO}/actions/artifacts?per_page=100&page=${pagina}`, {
      headers: getGitHubHeaders(),
      timeout: 20000,
    });
    lista.push(...data.artifacts.filter(a => a.name.startsWith(PREFIJO_RESPALDO) && !a.expired));
    if (data.artifacts.length < 100) break;
  }
  return lista;
}

// Cómo van los respaldos automáticos: si la programación sigue activa (GitHub
// la apaga tras 60 días sin actividad en un repositorio público), la última
// ejecución y el último respaldo bueno. Si GitHub no contesta: null.
async function estadoAutomatico() {
  try {
    const [flujo, ejecuciones] = await Promise.all([
      axios.get(`${API_REPO}/actions/workflows/${WORKFLOW_FILE}`, { headers: getGitHubHeaders(), timeout: 20000 }),
      axios.get(`${API_REPO}/actions/workflows/${WORKFLOW_FILE}/runs?per_page=30&exclude_pull_requests=true`, {
        headers: getGitHubHeaders(),
        timeout: 20000,
      }),
    ]);
    const corridas = ejecuciones.data.workflow_runs || [];
    const ultima = corridas.find(r => r.status === 'completed') || null;
    const ultimoExito = corridas.find(r => r.conclusion === 'success') || null;
    return {
      programacion_activa: flujo.data.state === 'active',
      en_curso: corridas.some(r => r.status !== 'completed'),
      ultima: ultima ? { resultado: ultima.conclusion, fecha: ultima.updated_at, url: ultima.html_url } : null,
      ultimo_exito: ultimoExito ? ultimoExito.updated_at : null,
    };
  } catch (error) {
    console.error('Error al consultar el estado de los respaldos:', error.message);
    return null;
  }
}

router.get('/list', SOLO_DIRECCION, async (req, res) => {
  try {
    const [artefactos, automatico] = await Promise.all([artefactosDeRespaldo(), estadoAutomatico()]);
    const backups = artefactos
      .map(a => ({
        id: a.id,
        nombre: a.name,
        creado: new Date(a.created_at).toLocaleString('es-MX', {
          timeZone: 'America/Mexico_City',
          day: '2-digit', month: '2-digit', year: 'numeric',
          hour: '2-digit', minute: '2-digit'
        }),
        tamaño: (a.size_in_bytes / 1024).toFixed(2) + ' KB',
        url: a.archive_download_url,
        cifrado: a.name.startsWith(PREFIJO_CIFRADO)
      }));
    res.json({ success: true, backups, automatico });
  } catch (error) {
    console.error('Error en /list:', error.message);
    res.status(500).json({ success: false, message: 'Error al obtener backups' });
  }
});

// Respaldo cifrado + llave configurada en el servidor: se baja el ZIP, se
// descifra la copia SQL y se entrega como .sql. Sin llave, o si el respaldo es
// de antes del cifrado, se entrega el ZIP tal como lo guarda GitHub.
router.get('/download/:id', SOLO_DIRECCION, async (req, res) => {
  if (!/^\d{1,20}$/.test(req.params.id)) {
    return res.status(400).json({ success: false, message: 'Respaldo no válido' });
  }
  try {
    const { data: artefacto } = await axios.get(`${API_REPO}/actions/artifacts/${req.params.id}`, {
      headers: getGitHubHeaders(),
      timeout: 20000,
    });
    if (!artefacto.name.startsWith(PREFIJO_RESPALDO) || artefacto.expired) {
      return res.status(404).json({ success: false, message: 'Respaldo no encontrado' });
    }
    const frase = fraseRespaldos();
    if (artefacto.name.startsWith(PREFIJO_CIFRADO) && frase) {
      const { data } = await axios.get(`${API_REPO}/actions/artifacts/${req.params.id}/zip`, {
        headers: getGitHubHeaders(),
        responseType: 'arraybuffer',
        maxContentLength: LIMITE_DESCARGA,
        timeout: 120000,
      });
      const zip = Buffer.from(data);
      const entrada = entradasZip(zip).find(e => /^respaldo-\d{8}-\d{6}\.sql\.gz\.enc$/.test(e.nombre));
      if (!entrada) throw new Error('El respaldo no trae la copia SQL');
      let sql;
      try {
        sql = zlib.gunzipSync(descifrarRespaldo(extraerEntrada(zip, entrada), frase));
      } catch (error) {
        console.error('Error al descifrar el respaldo:', error.message);
        return res.status(500).json({
          success: false,
          message: 'No se pudo descifrar el respaldo: la llave del servidor no corresponde con la de GitHub o el archivo está dañado.',
        });
      }
      registrarAuditoria({ usuario_id: req.user.userId, accion: 'Descargó respaldo', entidad: 'backup', entidad_id: null, detalles: `artefacto ${req.params.id} (descifrado)`, ip: req.ip });
      res.setHeader('Content-Type', 'application/sql; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename=${entrada.nombre.replace(/\.gz\.enc$/, '')}`);
      return res.send(sql);
    }
    const response = await axios({
      method: 'get',
      url: `${API_REPO}/actions/artifacts/${req.params.id}/zip`,
      headers: getGitHubHeaders(),
      responseType: 'stream'
    });
    // Los ids de artefactos de GitHub no caben en integer: van en detalles
    registrarAuditoria({ usuario_id: req.user.userId, accion: 'Descargó respaldo', entidad: 'backup', entidad_id: null, detalles: `artefacto ${req.params.id}`, ip: req.ip });
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename=backup-${req.params.id}.zip`);
    response.data.pipe(res);
  } catch (error) {
    console.error('Error en /download:', error.message);
    if (res.headersSent) return res.end();
    res.status(error.response?.status === 404 ? 404 : 500).json({
      success: false,
      message: error.response?.status === 404 ? 'Respaldo no encontrado' : 'Error al descargar'
    });
  }
});

router.delete('/delete/:id', SOLO_DIRECCION, async (req, res) => {
  try {
    await axios.delete(
      `https://api.github.com/repos/${GITHUB_REPO}/actions/artifacts/${req.params.id}`,
      { headers: getGitHubHeaders() }
    );
    registrarAuditoria({ usuario_id: req.user.userId, accion: 'Eliminó respaldo', entidad: 'backup', entidad_id: null, detalles: `artefacto ${req.params.id}`, ip: req.ip });
    res.json({ success: true, message: 'Backup eliminado' });
  } catch (error) {
    console.error('Error en /delete:', error.message);
    res.status(error.response?.status === 404 ? 404 : 500).json({
      success: false,
      message: error.response?.status === 404 ? 'Backup no encontrado' : 'Error al eliminar'
    });
  }
});

router.post('/generar', SOLO_DIRECCION, async (req, res) => {
  try {
    // Si GitHub apagó la programación por inactividad, esto la vuelve a encender
    await axios.put(`${API_REPO}/actions/workflows/${WORKFLOW_FILE}/enable`, null, { headers: getGitHubHeaders(), timeout: 20000 })
      .catch(error => console.error('No se pudo reactivar la programación de respaldos:', error.message));
    await axios.post(
      `https://api.github.com/repos/${GITHUB_REPO}/actions/workflows/${WORKFLOW_FILE}/dispatches`,
      { ref: 'main' },
      { headers: getGitHubHeaders() }
    );
    registrarAuditoria({ usuario_id: req.user.userId, accion: 'Generó respaldo', entidad: 'backup', entidad_id: null, detalles: 'manual', ip: req.ip });
    res.json({ success: true, message: 'Respaldo iniciado. Se revisa y se prueba antes de guardarse: aparecerá en la lista en unos 3 minutos.' });
  } catch (error) {
    console.error('Error en /generar:', error.message);
    res.status(500).json({ success: false, message: 'Error al generar respaldo' });
  }
});

router.get('/tablas', SOLO_DIRECCION, async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT table_name FROM information_schema.tables 
      WHERE table_schema = 'core' ORDER BY table_name
    `);
    const tablas = [];
    for (const row of result.rows) {
      try {
        const countResult = await pool.query(`SELECT COUNT(*) as total FROM core.${row.table_name}`);
        tablas.push({ nombre: row.table_name, registros: parseInt(countResult.rows[0].total) });
      } catch (e) {
        tablas.push({ nombre: row.table_name, registros: 0 });
      }
    }
    res.json({ success: true, tablas });
  } catch (error) {
    console.error('Error en /tablas:', error.message);
    res.status(500).json({ success: false, message: 'Error al listar tablas' });
  }
});

router.post('/backup-selectivo', SOLO_DIRECCION, async (req, res) => {
  try {
    const { tablas } = req.body;
    if (!tablas || !Array.isArray(tablas) || tablas.length === 0) {
      return res.status(400).json({ success: false, message: 'Selecciona al menos una tabla' });
    }
    const validTables = await pool.query(
      `SELECT table_name FROM information_schema.tables WHERE table_schema = 'core' AND table_name = ANY($1)`,
      [tablas]
    );
    const tablasValidas = validTables.rows.map(r => r.table_name);
    if (tablasValidas.length === 0) {
      return res.status(400).json({ success: false, message: 'Ninguna tabla válida' });
    }
    let sql = `-- BACKUP SELECTIVO - Pier Repostería\n`;
    sql += `-- Fecha: ${new Date().toLocaleString('es-MX', { timeZone: 'America/Mexico_City' })}\n`;
    sql += `-- Tablas: ${tablasValidas.join(', ')}\n\n`;
    for (const tabla of tablasValidas) {
      const columns = await pool.query(
        `SELECT column_name FROM information_schema.columns WHERE table_schema = 'core' AND table_name = $1 ORDER BY ordinal_position`,
        [tabla]
      );
      const cols = columns.rows.map(c => c.column_name);
      const data = await pool.query(`SELECT * FROM core.${tabla}`);
      sql += `-- core.${tabla} (${data.rows.length} registros)\n`;
      for (const row of data.rows) {
        const values = cols.map(col => {
          const val = row[col]; // eslint-disable-line security/detect-object-injection
          if (val === null) return 'NULL';
          if (typeof val === 'boolean') return val ? 'TRUE' : 'FALSE';
          if (typeof val === 'number') return val;
          if (val instanceof Date) return `'${val.toISOString()}'`;
          if (typeof val === 'object') return `'${JSON.stringify(val).replace(/'/g, "''")}'`;
          return `'${String(val).replace(/'/g, "''")}'`;
        });
        sql += `INSERT INTO core.${tabla} (${cols.join(', ')}) VALUES (${values.join(', ')});\n`;
      }
      sql += `\n`;
    }
    // La lista sale de information_schema, no del body
    registrarAuditoria({ usuario_id: req.user.userId, accion: 'Descargó respaldo selectivo', entidad: 'backup', entidad_id: null, detalles: `${tablasValidas.length} tablas: ${tablasValidas.join(', ').slice(0, 150)}`, ip: req.ip });
    res.setHeader('Content-Type', 'application/sql');
    res.setHeader('Content-Disposition', `attachment; filename=backup-selectivo-${Date.now()}.sql`);
    res.send(sql);
  } catch (error) {
    console.error('Error en /backup-selectivo:', error.message);
    res.status(500).json({ success: false, message: 'Error al generar backup selectivo' });
  }
});

router.post('/restaurar', SOLO_DIRECCION, async (req, res) => {
  try {
    const { sql } = req.body;
    if (!sql || typeof sql !== 'string' || sql.trim().length === 0) {
      return res.status(400).json({ success: false, message: 'El contenido SQL es requerido' });
    }
    // Solo INSERT INTO core.<tabla> (más BEGIN, COMMIT y SET, que no se ejecutan)
    const revision = revisarRestauracion(sql);
    if (revision.error) return res.status(400).json({ success: false, message: revision.error });
    const tablasCore = await pool.query(
      `SELECT table_name FROM information_schema.tables WHERE table_schema = 'core' AND table_type = 'BASE TABLE'`
    );
    const existentes = new Set(tablasCore.rows.map(r => r.table_name));
    const desconocida = revision.inserciones.find(s => !existentes.has(s.tabla));
    if (desconocida) return res.status(400).json({ success: false, message: `La tabla core.${desconocida.tabla} no existe` });

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      // Las comillas se leen como en la revisión: la barra invertida es texto
      await client.query('SET LOCAL standard_conforming_strings = on');
      const resultado = await client.query(revision.inserciones.map(s => s.texto).join(';\n'));
      await client.query('COMMIT');
      const filas = (Array.isArray(resultado) ? resultado : [resultado]).reduce((suma, r) => suma + (r.rowCount || 0), 0);
      // Solo el tamaño: el SQL completo jamás va a la bitácora
      registrarAuditoria({ usuario_id: req.user.userId, accion: 'Restauró respaldo', entidad: 'backup', entidad_id: null, detalles: `${sql.length} caracteres de SQL · ${revision.inserciones.length} sentencias INSERT · ${filas} registros`, ip: req.ip });
      res.json({ success: true, message: `Respaldo restaurado: ${filas} registro${filas === 1 ? '' : 's'} insertado${filas === 1 ? '' : 's'}` });
    } catch (queryError) {
      await client.query('ROLLBACK');
      registrarAuditoria({ usuario_id: req.user.userId, accion: 'Falló restauración de respaldo', entidad: 'backup', entidad_id: null, detalles: `${sql.length} caracteres de SQL · ${recortar(queryError.message, 80)}`, ip: req.ip });
      res.status(400).json({ success: false, message: `Error en SQL: ${queryError.message.substring(0, 200)}` });
    } finally {
      client.release();
    }
  } catch (error) {
    console.error('Error en /restaurar:', error.message);
    res.status(500).json({ success: false, message: 'Error al restaurar' });
  }
});

module.exports = router;