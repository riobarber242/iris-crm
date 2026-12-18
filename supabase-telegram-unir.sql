-- OJO: después de supabase-telegram-cuentas.sql NO volver a correr este archivo (pisaría lo nuevo).
-- IRIS CRM — Telegram (Etapa 3: unir contactos). Correr ENTERO en Supabase → SQL Editor,
-- ANTES de deployar el código. Idempotente. No une ni borra ningún contacto: solo
-- prepara la base. La versión que está en producción sigue andando igual.
begin;
set local lock_timeout = '5s';

-- ── 1. Un contacto de WhatsApp puede tener además su chat de Telegram ────────
alter table public.contacts drop constraint if exists contacts_channel_check;
alter table public.contacts add constraint contacts_channel_check check (
  (channel = 'whatsapp' and phone is not null)
  or
  (channel = 'telegram' and phone is null and telegram_chat_id is not null)
);

-- ── 2. Canal de cada mensaje ─────────────────────────────────────────────────
-- Los que ya existen quedan 'whatsapp' sin reescribir la tabla; después se corrigen
-- los de contactos de Telegram. El default se saca para que decida el trigger.
alter table public.messages add column if not exists channel text not null default 'whatsapp';
alter table public.messages alter column channel drop default;
alter table public.messages drop constraint if exists messages_channel_check;
alter table public.messages add constraint messages_channel_check check (channel in ('whatsapp', 'telegram'));

create or replace function public.messages_set_channel() returns trigger
language plpgsql set search_path = public as $$
begin
  if new.channel is null then
    new.channel := case
      when new.telegram_message_key is not null then 'telegram'
      when exists (select 1 from contacts c where c.id = new.contact_id and c.phone is null) then 'telegram'
      else 'whatsapp' end;
  end if;
  return new;
end $$;
drop trigger if exists trg_messages_set_channel on public.messages;
create trigger trg_messages_set_channel before insert on public.messages
  for each row execute function public.messages_set_channel();

update public.messages m set channel = 'telegram'
from public.contacts c
where c.id = m.contact_id and m.channel = 'whatsapp'
  and (c.phone is null or m.telegram_message_key is not null);

-- ── 3. Registro de uniones y códigos ─────────────────────────────────────────
-- Sin FK a contacts: el registro sobrevive aunque después se borre el contacto.
create table if not exists public.contact_merges (
  id                  uuid primary key default gen_random_uuid(),
  tenant_id           uuid not null references public.tenants(id) on delete cascade,
  contact_id          uuid not null,          -- el de WhatsApp, que queda
  telegram_contact_id uuid not null,          -- el de Telegram, que se absorbe
  telegram_before     jsonb not null,         -- las dos fichas como estaban
  whatsapp_before     jsonb not null,
  moved_comprobantes  uuid[] not null default '{}',
  moved_messages      integer not null default 0,
  method              text not null check (method in ('codigo', 'manual')),
  merged_by           uuid,
  merged_by_name      text,
  merged_at           timestamptz not null default now(),
  undone_by           uuid,
  undone_by_name      text,
  undone_at           timestamptz
);
create index if not exists idx_contact_merges_contact  on public.contact_merges (tenant_id, contact_id);
create index if not exists idx_contact_merges_absorbed on public.contact_merges (tenant_id, telegram_contact_id);

create table if not exists public.contact_link_codes (
  id              uuid primary key default gen_random_uuid(),
  tenant_id       uuid not null references public.tenants(id) on delete cascade,
  contact_id      uuid not null references public.contacts(id) on delete cascade,
  code            text not null,
  created_by      uuid,
  created_by_name text,
  created_at      timestamptz not null default now(),
  expires_at      timestamptz not null,
  used_at         timestamptz,
  unique (tenant_id, code)
);
create index if not exists idx_contact_link_codes_contact on public.contact_link_codes (contact_id);

alter table public.contact_merges     enable row level security;
alter table public.contact_link_codes enable row level security;
revoke all on public.contact_merges, public.contact_link_codes from anon, authenticated;
grant  all on public.contact_merges, public.contact_link_codes to service_role;

-- ── 4. Unir ──────────────────────────────────────────────────────────────────
-- Todo o nada. Si hay un motivo para no unir devuelve { ok:false, error } sin tocar nada.
create or replace function public.fn_merge_contacts(
  p_tenant_id uuid, p_contact_id uuid, p_telegram_contact_id uuid,
  p_method text, p_actor_id uuid default null, p_actor_name text default null
) returns jsonb language plpgsql security definer set search_path = public as $$
declare
  w contacts; t contacts; uw text; ut text;
  v_comps uuid[]; v_msgs int; v_unread timestamptz; v_merge uuid;
