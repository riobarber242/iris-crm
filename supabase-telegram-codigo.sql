-- IRIS CRM — Telegram: unir con código. Aviso "confirmá que sea la misma persona".
-- Correr ENTERO en Supabase → SQL Editor, ANTES del deploy. Idempotente.
-- Solo agrega tres columnas vacías al registro de uniones: no une, no deshace ni cambia
-- ningún contacto. La versión que está en producción sigue andando igual.
begin;
set local lock_timeout = '5s';
alter table public.contact_merges
  add column if not exists confirmed_at      timestamptz,  -- null en una unión con código = falta confirmar
  add column if not exists confirmed_by      uuid,
  add column if not exists confirmed_by_name text;
commit;
notify pgrst, 'reload schema';

-- ── Comprobación: UNA fila, todo en true ─────────────────────────────────────
-- *_igual_al_repo compara el código de cada función con el de supabase-telegram-unir.sql,
-- sin contar comentarios, espacios ni saltos de línea.
select
  (select count(*) = 3 from information_schema.columns
    where table_schema = 'public' and table_name = 'contact_merges'
      and (column_name, data_type) in (('confirmed_at', 'timestamp with time zone'), ('confirmed_by', 'uuid'), ('confirmed_by_name', 'text'))) as columnas_ok,
  (select count(*) = 9 from information_schema.columns
    where table_schema = 'public' and table_name = 'contact_link_codes'
      and (column_name, data_type, is_nullable) in (
        ('id', 'uuid', 'NO'), ('tenant_id', 'uuid', 'NO'), ('contact_id', 'uuid', 'NO'), ('code', 'text', 'NO'),
        ('created_by', 'uuid', 'YES'), ('created_by_name', 'text', 'YES'), ('created_at', 'timestamp with time zone', 'NO'),
        ('expires_at', 'timestamp with time zone', 'NO'), ('used_at', 'timestamp with time zone', 'YES')))
    and exists (select 1 from pg_constraint where conrelid = 'public.contact_link_codes'::regclass
      and contype = 'u' and pg_get_constraintdef(oid) = 'UNIQUE (tenant_id, code)') as tabla_codigos_ok,
  (select bool_and(relrowsecurity) from pg_class
    where oid in ('public.contact_link_codes'::regclass, 'public.contact_merges'::regclass))
    and not has_table_privilege('anon', 'public.contact_link_codes', 'select')
    and not has_table_privilege('authenticated', 'public.contact_link_codes', 'select') as tabla_privada_ok,
  (select md5(regexp_replace(regexp_replace(prosrc, '--[^\n]*', '', 'g'), '\s', '', 'g')) = '0f5b6e68030cc7cff4c52a67f66e5cac' from pg_proc
    where oid = 'public.fn_redeem_link_code(uuid, text, uuid)'::regprocedure) as canje_igual_al_repo,
  (select md5(regexp_replace(regexp_replace(prosrc, '--[^\n]*', '', 'g'), '\s', '', 'g')) = 'b30528bfce7794630a0bd861c83c6c51' from pg_proc
    where oid = 'public.fn_merge_contacts(uuid, uuid, uuid, text, uuid, text)'::regprocedure) as unir_igual_al_repo,
  (select md5(regexp_replace(regexp_replace(prosrc, '--[^\n]*', '', 'g'), '\s', '', 'g')) = '0f0aba28d577043f2a8641a0636b185a' from pg_proc
    where oid = 'public.fn_unmerge_contacts(uuid, uuid, uuid, text)'::regprocedure) as deshacer_igual_al_repo,
  not has_function_privilege('anon', 'public.fn_redeem_link_code(uuid, text, uuid)', 'execute')
    and not has_function_privilege('authenticated', 'public.fn_redeem_link_code(uuid, text, uuid)', 'execute')
    and has_function_privilege('service_role', 'public.fn_redeem_link_code(uuid, text, uuid)', 'execute') as canje_solo_servidor;
