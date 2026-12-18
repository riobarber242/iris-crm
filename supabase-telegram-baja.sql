-- IRIS CRM — Telegram (Parte B: unir contactos). Baja pedida por el propio cliente.
-- Correr ENTERO en Supabase → SQL Editor justo antes del deploy de la Parte B. Idempotente.
-- Solo permite un motivo más en "No molestar": no toca ninguna marca ni ningún contacto.
-- Lo de unir contactos (supabase-telegram-unir.sql) ya está en la base y no cambia.
begin;
set local lock_timeout = '5s';
alter table public.contact_optouts drop constraint if exists contact_optouts_reason_check;
alter table public.contact_optouts add constraint contact_optouts_reason_check
  check (reason in ('boton_negativo', 'numero_invalido', 'manual', 'baja_cliente'));
commit;

-- ── Comprobación: UNA fila, todo en true ─────────────────────────────────────
select
  (select pg_get_constraintdef(oid) like '%baja_cliente%' from pg_constraint where conname = 'contact_optouts_reason_check') as baja_ok,
  to_regprocedure('public.fn_merge_contacts(uuid, uuid, uuid, text, uuid, text)') is not null
    and to_regprocedure('public.fn_unmerge_contacts(uuid, uuid, uuid, text)') is not null as unir_ok,
  to_regclass('public.contact_optout_lifts') is not null as paso_1_ok;
