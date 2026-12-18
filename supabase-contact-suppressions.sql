-- ─────────────────────────────────────────────────────────────────────────────
-- "Eliminar" limpio + marca interna de números inválidos + levantar "no molestar"
-- (botón negativo) cuando el contacto vuelve a cargar.
--
-- 1. contact_suppressions: marca INTERNA por teléfono para números inválidos
--    (131026) que se eliminaron. Evita que vuelvan a entrar por import y los saca
--    de las campañas. Ninguna pantalla ni contador la lee: NO es "no molestar".
-- 2. contact_optout_lifts: auditoría de cada "no molestar" levantado
--    automáticamente (fila original completa → se puede revertir reinsertándola).
-- 3. fn_lift_optout_boton_negativo: levanta SOLO motivo boton_negativo, SOLO si
--    la marca es ANTERIOR a la carga, y la mueve a la auditoría en la misma
--    sentencia (no hay forma de borrar sin dejar registro).
-- 4. fn_delete_contacts_sin_verificados: el borrado de la limpieza post-campaña.
--    Saltea, en la MISMA sentencia, a todo contacto con algún comprobante
--    verificado (el CASCADE se los llevaría y cambiaría la recaudación) y a los
--    que están unidos a un Telegram (se perdería también ese chat).
-- 5. Migración: las marcas numero_invalido de contactos ya eliminados pasan de
--    contact_optouts (visible como "no molestar") a contact_suppressions.
--
-- Todo filtra por tenant. Solo service_role ejecuta las funciones. Idempotente.
-- Correr ENTERO en Supabase → SQL Editor justo antes del deploy. Si algo falla no queda
-- nada a medias. No borra contactos, mensajes ni comprobantes.
-- Entre este SQL y el deploy, no importar contactos ni lanzar campañas: la versión
-- vieja no conoce la lista interna.
-- ─────────────────────────────────────────────────────────────────────────────

begin;
set local lock_timeout = '5s';

-- ── 1. Marca interna de números inválidos eliminados ─────────────────────────
create table if not exists contact_suppressions (
  id                 uuid primary key default gen_random_uuid(),
  tenant_id          uuid not null references tenants(id) on delete cascade,
  phone              text not null,                 -- SOLO dígitos (mismo formato que contact_optouts)
  reason             text not null,
  source_campaign_id uuid references campaigns(id) on delete set null,
  created_by         uuid,
  created_by_name    text,
  created_at         timestamptz not null default now(),
  constraint contact_suppressions_reason_check check (reason in ('numero_invalido_eliminado')),
  constraint contact_suppressions_phone_digits_check check (phone ~ '^[0-9]{6,20}$'),
  constraint contact_suppressions_tenant_phone_key unique (tenant_id, phone)
);
alter table contact_suppressions enable row level security;   -- sin políticas: solo service_role

-- ── 2. Auditoría de "no molestar" levantados ─────────────────────────────────
create table if not exists contact_optout_lifts (
  id                      uuid primary key default gen_random_uuid(),
  tenant_id               uuid not null references tenants(id) on delete cascade,
  -- Copia de la fila original de contact_optouts (para revertir).
  phone                   text not null,
  reason                  text not null,
  source_campaign_id      uuid,
  optout_created_by       uuid,
  optout_created_by_name  text,
  optout_created_at       timestamptz not null,
  -- Por qué y por quién se levantó. Sin FK a propósito: la auditoría sobrevive
  -- al borrado del contacto o del comprobante.
  lift_reason             text not null,
  contact_id              uuid,
  comprobante_id          uuid,
  comprobante_created_at  timestamptz,
  lifted_by               uuid,
  lifted_by_name          text,
  lifted_at               timestamptz not null default now(),
  constraint contact_optout_lifts_reason_check check (lift_reason in ('carga_verificada'))
);
alter table contact_optout_lifts enable row level security;
create index if not exists contact_optout_lifts_tenant_idx on contact_optout_lifts (tenant_id, lifted_at desc);

