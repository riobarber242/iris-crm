-- OJO: después de supabase-telegram-cuentas.sql NO volver a correr este archivo (pisaría lo nuevo).
-- IRIS CRM — Telegram (Etapa 1: solo texto). Correr ENTERO en Supabase → SQL Editor,
-- ANTES de deployar el código. Es idempotente: se puede correr más de una vez.
--
-- No borra ni modifica ninguna fila: los contactos actuales quedan con
-- channel = 'whatsapp' y la versión que hoy está en producción sigue andando igual.
--
-- Qué hace:
--   1. Tabla telegram_accounts: el bot de cada cliente (token y secreto CIFRADOS) y la
--      cuenta de Telegram que lo conectó.
--   2. contacts: canal, id y nombre de Telegram. El teléfono deja de ser obligatorio
--      SOLO para los de Telegram: un CHECK lo sigue exigiendo en los de WhatsApp.
--   3. messages: clave única del mensaje de Telegram (frena los repetidos).
--   4. La búsqueda de Conversaciones también mira el nombre de Telegram.

begin;

-- Si la base está ocupada, falla enseguida (y se vuelve a correr) en vez de dejar
-- en cola a los mensajes que entran.
set local lock_timeout = '5s';

-- ── 1. Bot de Telegram por cliente ───────────────────────────────────────────
create table if not exists public.telegram_accounts (
  id                     uuid primary key default gen_random_uuid(),
  -- Un bot por cliente, y un bot no puede ser de dos clientes a la vez.
  tenant_id              uuid   not null unique references public.tenants(id) on delete cascade,
  bot_id                 bigint not null unique,
  bot_username           text,
  bot_token_enc          text   not null,   -- AES-256-GCM (lib/secure-secret.ts)
  webhook_secret_enc     text   not null,   -- secret_token del webhook, también cifrado
  -- Cuenta normal de Telegram que conectó el bot. Queda fija con la primera que lo
  -- conecta: cualquiera puede enganchar un bot público a SU cuenta, y esos chats no
  -- tienen que entrar nunca en el IRIS del cliente.
  business_connection_id text,
  business_user_id       bigint,
  business_name          text,
  business_username      text,
  business_connected_at  timestamptz,
  business_enabled       boolean not null default false,
  business_can_reply     boolean not null default false,
  created_at             timestamptz not null default now(),
  updated_at             timestamptz not null default now()
);

-- Solo el servidor (service_role) la toca: RLS sin políticas + sin permisos públicos.
alter table public.telegram_accounts enable row level security;
revoke all on public.telegram_accounts from anon, authenticated;
grant all on public.telegram_accounts to service_role;

-- ── 2. Contactos ─────────────────────────────────────────────────────────────
alter table public.contacts add column if not exists channel           text not null default 'whatsapp';
alter table public.contacts add column if not exists telegram_chat_id  bigint;
alter table public.contacts add column if not exists telegram_name     text;
alter table public.contacts add column if not exists telegram_username text;

alter table public.contacts alter column phone drop not null;

-- Reemplaza al NOT NULL: WhatsApp = siempre con teléfono; Telegram = nunca. Como
-- todo el código de WhatsApp busca y envía por teléfono, no puede ni encontrar ni
-- escribirle a un contacto de Telegram.
alter table public.contacts drop constraint if exists contacts_channel_check;
alter table public.contacts add constraint contacts_channel_check check (
  (channel = 'whatsapp' and phone is not null and telegram_chat_id is null)
  or
  (channel = 'telegram' and phone is null and telegram_chat_id is not null)
) not valid;
alter table public.contacts validate constraint contacts_channel_check;

-- Una persona de Telegram = un contacto por cliente. La misma persona puede estar en
-- dos clientes distintos, en filas separadas.
create unique index if not exists idx_contacts_tenant_telegram_chat
  on public.contacts (tenant_id, telegram_chat_id) where telegram_chat_id is not null;

-- ── 3. Mensajes ──────────────────────────────────────────────────────────────
-- "<cuenta>:<chat>:<mensaje>". Única por cliente: si Telegram reintenta un aviso, el
-- segundo insert rebota.
alter table public.messages add column if not exists telegram_message_key text;

create unique index if not exists idx_messages_telegram_key
  on public.messages (tenant_id, telegram_message_key) where telegram_message_key is not null;

-- ── 4. Lista de Conversaciones ───────────────────────────────────────────────
-- Misma función y misma firma que supabase-conversations-list-paginado.sql. Único
-- cambio: la búsqueda suma telegram_name y telegram_username.
create or replace function fn_conversations_list(
  p_tenant_id   uuid,
  p_status      text        default null,
  p_search      text        default null,
  p_unread_only boolean     default false,
  p_limit       int         default null,   -- NULL = sin límite (comportamiento viejo)
  p_before_at   timestamptz default null,   -- cursor keyset: created_at del último visto
  p_before_id   uuid        default null    -- cursor keyset: desempate por id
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
      select m.role, m.created_at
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
    select m.role, m.content, m.created_at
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

revoke execute on function fn_conversations_list(uuid, text, text, boolean, int, timestamptz, uuid) from public, anon, authenticated;
grant  execute on function fn_conversations_list(uuid, text, text, boolean, int, timestamptz, uuid) to service_role;

commit;

-- Que la API vea las columnas nuevas ya mismo.
notify pgrst, 'reload schema';

-- ── Comprobación ─────────────────────────────────────────────────────────────
-- Tiene que devolver UNA fila con los cinco primeros en true y contactos_telegram = 0.
select
  to_regclass('public.telegram_accounts') is not null as tabla_ok,
  (select relrowsecurity from pg_class where oid = 'public.telegram_accounts'::regclass) as rls_ok,
  exists (select 1 from pg_constraint where conname = 'contacts_channel_check' and convalidated) as check_ok,
  (select count(*) = 2 from pg_indexes where schemaname = 'public'
     and indexname in ('idx_contacts_tenant_telegram_chat', 'idx_messages_telegram_key')) as indices_ok,
  not has_function_privilege('anon', 'fn_conversations_list(uuid, text, text, boolean, int, timestamptz, uuid)', 'execute') as anon_no_ejecuta,
  (select count(*) from public.contacts where channel = 'whatsapp') as contactos_whatsapp,
  (select count(*) from public.contacts where channel = 'telegram') as contactos_telegram;
