-- ============================================================
-- 013 · Bebidas frías o calientes
--
-- La cafetería vende casi todas sus bebidas frías o calientes. Antes
-- se daban de alta dos veces («Americano caliente» y «Americano
-- frío»); ahora el producto tiene la opción y el cliente elige.
--
-- Caliente cuesta lo de siempre (precio_chico / precio_grande). Fría
-- cuesta lo mismo, salvo que el producto tenga precio_frio_chico (y
-- precio_frio_grande si tiene tamaño grande).
--
-- El carrito guarda la temperatura elegida (NULL: no aplica, o la app
-- todavía no la manda) y el renglón del pedido la conserva
-- ('sin_elegir' si el producto la pedía y no llegó).
--
-- BLOQUE 1: antes de subir el backend. Solo agrega; idempotente.
-- BLOQUE 2: después de que el backend nuevo esté en producción (el
-- viejo usa la llave única por usuario, producto y tamaño).
-- ============================================================

-- ── BLOQUE 1 ──

ALTER TABLE core.tblproductos
  ADD COLUMN IF NOT EXISTS opcion_temperatura BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS precio_frio_chico NUMERIC(10,2),
  ADD COLUMN IF NOT EXISTS precio_frio_grande NUMERIC(10,2);

DO $$
BEGIN
  -- Precio frío solo con la opción; el grande, solo si hay frío chico y tamaño grande
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_productos_precio_frio') THEN
    ALTER TABLE core.tblproductos ADD CONSTRAINT chk_productos_precio_frio CHECK (
      (precio_frio_chico IS NULL OR (opcion_temperatura AND precio_frio_chico > 0))
      AND (precio_frio_grande IS NULL
           OR (precio_frio_chico IS NOT NULL AND precio_grande IS NOT NULL AND precio_frio_grande > 0)));
  END IF;
END $$;

ALTER TABLE core.tblcarrito_items
  ADD COLUMN IF NOT EXISTS temperatura VARCHAR(10) CHECK (temperatura IN ('caliente', 'fria'));

-- Un renglón por producto, tamaño y temperatura: el mismo latte frío y
-- caliente van en renglones distintos
CREATE UNIQUE INDEX IF NOT EXISTS uq_carrito_renglon
  ON core.tblcarrito_items (usuario_id, producto_id, tamano, temperatura) NULLS NOT DISTINCT;

ALTER TABLE core.tblpedido_items
  ADD COLUMN IF NOT EXISTS temperatura VARCHAR(10) CHECK (temperatura IN ('caliente', 'fria', 'sin_elegir'));


-- ── BLOQUE 2 (después de desplegar el backend) ──

ALTER TABLE core.tblcarrito_items
  DROP CONSTRAINT IF EXISTS tblcarrito_items_usuario_id_producto_id_tamano_key;
