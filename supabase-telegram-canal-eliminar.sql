-- IRIS CRM — Canal de promos: guardar quién eliminó una publicación y cuándo.
-- Correr ENTERO en Supabase → SQL Editor, ANTES del deploy. Idempotente. Solo agrega tres
-- columnas vacías: no borra ni cambia ninguna publicación, y lo programado sigue igual.
begin;
set local lock_timeout = '5s';

alter table public.telegram_channel_posts
  add column if not exists deleted_at      timestamptz, -- null = se ve en el historial
  add column if not exists deleted_by      uuid,
  add column if not exists deleted_by_name text;

commit;
notify pgrst, 'reload schema';

-- ── Comprobación: UNA fila, todo en true ─────────────────────────────────────
select
  (select count(*) = 3 from information_schema.columns
    where table_schema = 'public' and table_name = 'telegram_channel_posts' and is_nullable = 'YES'
      and (column_name, data_type) in (('deleted_at', 'timestamp with time zone'), ('deleted_by', 'uuid'), ('deleted_by_name', 'text'))) as columnas_ok,
  (select count(*) = 0 from public.telegram_channel_posts where deleted_at is not null) as nada_eliminado_ok,
  (select relrowsecurity from pg_class where oid = 'public.telegram_channel_posts'::regclass)
    and not has_table_privilege('anon', 'public.telegram_channel_posts', 'select, insert, update, delete')
    and not has_table_privilege('authenticated', 'public.telegram_channel_posts', 'select, insert, update, delete') as sigue_privada_ok;
