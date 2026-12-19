-- IRIS CRM — Completar por dónde entraron las cargas de Casino 17Star desde el 18/12/2026
-- (hora argentina). Correr ENTERO en Supabase → SQL Editor, UNA vez publicado el cambio
-- que guarda el canal. Idempotente: solo toca cargas que siguen "sin dato".
--
-- El dato sale del mensaje con el que se creó cada carga. Si falta el mensaje, o su línea o
-- cuenta no es de este cliente, la carga queda "sin dato". No cambia montos, estados, caja
-- ni fichas, y no toca a ningún otro cliente.
begin;
set local lock_timeout = '5s';

update public.comprobantes c
set canal = o.canal, canal_cuenta_id = o.cuenta_id, canal_cuenta_nombre = o.cuenta
from (
  select m.id, m.tenant_id, m.channel as canal, w.id as cuenta_id, w.label as cuenta
  from public.messages m
  join public.whatsapp_numbers w on w.id = m.whatsapp_number_id and w.tenant_id = m.tenant_id
  where m.channel = 'whatsapp' and m.role = 'user'
  union all
  select m.id, m.tenant_id, m.channel, t.id, t.label
  from public.messages m
  join public.telegram_accounts t on t.id = m.telegram_account_id and t.tenant_id = m.tenant_id
  where m.channel = 'telegram' and m.role = 'user'
) o
where c.tenant_id = 'f56fdb7c-cf5c-45df-854f-cd040fdd3b95'
  and c.tipo = 'carga'
  and c.canal is null
  and c.created_at >= '2026-12-18T00:00:00-03:00'
  and o.id = c.source_message_id
  and o.tenant_id = c.tenant_id;

commit;

-- ── Comprobación: cómo quedaron esas cargas, por canal y cuenta ──────────────
select coalesce(canal, 'sin dato') as canal, canal_cuenta_nombre as cuenta, count(*) as cargas
from public.comprobantes
where tenant_id = 'f56fdb7c-cf5c-45df-854f-cd040fdd3b95' and tipo = 'carga'
  and created_at >= '2026-12-18T00:00:00-03:00'
group by 1, 2 order by 3 desc;
