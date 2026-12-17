-- IRIS CRM — Telegram (Etapa 2: fotos, audios y comprobantes). Correr ENTERO en
-- Supabase → SQL Editor, ANTES de deployar el código. Idempotente.
--
-- Solo toca audio_send_failures (el registro de fallas): ahora dice de qué canal y de
-- qué tipo de archivo es cada una. Las filas que ya existen quedan como
-- 'whatsapp' / 'audio', que es lo que son. Los mensajes y contactos no se tocan.

begin;
set local lock_timeout = '5s';

alter table public.audio_send_failures add column if not exists channel    text not null default 'whatsapp';
alter table public.audio_send_failures add column if not exists media_type text not null default 'audio';

-- Un video de Telegram puede pesar hasta 4 GB: no entra en integer.
alter table public.audio_send_failures alter column size_bytes type bigint;

alter table public.audio_send_failures drop constraint if exists audio_send_failures_channel_check;
alter table public.audio_send_failures add constraint audio_send_failures_channel_check
  check (channel in ('whatsapp', 'telegram'));

alter table public.audio_send_failures drop constraint if exists audio_send_failures_media_type_check;
alter table public.audio_send_failures add constraint audio_send_failures_media_type_check
  check (media_type in ('image', 'audio', 'video', 'document'));

-- Las etapas de siempre + envio_telegram (Telegram rechazó el envío) y
-- descarga (no se pudo traer un archivo que mandó el cliente).
alter table public.audio_send_failures drop constraint if exists audio_send_failures_stage_check;
alter table public.audio_send_failures add constraint audio_send_failures_stage_check check (stage in (
  'grabacion', 'red', 'respuesta',
  'datos', 'conversion', 'subida', 'envio_meta', 'guardado', 'interno',
  'rechazo_meta',
  'envio_telegram', 'descarga'
));

commit;

notify pgrst, 'reload schema';

-- ── Comprobación ─────────────────────────────────────────────────────────────
-- Tiene que devolver UNA fila: columnas_ok, checks_ok y rls_ok en true, y fallas_telegram = 0.
select
  (select count(*) = 2 from information_schema.columns where table_schema = 'public'
     and table_name = 'audio_send_failures' and column_name in ('channel', 'media_type')) as columnas_ok,
  (select count(*) = 3 from pg_constraint where conrelid = 'public.audio_send_failures'::regclass
     and conname in ('audio_send_failures_channel_check', 'audio_send_failures_media_type_check', 'audio_send_failures_stage_check')) as checks_ok,
  (select relrowsecurity from pg_class where oid = 'public.audio_send_failures'::regclass) as rls_ok,
  (select count(*) from public.audio_send_failures where channel = 'whatsapp') as fallas_whatsapp,
  (select count(*) from public.audio_send_failures where channel = 'telegram') as fallas_telegram;
