import { NextResponse } from 'next/server';
import { supabaseAdmin } from '@/lib/db';
import { logActivity, ACTIVITY } from '@/lib/activity-log';
import type { TelegramUpload } from '@/lib/telegram/client';
import { channelToken, requireChannelStaff, tenantChannels, type Channel } from '@/lib/telegram/channel';
import { scheduleProblem } from '@/lib/telegram/channel-post';
import { loadPhoto, POST_COLS, saveResult, sendPost, type PostRow } from '@/lib/telegram/channel-publish';
import { fail, readDraft, signedPhotos, toView } from '@/lib/telegram/channel-view';

// Publicar en el canal de promos, ahora o programado. Solo admin y agente. El cliente y el
// canal salen siempre de la sesión: lo que manda la pantalla solo sirve para frenar si no coincide.
//
// GET  ?before=cursor → { channel, posts, more, cursor, scheduled }
// POST { requestId, channelId, text, photoPath, buttonText, buttonUrl, scheduledAt? } → { post }
// Editar y cancelar lo programado: /api/canal/[id]. Eliminar: /api/canal/[id]/eliminar.

export const maxDuration = 60;

const PAGE = 20;
const ATTENTION_MS = 7 * 24 * 60 * 60_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export async function GET(request: Request) {
  const access = await requireChannelStaff();
  if ('denied' in access) return access.denied;
  const tenantId = access.session.tenant_id;
  const before = new URL(request.url).searchParams.get('before');
  if (before && Number.isNaN(Date.parse(before))) return fail('Fecha inválida', 400);

  try {
    const posts = () => supabaseAdmin.from('telegram_channel_posts').select(POST_COLS).eq('tenant_id', tenantId).is('deleted_at', null);
    // Por último cambio y no por creación: una programada hace días aparece arriba cuando sale.
    let q = posts().neq('status', 'programada');
    if (before) q = q.lt('updated_at', before);
    const none = { data: [], error: null };
    const [history, failed, next, channels] = await Promise.all([
      q.order('updated_at', { ascending: false }).limit(PAGE + 1),
      // Programadas que no salieron en los últimos días: van aparte, para que no se pierdan.
      before ? none : posts().in('status', ['fallida', 'a_revisar']).not('scheduled_at', 'is', null)
        .gte('updated_at', new Date(Date.now() - ATTENTION_MS).toISOString()).order('updated_at', { ascending: false }).limit(50),
      before ? none : posts().eq('status', 'programada').order('scheduled_at').limit(200),
      tenantChannels(tenantId),
    ]);
    const error = history.error ?? failed.error ?? next.error;
    if (error) throw new Error(error.message);
    const rows = ((history.data ?? []) as PostRow[]).slice(0, PAGE);
    const scheduled = [...(failed.data ?? []), ...(next.data ?? [])] as PostRow[];
    const photos = await signedPhotos([...rows, ...scheduled]);
    const active = channels.find((c) => !c.removed_at);
    return NextResponse.json({
      channel: active && access.config.bot_token_enc ? { id: active.id, title: active.title, username: active.username } : null,
      posts: rows.map((r) => toView(r, channels, photos)),
      more: (history.data ?? []).length > PAGE,
      cursor: rows.at(-1)?.updated_at ?? null,
      scheduled: scheduled.map((r) => toView(r, channels, photos)),
    }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (err) {
    console.error('[canal]', (err as Error).message);
    return fail('No se pudo leer el canal. Probá de nuevo.', 500);
  }
}

export async function POST(request: Request) {
  const access = await requireChannelStaff();
  if ('denied' in access) return access.denied;
  const { session, config } = access;
  const tenantId = session.tenant_id;

  const body = await request.json().catch(() => null);
  const requestId = String(body?.requestId ?? '');
  if (!UUID.test(requestId)) return fail('Faltan datos. Recargá la página.', 400);
  const draft = readDraft(body, tenantId, null);
  if ('problem' in draft) return fail(draft.problem, 400);
  // Si la pantalla manda scheduledAt, aunque venga mal, nunca se publica en el momento.
  const scheduledAt = body.scheduledAt === undefined ? null : String(body.scheduledAt);
  const badTime = scheduledAt === null ? null : scheduleProblem(scheduledAt);
  if (badTime) return fail(badTime, 400);

  let channels: Channel[];
  let token: string;
  let upload: TelegramUpload | undefined;
  try {
    token = channelToken(config);
    channels = await tenantChannels(tenantId);
    if (draft.photo_path) {
      const photo = await loadPhoto(draft.photo_path);
      if ('problem' in photo) return fail(photo.problem, 400);
      upload = photo.upload;
    }
  } catch (err) {
    return fail((err as Error).message, 409);
  }
  const channel = channels.find((c) => !c.removed_at);
  if (!channel) return fail('No hay un canal conectado.', 409);
  if (channel.id !== body.channelId) {
    return fail(`El canal conectado ahora es "${channel.title}". Recargá la página y revisá antes de publicar.`, 409);
  }

  const answer = async (row: PostRow, repeated = false) =>
    NextResponse.json({ post: toView(row, channels, await signedPhotos([row])), repeated });

  // Se registra ANTES de enviar. El mismo requestId no entra dos veces: con doble clic, el
  // segundo pedido recibe lo que pasó con el primero y no manda nada.
  const { data: saved, error } = await supabaseAdmin.from('telegram_channel_posts').insert({
    tenant_id: tenantId, channel_id: channel.id, request_id: requestId, ...draft,
    ...(scheduledAt === null
      ? { status: 'enviando', started_at: new Date().toISOString() }
      : { status: 'programada', scheduled_at: new Date(scheduledAt).toISOString() }),
    created_by: session.sub, created_by_name: session.name, updated_by: session.sub, updated_by_name: session.name,
  }).select(POST_COLS).single();
  if (error?.code === '23505') {
    const { data: first } = await supabaseAdmin
      .from('telegram_channel_posts').select(POST_COLS).eq('tenant_id', tenantId).eq('request_id', requestId).maybeSingle();
    return first ? answer(first as PostRow, true) : fail('Ya se estaba publicando. Mirá el historial.', 409);
  }
  if (error || !saved) {
    console.error('[canal] No se pudo registrar la publicación:', error?.message);
    return fail('No se pudo registrar la publicación y no salió nada. Probá de nuevo.', 500);
  }
  let row = saved as PostRow;

  if (scheduledAt === null) {
    const result = await sendPost(token, channel, row, upload);
    await saveResult(row, result);
    row = { ...row, ...result };
  }
  await logActivity({
    session, action: ACTIVITY.CHANNEL_POST, objectType: 'telegram_channel_post', objectId: row.id,
    details: { estado: row.status, canal: channel.title, ...(row.scheduled_at ? { para: row.scheduled_at } : {}) },
  });
  return answer(row);
}
