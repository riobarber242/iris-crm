-- IRIS CRM — PARTE A: varias cuentas de Telegram por cliente. Correr ENTERO en Supabase →
-- SQL Editor, ANTES del deploy A. Idempotente. La cuenta ya conectada conserva su id, y
-- con él su webhook: sigue recibiendo y respondiendo igual.
-- Entre este SQL y el deploy, no guardar tokens de Telegram en Admin → Clientes.
begin;
set local lock_timeout = '5s';

-- ── 1. Varias cuentas por cliente ────────────────────────────────────────────
-- Quitar una cuenta ya no borra la fila: el historial conserva su etiqueta. Se vacían el
-- token y el secreto, y el bot queda libre para volver a cargarse.
alter table public.telegram_accounts add column if not exists label      text;
alter table public.telegram_accounts add column if not exists removed_at timestamptz;
alter table public.telegram_accounts alter column bot_token_enc      drop not null;
alter table public.telegram_accounts alter column webhook_secret_enc drop not null;
alter table public.telegram_accounts drop constraint if exists telegram_accounts_tenant_id_key;
alter table public.telegram_accounts drop constraint if exists telegram_accounts_bot_id_key;
update public.telegram_accounts
  set label = coalesce(nullif(btrim(business_name), ''), '@' || bot_username, 'Telegram') where label is null;

alter table public.telegram_accounts drop constraint if exists telegram_accounts_secrets_check;
alter table public.telegram_accounts add constraint telegram_accounts_secrets_check
  check (removed_at is not null or (bot_token_enc is not null and webhook_secret_enc is not null));
create unique index if not exists idx_telegram_accounts_bot
  on public.telegram_accounts (bot_id) where removed_at is null;
create unique index if not exists idx_telegram_accounts_label
  on public.telegram_accounts (tenant_id, lower(label)) where removed_at is null;
create index if not exists idx_telegram_accounts_tenant on public.telegram_accounts (tenant_id);

-- ── 2. Cupo por cliente (se edita en Membresía) ──────────────────────────────
alter table public.tenants add column if not exists max_telegram_accounts int not null default 1;
alter table public.tenants drop constraint if exists tenants_max_telegram_accounts_nonneg;
alter table public.tenants add constraint tenants_max_telegram_accounts_nonneg check (max_telegram_accounts >= 0);

-- ── 3. Por qué número o cuenta pasó cada mensaje ─────────────────────────────
-- Los mensajes viejos de WhatsApp quedan sin número: no se sabe con certeza cuál fue.
alter table public.messages add column if not exists telegram_account_id uuid references public.telegram_accounts(id) on delete set null;
alter table public.messages add column if not exists whatsapp_number_id  uuid references public.whatsapp_numbers(id)  on delete set null;
-- Sin estos índices, quitar un número recorrería todos los mensajes.
create index if not exists idx_messages_telegram_account on public.messages (telegram_account_id) where telegram_account_id is not null;
create index if not exists idx_messages_whatsapp_number  on public.messages (whatsapp_number_id)  where whatsapp_number_id  is not null;

-- Reemplaza a la de la etapa 3: además del canal completa el número o la cuenta. Solo
-- llena lo que falta; si el código lo manda, se respeta.
create or replace function public.messages_set_channel() returns trigger
language plpgsql set search_path = public as $$
declare v_phone text; v_line uuid; v_ids uuid[];
begin
  select phone, whatsapp_number_id into v_phone, v_line from contacts where id = new.contact_id;
  if new.channel is null then
    new.channel := case when new.telegram_message_key is not null or v_phone is null then 'telegram' else 'whatsapp' end;
  end if;
  if new.channel = 'whatsapp' then
    new.whatsapp_number_id := coalesce(new.whatsapp_number_id, v_line);
  elsif new.telegram_account_id is null then
    -- Solo si no hay duda de cuál es.
    select array_agg(id) into v_ids from telegram_accounts
      where tenant_id = new.tenant_id and removed_at is null
        and (new.telegram_message_key is null or business_user_id::text = split_part(new.telegram_message_key, ':', 1));
    if cardinality(v_ids) = 1 then new.telegram_account_id := v_ids[1]; end if;
  end if;
  return new;
end $$;

-- Los de Telegram que ya existen son todos de la única cuenta del cliente.
update public.messages m set telegram_account_id = a.id
from public.telegram_accounts a
where m.channel = 'telegram' and m.telegram_account_id is null and a.tenant_id = m.tenant_id
  and (select count(*) from public.telegram_accounts x where x.tenant_id = m.tenant_id) = 1;

-- ── 4. Canales de un contacto (selector para responder) ──────────────────────
create or replace function public.fn_contact_channels(p_tenant_id uuid, p_contact_id uuid)
returns table (channel text, telegram_account_id uuid, last_user_at timestamptz)
language sql stable security definer set search_path = public as $$
  select m.channel, m.telegram_account_id, max(m.created_at) filter (where m.role = 'user')
  from messages m join contacts c on c.id = m.contact_id
  where c.id = p_contact_id and c.tenant_id = p_tenant_id
  group by 1, 2
  order by 3 desc nulls last
$$;
revoke execute on function public.fn_contact_channels(uuid, uuid) from public, anon, authenticated;
grant  execute on function public.fn_contact_channels(uuid, uuid) to service_role;

