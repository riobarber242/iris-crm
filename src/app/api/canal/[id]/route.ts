import { NextResponse } from 'next/server';
import { supabaseAdmin } from '@/lib/db';
import { logActivity, ACTIVITY } from '@/lib/activity-log';
import type { SessionPayload } from '@/lib/session';
import { requireChannelStaff, tenantChannels } from '@/lib/telegram/channel';
import { canReschedule, scheduleProblem } from '@/lib/telegram/channel-post';
import { loadPhoto, POST_COLS, type PostRow } from '@/lib/telegram/channel-publish';
import { fail, readDraft, signedPhotos, toView } from '@/lib/telegram/channel-view';

// Una publicación programada. Solo admin y agente, y solo las de su cliente.
//
// PATCH  { version, channelId, changeChannel?, scheduledAt, text, photoPath?, buttonText, buttonUrl }
//        (sin photoPath queda la foto que tenía; null la saca)
// DELETE → la cancela
//
// Las dos guardan con condición: si la tarea ya la tomó para enviarla, no tocan nada.

export const maxDuration = 60;

type Ctx = { params: Promise<{ id: string }> };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const GONE = 'Ya no se puede cambiar: salió, se está enviando o la cancelaron. Mirá el historial.';

async function load({ params }: Ctx): Promise<{ denied: NextResponse } | { session: SessionPayload; row: PostRow }> {
  const access = await requireChannelStaff();
  if ('denied' in access) return access;
  const { id } = await params;
  if (!UUID.test(id)) return { denied: fail('No encontrada', 404) };
  const { data, error } = await supabaseAdmin
    .from('telegram_channel_posts').select(POST_COLS).eq('id', id).eq('tenant_id', access.session.tenant_id).is('deleted_at', null).maybeSingle();
  if (error) return { denied: fail('No se pudo leer la publicación. Probá de nuevo.', 500) };
  if (!data) return { denied: fail('No encontrada', 404) };
  return canReschedule(data) ? { session: access.session, row: data } : { denied: fail(GONE, 409) };
}

const log = (session: SessionPayload, row: PostRow, estado: string) => logActivity({
  session, action: ACTIVITY.CHANNEL_POST, objectType: 'telegram_channel_post', objectId: row.id,
  details: { estado, para: row.scheduled_at },
});

export async function PATCH(request: Request, ctx: Ctx) {
  const found = await load(ctx);
  if ('denied' in found) return found.denied;
  const { session, row } = found;

  const body = await request.json().catch(() => null);
  const version = String(body?.version ?? '');
  if (Number.isNaN(Date.parse(version))) return fail('Faltan datos. Recargá la página.', 400);
  const draft = readDraft(body, session.tenant_id, row.photo_path);
  if ('problem' in draft) return fail(draft.problem, 400);
  const at = String(body.scheduledAt ?? '');
  const badTime = scheduleProblem(at);
  if (badTime) return fail(badTime, 400);

  try {
    const channels = await tenantChannels(session.tenant_id);
    const channel = channels.find((c) => !c.removed_at);
    if (!channel) return fail('No hay un canal conectado.', 409);
    if (channel.id !== body.channelId) {
      return fail(`El canal conectado ahora es "${channel.title}". Recargá la página y revisá antes de guardar.`, 409);
    }
    // Pasarla a otro canal pide una confirmación aparte: nunca se muda sola.
    if (channel.id !== row.channel_id && body.changeChannel !== true) {
      const old = channels.find((c) => c.id === row.channel_id)?.title ?? 'otro canal';
      return fail(`Estaba programada para "${old}". Confirmá que querés pasarla a "${channel.title}".`, 409);
    }
    if (draft.photo_path) {
      const photo = await loadPhoto(draft.photo_path);
      if ('problem' in photo) return fail(photo.problem, 400);
    }

    const { data: saved, error } = await supabaseAdmin.from('telegram_channel_posts').update({
      ...draft, channel_id: channel.id, status: 'programada', scheduled_at: new Date(at).toISOString(),
      started_at: null, error: null, updated_by: session.sub, updated_by_name: session.name, updated_at: new Date().toISOString(),
    }).eq('id', row.id).eq('tenant_id', session.tenant_id).eq('status', row.status).eq('updated_at', version)
      .select(POST_COLS).maybeSingle();
    if (error) throw new Error(error.message);
    if (!saved) return fail('Cambió mientras la editabas. Mirá cómo quedó antes de volver a tocarla.', 409);

    await log(session, saved, 'editada');
    return NextResponse.json({ post: toView(saved, channels, await signedPhotos([saved])) });
  } catch (err) {
    console.error('[canal]', (err as Error).message);
    return fail('No se pudo guardar el cambio. Probá de nuevo.', 500);
  }
}

export async function DELETE(_req: Request, ctx: Ctx) {
  const found = await load(ctx);
  if ('denied' in found) return found.denied;
  const { session, row } = found;
  const { data, error } = await supabaseAdmin.from('telegram_channel_posts').update({
    status: 'cancelada', updated_by: session.sub, updated_by_name: session.name, updated_at: new Date().toISOString(),
  }).eq('id', row.id).eq('tenant_id', session.tenant_id).eq('status', row.status).select('id').maybeSingle();
  if (error) return fail('No se pudo cancelar. Probá de nuevo.', 500);
  if (!data) return fail(GONE, 409);
  await log(session, row, 'cancelada');
  return NextResponse.json({ ok: true });
}
