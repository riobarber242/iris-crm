-- IRIS CRM — Aviso offline por Telegram: como máximo uno cada 30 minutos por persona.
-- Correr ENTERO en Supabase → SQL Editor, ANTES del deploy. Idempotente.
-- Solo agrega una columna vacía. No manda mensajes ni prende o apaga nada.
begin;
set local lock_timeout = '5s';
-- Cuándo recibió el último aviso offline por Telegram.
alter table public.contacts add column if not exists telegram_offline_at timestamptz;
commit;
notify pgrst, 'reload schema';

-- ── Comprobación: UNA fila en true ───────────────────────────────────────────
select count(*) = 1 as columna_ok from information_schema.columns
where table_schema = 'public' and table_name = 'contacts' and column_name = 'telegram_offline_at'
  and data_type = 'timestamp with time zone' and is_nullable = 'YES';