-- ── 3. Levantar "no molestar" de botón negativo por una carga posterior ──────
-- p_phone: solo dígitos. Se compara contra los dos formatos (con y sin '+'),
-- aunque contact_optouts solo guarda dígitos (check del esquema).
create or replace function fn_lift_optout_boton_negativo(
  p_tenant_id      uuid,
  p_phone          text,
  p_before         timestamptz,   -- created_at de la carga: la marca tiene que ser anterior
  p_contact_id     uuid,
  p_comprobante_id uuid,
  p_actor_id       uuid,
  p_actor_name     text
)
returns table (phone text, source_campaign_id uuid, optout_created_at timestamptz)
language sql
volatile
security definer
set search_path = public
as $$
  with moved as (
    delete from contact_optouts o
    where o.tenant_id = p_tenant_id
      and o.phone in (p_phone, '+' || p_phone)
      and o.reason = 'boton_negativo'
      and o.created_at < p_before
    returning o.*
  ), logged as (
    insert into contact_optout_lifts (
      tenant_id, phone, reason, source_campaign_id, optout_created_by, optout_created_by_name,
      optout_created_at, lift_reason, contact_id, comprobante_id, comprobante_created_at,
      lifted_by, lifted_by_name
    )
    select m.tenant_id, m.phone, m.reason, m.source_campaign_id, m.created_by, m.created_by_name,
           m.created_at, 'carga_verificada', p_contact_id, p_comprobante_id, p_before,
           p_actor_id, p_actor_name
    from moved m
    returning contact_optout_lifts.phone, contact_optout_lifts.source_campaign_id, contact_optout_lifts.optout_created_at
  )
  select l.phone, l.source_campaign_id, l.optout_created_at from logged l;
$$;

-- ── 4. Borrado de la limpieza post-campaña, sin tocar a quien tenga cargas ───
-- Devuelve los ids efectivamente borrados. Los que tienen algún comprobante
-- verificado (cualquier tipo) o un Telegram unido quedan intactos.
create or replace function fn_delete_contacts_sin_verificados(
  p_tenant_id uuid,
  p_ids       uuid[]
)
returns table (id uuid)
language sql
volatile
security definer
set search_path = public
as $$
  delete from contacts c
  where c.tenant_id = p_tenant_id
    and c.id = any(p_ids)
    and c.telegram_chat_id is null
    and not exists (
      select 1 from comprobantes k
      where k.contact_id = c.id and k.estado = 'verificado'
    )
  returning c.id;
$$;

-- Permisos: solo el servidor.
do $$
declare f regprocedure;
begin
  for f in
    select p.oid::regprocedure
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public'
      and p.proname in ('fn_lift_optout_boton_negativo', 'fn_delete_contacts_sin_verificados')
  loop
    execute format('revoke execute on function %s from public, anon, authenticated', f);
    execute format('grant execute on function %s to service_role', f);
  end loop;
end $$;

-- ── 5. Migración: numero_invalido de contactos ya eliminados → marca interna ──
-- Solo las que NO tienen contacto vivo en su tenant (al 17/12/2026: las 92 de
-- Casino 17Star, todas sin contacto). Si alguna tuviera contacto vivo, queda
-- como está (no se toca).
with candidatas as (
  select o.*
  from contact_optouts o
  where o.reason = 'numero_invalido'
    and not exists (
      select 1 from contacts c
      where c.tenant_id = o.tenant_id and c.phone in (o.phone, '+' || o.phone)
    )
), copiadas as (
  insert into contact_suppressions (tenant_id, phone, reason, source_campaign_id, created_by, created_by_name, created_at)
  select tenant_id, phone, 'numero_invalido_eliminado', source_campaign_id, created_by, created_by_name, created_at
  from candidatas
  on conflict (tenant_id, phone) do nothing
  returning tenant_id, phone
)
-- Se borra de contact_optouts SOLO lo que quedó resguardado en la marca interna:
-- lo recién copiado (`copiadas`: en un WITH todas las partes ven la misma foto,
-- así que el insert no es visible desde una consulta a la tabla) o lo que ya
-- estaba de una corrida anterior.
delete from contact_optouts o
using candidatas k
where o.id = k.id
  and (
    exists (select 1 from copiadas c where c.tenant_id = k.tenant_id and c.phone = k.phone)
    or exists (select 1 from contact_suppressions s where s.tenant_id = k.tenant_id and s.phone = k.phone)
  );

commit;
notify pgrst, 'reload schema';

-- ── Comprobación: UNA fila, las cuatro primeras en true ──────────────────────
-- en_lista_interna: cuántos números pasaron (al 17/12/2026 eran 92).
select
  (select count(*) = 2 and bool_and(relrowsecurity) from pg_class
    where relname in ('contact_suppressions', 'contact_optout_lifts') and relkind = 'r') as tablas_ok,
  (select count(*) = 2 and not bool_or(has_function_privilege('anon', oid, 'execute'))
    and bool_and(has_function_privilege('service_role', oid, 'execute')) from pg_proc
    where proname in ('fn_lift_optout_boton_negativo', 'fn_delete_contacts_sin_verificados')) as funciones_ok,
  not exists (select 1 from contact_optouts o where o.reason = 'numero_invalido'
    and not exists (select 1 from contacts c where c.tenant_id = o.tenant_id and c.phone in (o.phone, '+' || o.phone))) as migracion_ok,
  not exists (select 1 from contact_suppressions s join contacts c
    on c.tenant_id = s.tenant_id and c.phone in (s.phone, '+' || s.phone)) as sin_contactos_vivos_ok,
  (select count(*) from contact_suppressions) as en_lista_interna;

