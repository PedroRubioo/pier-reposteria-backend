-- 014 · Respuesta a los mensajes de contacto desde el panel (4-dic-2026)
--
-- El personal contesta en Atención a clientes → Mensajes: el servidor manda
-- la respuesta por correo y, si el remitente tiene cuenta de cliente, le deja
-- un aviso en su cuenta. Aquí se guarda la última respuesta, quién la mandó
-- y cuándo. Solo agrega columnas: el backend anterior las ignora.

ALTER TABLE core.tblcontacto_mensajes
  ADD COLUMN IF NOT EXISTS respuesta TEXT,
  ADD COLUMN IF NOT EXISTS respondido_por INTEGER REFERENCES core.tblusuarios(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS respondido_at TIMESTAMPTZ;
