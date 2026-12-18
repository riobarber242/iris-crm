-- IRIS CRM — Canal de promos de Telegram. Correr ENTERO en Supabase → SQL Editor, ANTES
-- del deploy. Idempotente. Solo crea cosas nuevas: no cambia ninguna tabla existente, ni
-- los bots de atención, ni las conversaciones. No publica nada.
begin;
set local lock_timeout = '5s';

-- ── 1. Quién puede usarlo y con qué bot ──────────────────────────────────────
-- Sin fila acá, o con enabled = false, el cliente no tiene la función.
create table if not exists public.telegram_channel_config (
  tenant_id       uuid primary key references public.tenants(id) on delete cascade,
  enabled         boolean not null default false,
  bot_id          bigint unique,             -- un bot no puede ser de dos clientes
  bot_username    text,
  bot_token_enc   text,                      -- cifrado por IRIS, nunca en texto plano
  updated_at      timestamptz not null default now(),
  updated_by      uuid,
  updated_by_name text,
  constraint telegram_channel_config_bot_check check ((bot_id is null) = (bot_token_enc is null))
);

-- ── 2. Canales ───────────────────────────────────────────────────────────────
-- Cambiar de canal no borra el anterior: queda con removed_at y conserva su historial.
create table if not exists public.telegram_channels (
  id                uuid primary key default gen_random_uuid(),
  tenant_id         uuid not null references public.tenants(id) on delete cascade,
  chat_id           bigint not null check (chat_id < 0),
  title             text not null,
  username          text,                    -- null = canal privado
  connected_at      timestamptz not null default now(),
  connected_by      uuid,
  connected_by_name text,
  removed_at        timestamptz,
  unique (tenant_id, chat_id),
  unique (id, tenant_id)
);
-- Un canal conectado a un solo cliente, y un solo canal conectado por cliente.
create unique index if not exists idx_telegram_channels_chat_active
  on public.telegram_channels (chat_id) where removed_at is null;
create unique index if not exists idx_telegram_channels_tenant_active
  on public.telegram_channels (tenant_id) where removed_at is null;

-- ── 3. Publicaciones e historial ─────────────────────────────────────────────
create table if not exists public.telegram_channel_posts (
  id                  uuid primary key default gen_random_uuid(),
  tenant_id           uuid not null references public.tenants(id) on delete cascade,
  channel_id          uuid not null,
  request_id          uuid not null,         -- lo manda la pantalla: frena el doble clic
  text                text not null default '',
  photo_path          text,
  button_text         text,
  button_url          text,
  status              text not null default 'enviando'
    check (status in ('programada', 'enviando', 'publicada', 'fallida', 'a_revisar', 'cancelada')),
  scheduled_at        timestamptz,           -- para la etapa 2
  started_at          timestamptz,
  published_at        timestamptz,
  telegram_message_id bigint,
  error               text,
  created_by          uuid,
  created_by_name     text,
  created_at          timestamptz not null default now(),
  updated_by          uuid,
  updated_by_name     text,
  updated_at          timestamptz not null default now(),
  unique (tenant_id, request_id),
  -- El canal tiene que ser del mismo cliente que la publicación.
  constraint telegram_channel_posts_channel_fk
    foreign key (channel_id, tenant_id) references public.telegram_channels (id, tenant_id),
  constraint telegram_channel_posts_content_check
    check (btrim(text) <> '' or photo_path is not null),
  constraint telegram_channel_posts_length_check
    check (char_length(text) <= case when photo_path is null then 4096 else 1024 end),
  constraint telegram_channel_posts_button_check
    check ((button_text is null and button_url is null)
      or (button_text is not null and button_url is not null and btrim(button_text) <> '' and button_url ~ '^https://[^[:space:]]+$')),
  constraint telegram_channel_posts_schedule_check
    check (status <> 'programada' or scheduled_at is not null)
);
create index if not exists idx_telegram_channel_posts_history
  on public.telegram_channel_posts (tenant_id, created_at desc);
create index if not exists idx_telegram_channel_posts_due
  on public.telegram_channel_posts (scheduled_at) where status = 'programada';

-- ── 4. Conectar o cambiar de canal, todo junto ───────────────────────────────
-- Si algo falla, sigue conectado el anterior. Volver a un canal ya usado recupera su fila.
create or replace function public.fn_set_telegram_channel(
  p_tenant_id uuid, p_chat_id bigint, p_title text, p_username text,
  p_actor_id uuid default null, p_actor_name text default null
) returns jsonb language plpgsql security definer set search_path = public as $$
declare v_id uuid;
begin
  -- El bloqueo ordena dos cambios a la vez del mismo cliente.
  perform 1 from telegram_channel_config
    where tenant_id = p_tenant_id and enabled and bot_token_enc is not null for update;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'El canal no está habilitado o falta cargar el bot.'); end if;

  begin
    update telegram_channels set removed_at = now()
      where tenant_id = p_tenant_id and chat_id <> p_chat_id and removed_at is null;
    insert into telegram_channels (tenant_id, chat_id, title, username, connected_by, connected_by_name)
      values (p_tenant_id, p_chat_id, p_title, p_username, p_actor_id, p_actor_name)
    on conflict (tenant_id, chat_id) do update set
      title = excluded.title, username = excluded.username, connected_at = now(),
      connected_by = excluded.connected_by, connected_by_name = excluded.connected_by_name, removed_at = null
    returning id into v_id;
  exception when unique_violation then
    return jsonb_build_object('ok', false, 'error', 'Ese canal ya está conectado a otro cliente.');
  end;
  return jsonb_build_object('ok', true, 'channel_id', v_id);