-- ── 5. Bandeja: canal y cuenta del último mensaje + filtros ──────────────────
-- Igual a la actual, con dos parámetros opcionales al final. La versión en producción la
-- sigue llamando como siempre.
drop function if exists fn_conversations_list(uuid, text, text, boolean, int, timestamptz, uuid);
create or replace function fn_conversations_list(
  p_tenant_id   uuid,
  p_status      text        default null,
  p_search      text        default null,
  p_unread_only boolean     default false,
  p_limit       int         default null,   -- NULL = sin límite (comportamiento viejo)
  p_before_at   timestamptz default null,   -- cursor keyset: created_at del último visto
  p_before_id   uuid        default null,   -- cursor keyset: desempate por id
  p_channel     text        default null,   -- 'whatsapp' | 'telegram': canal del último mensaje
  p_line_id     uuid        default null    -- número de WhatsApp o cuenta de Telegram
)
returns table ("row" jsonb)   -- "row" va entre comillas: es palabra reservada en PostgreSQL
language sql
stable
security definer
set search_path = public
as $$
  with page as (
    -- Paso barato: qué contactos entran en la página. Sólo el lateral del último
    -- mensaje (idx_messages_contact) y los filtros; nada de JSON ni de COUNT.
    select c.id, lm.created_at as last_at
    from contacts c
    join lateral (
      select m.role, m.created_at, m.channel, m.telegram_account_id, m.whatsapp_number_id
      from messages m
      where m.contact_id = c.id
      order by m.created_at desc
      limit 1
    ) lm on true
    where c.tenant_id = p_tenant_id
      -- Estado. 'bloqueado' no es un status: es la columna blocked (igual que la UI).
      and (
        p_status is null
        or (p_status = 'bloqueado' and c.blocked is true)
        or (p_status <> 'bloqueado' and lower(c.status) = p_status)
      )
      -- Búsqueda: usuario de casino, nombre o teléfono (las tres de la UI).
      and (
        p_search is null
        or c.casino_username ilike '%' || p_search || '%'
        or c.name            ilike '%' || p_search || '%'
        or c.phone           ilike '%' || p_search || '%'
        or c.telegram_name     ilike '%' || p_search || '%'
        or c.telegram_username ilike '%' || p_search || '%'
      )
      -- Pre-filtro conservador de "no leídas" (ver NOTA de arriba).
      and (
        not p_unread_only
        or (
          (c.last_read_at is null or lm.created_at > c.last_read_at)
          and lm.role <> 'human'
        )
      )
      and (p_channel is null or lm.channel = p_channel)
      -- Los mensajes viejos de WhatsApp no tienen guardado el número: vale el del contacto.
      and (
        p_line_id is null
        or lm.telegram_account_id = p_line_id
        or (lm.channel = 'whatsapp' and coalesce(lm.whatsapp_number_id, c.whatsapp_number_id) = p_line_id)
      )
      -- Cursor keyset: la página siguiente arranca estrictamente después del último
      -- visto, en el mismo orden compuesto que el ORDER BY.
      and (
        p_before_at is null
        or p_before_id is null
        or (lm.created_at, c.id) < (p_before_at, p_before_id)
      )
    order by lm.created_at desc, c.id desc
    limit p_limit
  )
  select
    to_jsonb(c.*)
    || jsonb_build_object(
         'messages',      jsonb_build_array(to_jsonb(lm)),   -- 1 elemento: [último msg]
         'pending_count', coalesce(pc.cnt, 0)
       )
  from page p
  join contacts c on c.id = p.id
  join lateral (
    select m.role, m.content, m.created_at, m.channel, m.telegram_account_id, m.whatsapp_number_id
    from messages m
    where m.contact_id = c.id
    order by m.created_at desc
    limit 1
  ) lm on true
  left join lateral (
    select count(*) as cnt
    from messages m
    where m.contact_id = c.id
      and m.role <> 'human'
      and (c.last_read_at is null or m.created_at > c.last_read_at)
  ) pc on true
  order by p.last_at desc, c.id desc;
$$;

revoke execute on function fn_conversations_list(uuid, text, text, boolean, int, timestamptz, uuid, text, uuid) from public, anon, authenticated;
grant  execute on function fn_conversations_list(uuid, text, text, boolean, int, timestamptz, uuid, text, uuid) to service_role;

commit;
notify pgrst, 'reload schema';

-- ── Comprobación: UNA fila, todo en true ─────────────────────────────────────
select
  not exists (select 1 from public.telegram_accounts where label is null) as etiquetas_ok,
  not exists (select 1 from public.messages where channel = 'telegram' and telegram_account_id is null) as cuentas_ok,
  not exists (select 1 from pg_constraint where conname = 'telegram_accounts_tenant_id_key') as varias_por_cliente_ok,
  (select count(*) = 1 from pg_proc where proname = 'fn_conversations_list') as bandeja_ok,
  not has_function_privilege('anon', 'fn_conversations_list(uuid, text, text, boolean, int, timestamptz, uuid, text, uuid)', 'execute')
    and not has_function_privilege('anon', 'public.fn_contact_channels(uuid, uuid)', 'execute') as permisos_ok;
