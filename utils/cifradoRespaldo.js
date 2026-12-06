// Descifra los respaldos automáticos de la base.
//
// El workflow del frontend (.github/workflows/backup-neon.yml) los cifra con
// .github/respaldos/cifrado.mjs: AES-256-GCM y llave scrypt de la frase
// BACKUP_ENCRYPTION_KEY. Este archivo lee el mismo formato:
//   "PIERBK01" (8 bytes) | sal (16) | iv (12) | datos cifrados | etiqueta GCM (16)
// GCM detecta cualquier alteración: si la llave o el archivo no cuadran, falla.

const crypto = require('crypto');

const MAGICO = Buffer.from('PIERBK01', 'ascii');
const LARGO_SAL = 16;
const LARGO_IV = 12;
const LARGO_ETIQUETA = 16;
const LARGO_ENCABEZADO = MAGICO.length + LARGO_SAL + LARGO_IV;
const LARGO_MINIMO_FRASE = 32;

/** La frase del servidor, o null si no está configurada (o es demasiado corta) */
function fraseRespaldos() {
  const frase = process.env.BACKUP_ENCRYPTION_KEY || '';
  return frase.length >= LARGO_MINIMO_FRASE ? frase : null;
}

function descifrarRespaldo(archivo, frase) {
  if (archivo.length < LARGO_ENCABEZADO + LARGO_ETIQUETA || !archivo.subarray(0, MAGICO.length).equals(MAGICO)) {
    throw new Error('El archivo no es un respaldo cifrado de Pier');
  }
  const encabezado = archivo.subarray(0, LARGO_ENCABEZADO);
  const sal = archivo.subarray(MAGICO.length, MAGICO.length + LARGO_SAL);
  const iv = archivo.subarray(MAGICO.length + LARGO_SAL, LARGO_ENCABEZADO);
  const etiqueta = archivo.subarray(archivo.length - LARGO_ETIQUETA);
  const llave = crypto.scryptSync(frase, sal, 32, { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  const descifrador = crypto.createDecipheriv('aes-256-gcm', llave, iv);
  descifrador.setAAD(encabezado);
  descifrador.setAuthTag(etiqueta);
  try {
    return Buffer.concat([descifrador.update(archivo.subarray(LARGO_ENCABEZADO, archivo.length - LARGO_ETIQUETA)), descifrador.final()]);
  } catch {
    throw new Error('La llave de respaldos no corresponde o el archivo está dañado');
  }
}

module.exports = { fraseRespaldos, descifrarRespaldo };