end $$;

-- ── 5. Todo privado: solo el servidor de IRIS ────────────────────────────────
alter table public.telegram_channel_config enable row level security;
alter table public.telegram_channels       enable row level security;
alter table public.telegram_channel_posts  enable row level security;
revoke all on public.telegram_channel_config, public.telegram_channels, public.telegram_channel_posts from public, anon, authenticated;
grant select, insert, update, delete
  on public.telegram_channel_config, public.telegram_channels, public.telegram_channel_posts to service_role;
revoke execute on function public.fn_set_telegram_channel(uuid, bigint, text, text, uuid, text) from public, anon, authenticated;
grant  execute on function public.fn_set_telegram_channel(uuid, bigint, text, text, uuid, text) to service_role;

-- Fotos: carpeta privada, hasta 10 MB (el límite de Telegram).
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('canal-promos', 'canal-promos', false, 10485760, array['image/jpeg', 'image/png', 'image/webp'])
on conflict (id) do nothing;

-- ── 6. Habilitado solo para Casino 17Star ────────────────────────────────────
insert into public.telegram_channel_config (tenant_id, enabled)
select id, true from public.tenants
where id = 'f56fdb7c-cf5c-45df-854f-cd040fdd3b95' and name = 'Casino 17Star'
on conflict (tenant_id) do nothing;

commit;
notify pgrst, 'reload schema';

-- ── Comprobación: UNA fila, todo en true ─────────────────────────────────────
-- funcion_ok compara el código sin contar comentarios, espacios ni saltos de línea.
with t(tabla) as (values ('telegram_channel_config'), ('telegram_channels'), ('telegram_channel_posts')),
f as (select 'public.fn_set_telegram_channel(uuid, bigint, text, text, uuid, text)'::regprocedure as id)
select
  (select string_agg(column_name, ',' order by ordinal_position) from information_schema.columns
    where table_schema = 'public' and table_name = 'telegram_channel_config')
    = 'tenant_id,enabled,bot_id,bot_username,bot_token_enc,updated_at,updated_by,updated_by_name' as config_ok,
  (select string_agg(column_name, ',' order by ordinal_position) from information_schema.columns
    where table_schema = 'public' and table_name = 'telegram_channels')
    = 'id,tenant_id,chat_id,title,username,connected_at,connected_by,connected_by_name,removed_at' as canales_ok,
  (select string_agg(column_name, ',' order by ordinal_position) from information_schema.columns
    where table_schema = 'public' and table_name = 'telegram_channel_posts')
    = 'id,tenant_id,channel_id,request_id,text,photo_path,button_text,button_url,status,scheduled_at,started_at,published_at,telegram_message_id,error,created_by,created_by_name,created_at,updated_by,updated_by_name,updated_at' as publicaciones_ok,
  (select count(*) = 2 from pg_index i join pg_class c on c.oid = i.indexrelid
    where c.relname in ('idx_telegram_channels_chat_active', 'idx_telegram_channels_tenant_active')
      and i.indisunique and i.indisvalid and i.indpred is not null)
    and (select count(*) = 5 from pg_constraint where conrelid = 'public.telegram_channel_posts'::regclass
      and conname in ('telegram_channel_posts_channel_fk', 'telegram_channel_posts_content_check', 'telegram_channel_posts_length_check',
                      'telegram_channel_posts_button_check', 'telegram_channel_posts_schedule_check')) as reglas_ok,
  (select bool_and(c.relrowsecurity
      and not has_table_privilege('anon', c.oid, 'select, insert, update, delete')
      and not has_table_privilege('authenticated', c.oid, 'select, insert, update, delete')
      and has_table_privilege('service_role', c.oid, 'select')
      and has_table_privilege('service_role', c.oid, 'insert')
      and has_table_privilege('service_role', c.oid, 'update'))
    from t join pg_class c on c.oid = ('public.' || t.tabla)::regclass)
    and not exists (select 1 from pg_policies p join t on t.tabla = p.tablename where p.schemaname = 'public') as tablas_privadas_ok,
  (select md5(regexp_replace(regexp_replace(prosrc, '--[^\n]*', '', 'g'), '\s', '', 'g')) = '50d379c928fdbfbf8907d89bba49ec6a'
    from pg_proc join f on f.id = pg_proc.oid) as funcion_ok,
  (select not has_function_privilege('anon', id, 'execute') and not has_function_privilege('authenticated', id, 'execute')
    and has_function_privilege('service_role', id, 'execute') from f) as funcion_solo_servidor_ok,
  exists (select 1 from storage.buckets where id = 'canal-promos' and not public and file_size_limit = 10485760) as fotos_privadas_ok,
  (select count(*) = 1 and bool_and(tenant_id = 'f56fdb7c-cf5c-45df-854f-cd040fdd3b95')
    from public.telegram_channel_config where enabled) as solo_17star_ok;