begin
  -- Candado sobre las dos fichas, siempre en el mismo orden: un mensaje que entra
  -- justo ahora espera y después cae en el contacto unido.
  perform 1 from contacts where tenant_id = p_tenant_id
    and id in (p_contact_id, p_telegram_contact_id) order by id for update;
  select * into w from contacts where id = p_contact_id          and tenant_id = p_tenant_id;
  select * into t from contacts where id = p_telegram_contact_id and tenant_id = p_tenant_id;

  if w.id is null or t.id is null then return jsonb_build_object('ok', false, 'error', 'No se encontró uno de los dos contactos.'); end if;
  if w.phone is null or t.phone is not null then return jsonb_build_object('ok', false, 'error', 'Tiene que ser un contacto de WhatsApp y uno de Telegram.'); end if;
  if w.telegram_chat_id is not null then return jsonb_build_object('ok', false, 'error', 'Ese contacto de WhatsApp ya está unido a un Telegram.'); end if;
  if coalesce(w.blocked, false) or coalesce(t.blocked, false) or 'bloqueado' in (w.status, t.status) then
    return jsonb_build_object('ok', false, 'error', 'Uno de los dos contactos está bloqueado. Desbloquealo antes de unir.'); end if;
  uw := nullif(btrim(w.casino_username), ''); ut := nullif(btrim(t.casino_username), '');
  if lower(uw) <> lower(ut) then
    return jsonb_build_object('ok', false, 'error', format('Tienen usuarios de casino distintos (%s y %s). Corregí el que esté mal antes de unir.', uw, ut)); end if;
  if exists (select 1 from comprobantes where contact_id in (w.id, t.id) and casino_deposit_state in ('in_flight', 'unknown')) then
    return jsonb_build_object('ok', false, 'error', 'Hay una carga acreditándose o a revisar. Resolvela antes de unir.'); end if;

  -- Solo cambia de quién es cada cosa. Montos, estados y movimientos no se tocan.
  with m as (update comprobantes set contact_id = w.id where contact_id = t.id returning id)
    select coalesce(array_agg(id), '{}') into v_comps from m;
  select min(created_at) into v_unread from messages
    where contact_id = t.id and role = 'user' and (t.last_read_at is null or created_at > t.last_read_at);
  update messages set contact_id = w.id where contact_id = t.id;
  get diagnostics v_msgs = row_count;
  update audio_send_failures set contact_id = w.id where contact_id = t.id;

  insert into contact_merges (tenant_id, contact_id, telegram_contact_id, telegram_before, whatsapp_before,
                              moved_comprobantes, moved_messages, method, merged_by, merged_by_name)
  values (p_tenant_id, w.id, t.id, to_jsonb(t), to_jsonb(w), v_comps, v_msgs, p_method, p_actor_id, p_actor_name)
  returning id into v_merge;

  delete from contacts where id = t.id; -- ya no le queda nada colgado
  update contacts set
    telegram_chat_id = t.telegram_chat_id, telegram_name = t.telegram_name, telegram_username = t.telegram_username,
    casino_username   = coalesce(uw, ut),
    assigned_agent_id = coalesce(w.assigned_agent_id, t.assigned_agent_id),
    notes             = nullif(concat_ws(E'\n', nullif(btrim(w.notes), ''), nullif(btrim(t.notes), '')), ''),
    -- Lo que estaba sin leer en Telegram sigue sin leer.
    last_read_at      = case when v_unread <= w.last_read_at then v_unread - interval '1 millisecond' else w.last_read_at end
  where id = w.id;

  return jsonb_build_object('ok', true, 'contact_id', w.id, 'merge_id', v_merge);
end $$;

-- ── 5. Canjear el código que llegó por Telegram ──────────────────────────────
create or replace function public.fn_redeem_link_code(p_tenant_id uuid, p_code text, p_telegram_contact_id uuid)
returns jsonb language plpgsql security definer set search_path = public as $$
declare k contact_link_codes; r jsonb;
begin
  -- Telegram reintentó un aviso que ya se había procesado: no hay nada que hacer.
  if exists (select 1 from contacts where id = p_telegram_contact_id and tenant_id = p_tenant_id and phone is not null) then
    return jsonb_build_object('ok', true, 'contact_id', p_telegram_contact_id, 'already', true); end if;
  select * into k from contact_link_codes where tenant_id = p_tenant_id and code = upper(p_code) for update;
  if k.id is null or k.used_at is not null or k.expires_at < now() then
    return jsonb_build_object('ok', false, 'error', 'El código no existe, ya se usó o está vencido.'); end if;
  r := fn_merge_contacts(p_tenant_id, k.contact_id, p_telegram_contact_id, 'codigo', k.created_by, k.created_by_name);
  if (r->>'ok')::boolean then update contact_link_codes set used_at = now() where id = k.id; end if;
  return r;
end $$;

