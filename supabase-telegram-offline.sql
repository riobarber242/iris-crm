-- IRIS CRM — Texto del aviso offline por Telegram para Casino 17Star.
-- Correr ENTERO en Supabase → SQL Editor. Idempotente. No manda ningún mensaje, no toca el
-- aviso de WhatsApp y deja el aviso por Telegram APAGADO. Si ya hay un texto cargado, se respeta.
insert into public.settings (tenant_id, key, value)
select 'f56fdb7c-cf5c-45df-854f-cd040fdd3b95', 'telegram_offline_msg',
'CERRADO 👇
Aviso en el canal cuando vuelva, es muy importante que te unas 🙌
https://t.me/irisclub_oficial
Dejá tu mensaje y te respondo cuando vuelva a estar activa 🙏'
where not exists (select 1 from public.settings
  where tenant_id = 'f56fdb7c-cf5c-45df-854f-cd040fdd3b95' and key = 'telegram_offline_msg');

-- ── Comprobación: UNA fila, todo en true ─────────────────────────────────────
select
  (select count(*) = 1 from public.settings
    where tenant_id = 'f56fdb7c-cf5c-45df-854f-cd040fdd3b95' and key = 'telegram_offline_msg'
      and value like '%t.me/irisclub_oficial%') as texto_ok,
  (select count(*) = 0 from public.settings where key = 'telegram_offline' and value = 'true') as apagado_ok;
