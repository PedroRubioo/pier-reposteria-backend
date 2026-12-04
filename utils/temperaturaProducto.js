// utils/temperaturaProducto.js — Bebidas que se sirven frías o calientes
//
// Un producto con opcion_temperatura deja que el cliente elija (migración
// 013). Caliente cuesta lo de siempre (precio_chico / precio_grande); fría
// cuesta lo mismo, salvo que el producto tenga precio_frio_chico (y
// precio_frio_grande si tiene tamaño grande). Lo usan el carrito, el cobro
// y el alta y la edición de productos. Funciones puras.

const TEMPERATURAS = ['caliente', 'fria'];
const MAX_PRECIO = 99999.99;

const tiene = (valor) => valor !== null && valor !== undefined;

/** Precio de lista de un renglón, antes de promociones, según tamaño y temperatura */
function precioDeLista(producto, tamano, temperatura) {
  const grande = tamano === 'grande' && tiene(producto.precio_grande);
  const fria = temperatura === 'fria' && producto.opcion_temperatura === true && tiene(producto.precio_frio_chico);
  if (fria && !grande) return Number(producto.precio_frio_chico);
  if (fria && tiene(producto.precio_frio_grande)) return Number(producto.precio_frio_grande);
  return Number(grande ? producto.precio_grande : producto.precio_chico);
}

/** Lo que el renglón del pedido guarda: la elegida, 'sin_elegir' si la pedía y no llegó, o null */
function temperaturaDelPedido(producto, temperatura) {
  if (producto.opcion_temperatura !== true) return null;
  return TEMPERATURAS.includes(temperatura) ? temperatura : 'sin_elegir';
}

/** Precio positivo con dos decimales; null si no lo es */
function precioValido(valor) {
  const n = typeof valor === 'string' && valor.trim() !== '' ? Number(valor) : valor;
  if (typeof n !== 'number' || !Number.isFinite(n) || n <= 0 || n > MAX_PRECIO) return null;
  return Math.round(n * 100) / 100;
}

/**
 * Opción fría o caliente del cuerpo de POST/PUT /productos:
 * { opcion_temperatura, mismo_precio_temperatura (por omisión true),
 *   precio_frio_chico, precio_frio_grande }. precioGrande: el precio grande
 * con el que queda el producto (null si no tiene). Devuelve { cambia: false }
 * si el cuerpo no trae la opción, { error } o
 * { cambia: true, opcion, frioChico, frioGrande }.
 */
function leerOpcionTemperatura(cuerpo, precioGrande) {
  if (!cuerpo || !Object.prototype.hasOwnProperty.call(cuerpo, 'opcion_temperatura')) return { cambia: false };
  if (typeof cuerpo.opcion_temperatura !== 'boolean') {
    return { error: 'La opción fría o caliente debe ser verdadero o falso' };
  }
  const sinPrecioFrio = { cambia: true, opcion: cuerpo.opcion_temperatura, frioChico: null, frioGrande: null };
  if (!cuerpo.opcion_temperatura || cuerpo.mismo_precio_temperatura !== false) return sinPrecioFrio;

  const frioChico = precioValido(cuerpo.precio_frio_chico);
  if (frioChico === null) return { error: 'Escribe el precio de la bebida fría' };
  let frioGrande = null;
  if (tiene(precioGrande)) {
    frioGrande = precioValido(cuerpo.precio_frio_grande);
    if (frioGrande === null) return { error: 'Escribe el precio de la bebida fría en tamaño grande' };
  }
  return { cambia: true, opcion: true, frioChico, frioGrande };
}

module.exports = { TEMPERATURAS, precioDeLista, temperaturaDelPedido, leerOpcionTemperatura };
