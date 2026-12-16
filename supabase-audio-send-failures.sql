-- ─────────────────────────────────────────────────────────────────────────────
-- Registro de fallas al enviar audios desde Conversaciones.
--
-- Contexto (16/12/2026): "los audios no se mandan" no dejaba rastro en ninguna
-- tabla. Las fallas del servidor vivían solo en los logs de Vercel (~32 días) y
-- las del navegador (micrófono, red, timeout) no quedaban en ningún lado.
--
-- Solo se lee desde acá / service_role: RLS activo y sin políticas. Idempotente.
-- Pegar entero en el SQL Editor.
-- ─────────────────────────────────────────────────────────────────────────────

create table if not exists audio_send_failures (
  id                   uuid primary key default gen_random_uuid(),
  tenant_id            uuid not null references tenants(id) on delete cascade,
  contact_id           uuid references contacts(id) on delete set null,
  -- Sin FK a propósito: el registro sobrevive al borrado del operador.
  agent_id             text,
  agent_name           text,
  -- grabacion | red | respuesta  → las reporta el navegador
  -- datos | conversion | subida | envio_meta | guardado | interno → el servidor
  -- rechazo_meta → Meta aceptó el envío y lo rechazó después (webhook)
  stage                text not null,
  error_code           integer,          -- código de Meta, si hay
  http_status          integer,
  error_message        text,
  mime                 text,
  size_bytes           integer,
  user_agent           text,
  whatsapp_message_id  text,
  occurred_at          timestamptz not null default now(),  -- cuándo falló
  created_at           timestamptz not null default now(),  -- cuándo se registró
  constraint audio_send_failures_stage_check check (stage in (
    'grabacion', 'red', 'respuesta',
    'datos', 'conversion', 'subida', 'envio_meta', 'guardado', 'interno',
    'rechazo_meta'
  )),
  -- Meta reenvía el mismo status: un rechazo por mensaje. (Los null no chocan.)
  constraint audio_send_failures_wamid_key unique (whatsapp_message_id)
);

alter table audio_send_failures enable row level security;

create index if not exists audio_send_failures_tenant_idx
  on audio_send_failures (tenant_id, occurred_at desc);

notify pgrst, 'reload schema';

-- VERIFICACIÓN: RLS activo (esperado: true) y últimas fallas.
select relrowsecurity from pg_class where relname = 'audio_send_failures';

select f.occurred_at, t.name as cliente, f.agent_name, f.stage, f.error_code,
       f.error_message, f.mime, f.size_bytes, f.user_agent
from audio_send_failures f join tenants t on t.id = f.tenant_id
order by f.occurred_at desc limit 50;
