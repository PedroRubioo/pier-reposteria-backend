// Lector mínimo de ZIP para los artefactos de GitHub Actions (vienen siempre
// en .zip). Solo lee: entradas sin compresión (0) o deflate (8), sin ZIP64
// (los respaldos pesan unos MB). Los tamaños se toman del directorio central,
// que es el que trae los valores correctos aunque el ZIP se haya escrito en
// streaming.

const zlib = require('zlib');

const FIRMA_FIN = 0x06054b50;
const FIRMA_CENTRAL = 0x02014b50;
const FIRMA_LOCAL = 0x04034b50;

function entradasZip(zip) {
  let fin = -1;
  for (let i = zip.length - 22; i >= Math.max(0, zip.length - 22 - 0xffff); i--) {
    if (zip.readUInt32LE(i) === FIRMA_FIN) { fin = i; break; }
  }
  if (fin < 0) throw new Error('El archivo descargado no es un ZIP válido');
  const total = zip.readUInt16LE(fin + 10);
  let p = zip.readUInt32LE(fin + 16);
  const entradas = [];
  for (let n = 0; n < total; n++) {
    if (p + 46 > zip.length || zip.readUInt32LE(p) !== FIRMA_CENTRAL) throw new Error('ZIP dañado');
    const largoNombre = zip.readUInt16LE(p + 28);
    entradas.push({
      nombre: zip.toString('utf8', p + 46, p + 46 + largoNombre),
      metodo: zip.readUInt16LE(p + 10),
      comprimido: zip.readUInt32LE(p + 20),
      original: zip.readUInt32LE(p + 24),
      local: zip.readUInt32LE(p + 42),
    });
    p += 46 + largoNombre + zip.readUInt16LE(p + 30) + zip.readUInt16LE(p + 32);
  }
  return entradas;
}

function extraerEntrada(zip, entrada) {
  const l = entrada.local;
  if (entrada.comprimido === 0xffffffff || l + 30 > zip.length || zip.readUInt32LE(l) !== FIRMA_LOCAL) {
    throw new Error('ZIP dañado o no soportado');
  }
  const inicio = l + 30 + zip.readUInt16LE(l + 26) + zip.readUInt16LE(l + 28);
  const datos = zip.subarray(inicio, inicio + entrada.comprimido);
  let salida;
  if (entrada.metodo === 0) salida = datos;
  else if (entrada.metodo === 8) salida = zlib.inflateRawSync(datos);
  else throw new Error('ZIP con compresión no soportada');
  if (salida.length !== entrada.original) throw new Error('ZIP dañado');
  return salida;
}

module.exports = { entradasZip, extraerEntrada };