-- ── 6. Deshacer ──────────────────────────────────────────────────────────────
-- El contacto de Telegram vuelve con su id de siempre, sus cargas y TODOS los mensajes
-- de Telegram (también los posteriores a la unión). Lo de WhatsApp queda donde está.
create or replace function public.fn_unmerge_contacts(
  p_tenant_id uuid, p_merge_id uuid, p_actor_id uuid default null, p_actor_name text default null
) returns jsonb language plpgsql security definer set search_path = public as $$
declare g contact_merges; w contacts; t contacts; b contacts; v_both text;
begin
  select * into g from contact_merges where id = p_merge_id and tenant_id = p_tenant_id for update;
  if g.id is null or g.undone_at is not null then return jsonb_build_object('ok', false, 'error', 'Esa unión no existe o ya se deshizo.'); end if;
  select * into w from contacts where id = g.contact_id and tenant_id = p_tenant_id for update;
  t := jsonb_populate_record(null::contacts, g.telegram_before);
  b := jsonb_populate_record(null::contacts, g.whatsapp_before);
  if w.id is null or w.telegram_chat_id is distinct from t.telegram_chat_id then
    return jsonb_build_object('ok', false, 'error', 'El contacto unido ya no existe o cambió. No se puede deshacer.'); end if;
  if exists (select 1 from comprobantes where contact_id = w.id and casino_deposit_state in ('in_flight', 'unknown')) then
    return jsonb_build_object('ok', false, 'error', 'Hay una carga acreditándose o a revisar. Resolvela antes de deshacer.'); end if;

  -- Se suelta el chat primero: es único por cliente. Cada dato vuelve a como estaba
  -- solo si nadie lo cambió después de unir. El nombre va junto con el usuario: un
  -- trigger copia uno en el otro.
  v_both := nullif(concat_ws(E'\n', nullif(btrim(b.notes), ''), nullif(btrim(t.notes), '')), '');
  update contacts set
    telegram_chat_id = null, telegram_name = null, telegram_username = null,
    name              = case when nullif(btrim(b.casino_username), '') is null and w.casino_username = btrim(t.casino_username)
                              and w.name = w.casino_username then b.name else w.name end,
    casino_username   = case when nullif(btrim(b.casino_username), '') is null and w.casino_username = btrim(t.casino_username)
                             then b.casino_username else w.casino_username end,
    assigned_agent_id = case when b.assigned_agent_id is null and w.assigned_agent_id = t.assigned_agent_id then null else w.assigned_agent_id end,
    notes             = case when w.notes is not distinct from v_both then b.notes else w.notes end
  where id = w.id;

  t.telegram_name := w.telegram_name; t.telegram_username := w.telegram_username;
  t.last_read_at  := w.last_read_at;
  insert into contacts select t.*;

  -- Las cargas que ya eran de Telegram + las que entraron después por Telegram.
  update comprobantes c set contact_id = t.id
  where c.contact_id = w.id and (c.id = any(g.moved_comprobantes)
    or exists (select 1 from messages m where m.id = c.source_message_id and m.channel = 'telegram'));
  update messages            set contact_id = t.id where contact_id = w.id and channel = 'telegram';
  update audio_send_failures set contact_id = t.id where contact_id = w.id and channel = 'telegram';
  update contact_merges set undone_at = now(), undone_by = p_actor_id, undone_by_name = p_actor_name where id = g.id;

  return jsonb_build_object('ok', true, 'contact_id', w.id, 'telegram_contact_id', t.id);
end $$;

-- Solo el servidor puede ejecutarlas.
revoke execute on function
  public.fn_merge_contacts(uuid, uuid, uuid, text, uuid, text),
  public.fn_redeem_link_code(uuid, text, uuid),
  public.fn_unmerge_contacts(uuid, uuid, uuid, text)
  from public, anon, authenticated;
grant execute on function
  public.fn_merge_contacts(uuid, uuid, uuid, text, uuid, text),
  public.fn_redeem_link_code(uuid, text, uuid),
  public.fn_unmerge_contacts(uuid, uuid, uuid, text)
  to service_role;

commit;
notify pgrst, 'reload schema';

-- ── Comprobación: UNA fila, todo en true y uniones = 0 ───────────────────────
select
  not exists (select 1 from public.messages m join public.contacts c on c.id = m.contact_id
              where c.phone is null and m.channel <> 'telegram') as canales_ok,
  (select count(*) = 1 from pg_trigger where tgname = 'trg_messages_set_channel') as trigger_ok,
  (select bool_and(relrowsecurity) from pg_class where relname in ('contact_merges', 'contact_link_codes')) as rls_ok,
  not has_function_privilege('anon', 'public.fn_merge_contacts(uuid, uuid, uuid, text, uuid, text)', 'execute') as anon_no_une,
  not has_function_privilege('anon', 'public.fn_redeem_link_code(uuid, text, uuid)', 'execute') as anon_no_canjea,
  not has_function_privilege('anon', 'public.fn_unmerge_contacts(uuid, uuid, uuid, text)', 'execute') as anon_no_deshace,
  (select count(*) from public.contact_merges) as uniones;
