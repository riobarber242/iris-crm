-- IRIS CRM — Respuesta automática a "TELEGRAM" y texto aparte para cargas por Telegram.
-- Correr ENTERO en Supabase → SQL Editor, ANTES del deploy. Idempotente.
-- No manda ningún mensaje y deja la respuesta automática APAGADA.
begin;
set local lock_timeout = '5s';

-- Cuándo salió la última invitación automática a este contacto: evita mandar dos seguidas.
alter table public.contacts add column if not exists telegram_invited_at timestamptz;

-- Casino 17Star: la cuenta a la que se invita (Iris Club) y el texto de recarga confirmada
-- para las cargas por Telegram, sin la parte que invita a Telegram. El de WhatsApp no
-- cambia. Si ya hay algo cargado, se respeta.
insert into public.settings (tenant_id, key, value)
select a.tenant_id, 'telegram_auto_invite_account', a.id::text
from public.telegram_accounts a
where a.tenant_id = 'f56fdb7c-cf5c-45df-854f-cd040fdd3b95' and a.label = 'Iris Club' and a.removed_at is null
  and not exists (select 1 from public.settings s where s.tenant_id = a.tenant_id and s.key = 'telegram_auto_invite_account');

insert into public.settings (tenant_id, key, value)
select 'f56fdb7c-cf5c-45df-854f-cd040fdd3b95', 'auto_verificacion_template_telegram',
       '✅Tu recarga de $monto fue confirmada ✅$bono¡Ya podés jugar, mucha suerte! 🍀'
where not exists (select 1 from public.settings
  where tenant_id = 'f56fdb7c-cf5c-45df-854f-cd040fdd3b95' and key = 'auto_verificacion_template_telegram');

commit;
notify pgrst, 'reload schema';

-- ── Comprobación: UNA fila, todo en true ─────────────────────────────────────
select
  (select count(*) = 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'contacts' and column_name = 'telegram_invited_at'
      and data_type = 'timestamp with time zone' and is_nullable = 'YES') as columna_ok,
  (select count(*) = 1 from public.settings s join public.telegram_accounts a on a.id::text = s.value and a.tenant_id = s.tenant_id
    where s.tenant_id = 'f56fdb7c-cf5c-45df-854f-cd040fdd3b95' and s.key = 'telegram_auto_invite_account'
      and a.label = 'Iris Club' and a.removed_at is null) as invita_a_iris_club_ok,
  (select count(*) = 1 from public.settings
    where tenant_id = 'f56fdb7c-cf5c-45df-854f-cd040fdd3b95' and key = 'auto_verificacion_template_telegram'
      and value not ilike '%telegram%') as texto_telegram_ok,
  (select count(*) = 0 from public.settings where key = 'telegram_auto_invite' and value = 'true') as apagada_ok;
