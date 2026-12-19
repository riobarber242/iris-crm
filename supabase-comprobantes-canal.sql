-- IRIS CRM — Guardar por qué canal y por qué cuenta o línea entró cada carga.
-- Correr ENTERO en Supabase → SQL Editor, ANTES del deploy. Idempotente.
-- Solo agrega tres columnas vacías y dos reglas. No cambia ninguna carga, ni la caja, ni
-- cómo se acreditan las fichas. Las cargas viejas quedan vacías ("sin dato").
begin;
set local lock_timeout = '5s';

alter table public.comprobantes
  add column if not exists canal               text,  -- 'whatsapp' / 'telegram'; null = sin dato
  add column if not exists canal_cuenta_id     uuid,  -- whatsapp_numbers.id o telegram_accounts.id, según el canal
  add column if not exists canal_cuenta_nombre text;  -- el nombre que tenía ese día

-- Sin foreign key a propósito: si después se borra la línea, la carga conserva el dato.

alter table public.comprobantes drop constraint if exists comprobantes_canal_check;
alter table public.comprobantes add constraint comprobantes_canal_check
  check (canal in ('whatsapp', 'telegram'));

alter table public.comprobantes drop constraint if exists comprobantes_canal_cuenta_check;
alter table public.comprobantes add constraint comprobantes_canal_cuenta_check
  check (canal is not null or (canal_cuenta_id is null and canal_cuenta_nombre is null));

commit;
notify pgrst, 'reload schema';

-- ── Comprobación: UNA fila, todo en true ─────────────────────────────────────
-- viejas_sin_dato_ok es para esta primera vez: con el código nuevo ya en uso da false.
select
  (select count(*) = 3 from information_schema.columns
    where table_schema = 'public' and table_name = 'comprobantes' and is_nullable = 'YES'
      and (column_name, data_type) in (('canal', 'text'), ('canal_cuenta_id', 'uuid'), ('canal_cuenta_nombre', 'text'))) as columnas_ok,
  (select count(*) = 2 from pg_constraint
    where conrelid = 'public.comprobantes'::regclass and convalidated
      and conname in ('comprobantes_canal_check', 'comprobantes_canal_cuenta_check')) as reglas_ok,
  (select count(*) = 0 from public.comprobantes
    where canal is not null or canal_cuenta_id is not null or canal_cuenta_nombre is not null) as viejas_sin_dato_ok,
  (select relrowsecurity from pg_class where oid = 'public.comprobantes'::regclass) as sigue_protegida_ok;
