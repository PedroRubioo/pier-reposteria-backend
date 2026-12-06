// Modo de una llave de Stripe: 'real' (live), 'prueba' (test) o null si
// falta o no tiene un formato conocido. Sirve para la secreta (sk_/rk_) y
// para la pública (pk_).
function modoLlaveStripe(llave) {
  if (typeof llave !== 'string') return null;
  if (/^(sk|rk|pk)_live_\w+$/.test(llave.trim())) return 'real';
  if (/^(sk|rk|pk)_test_\w+$/.test(llave.trim())) return 'prueba';
  return null;
}

module.exports = { modoLlaveStripe };
