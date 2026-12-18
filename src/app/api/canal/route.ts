import { NextResponse } from 'next/server';
import sharp from 'sharp';
import { supabaseAdmin } from '@/lib/db';
import { logActivity, ACTIVITY } from '@/lib/activity-log';
import { callTelegram, TelegramApiError, type TelegramUpload } from '@/lib/telegram/client';
import { CHANNEL_BUCKET, channelReason, channelToken, isUncertain, requireChannelStaff, tenantChannels, type Channel } from '@/lib/telegram/channel';
import { buttonLink, MAX_PHOTO_BYTES, postProblem, type PostStatus } from '@/lib/telegram/channel-post';

// Publicar en el canal de promos. Solo admin y agente. El cliente y el canal salen siempre de
// la sesión: lo que manda la pantalla solo sirve para frenar si no coincide.
//
// GET  ?before=ISO → { channel, posts, more }
// POST { requestId, channelId, text, photoPath, buttonText, buttonUrl } → { post }

export const maxDuration = 60;

const PAGE = 20;
const STUCK_MS = 2 * 60_000; // más que maxDuration: nadie la está enviando
const UPLOAD_TIMEOUT_MS = 30_000;
const UNCERTAIN = 'Telegram no respondió y no se sabe si salió. Fijate en el canal antes de publicarla de nuevo.';
const COLS = 'id, channel_id, text, photo_path, button_text, button_url, status, started_at, published_at, telegram_message_id, error, created_by_name, created_at';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const fail = (error: string, status: number) => NextResponse.json({ error }, { status });

type Row = {
  id: string; channel_id: string; text: string; photo_path: string | null; button_text: string | null; button_url: string | null;
  status: PostStatus; started_at: string | null; published_at: string | null; telegram_message_id: number | null;
  error: string | null; created_by_name: string | null; created_at: string;
};

function toView(row: Row, channels: Channel[], photos: Map<string, string>) {
  const channel = channels.find((c) => c.id === row.channel_id);
  // Se cortó a mitad de camino: tampoco se sabe si salió.
  const stuck = row.status === 'enviando' && Date.now() - new Date(row.started_at ?? row.created_at).getTime() > STUCK_MS;
  const place = channel && (channel.username ?? `c/${String(channel.chat_id).replace(/^-100/, '')}`);
  return {
    id: row.id, text: row.text, button_text: row.button_text, button_url: row.button_url,
    has_photo: !!row.photo_path, photo_url: row.photo_path ? photos.get(row.photo_path) ?? null : null,
    status: stuck ? 'a_revisar' : row.status, error: stuck ? UNCERTAIN : row.error,
    created_at: row.created_at, by: row.created_by_name, channel: channel?.title ?? 'Canal',
    link: row.telegram_message_id && place ? `https://t.me/${place}/${row.telegram_message_id}` : null,
  };
}

async function signedPhotos(rows: Row[]): Promise<Map<string, string>> {
  const paths = rows.flatMap((r) => r.photo_path ?? []);
  if (!paths.length) return new Map();
  const { data, error } = await supabaseAdmin.storage.from(CHANNEL_BUCKET).createSignedUrls(paths, 3600);
  if (error) console.warn('[canal] No se pudieron firmar las fotos:', error.message);
  return new Map((data ?? []).flatMap((d: { path: string | null; signedUrl: string }) => (d.path && d.signedUrl ? [[d.path, d.signedUrl] as [string, string]] : [])));
}

export async function GET(request: Request) {
  const access = await requireChannelStaff();
  if ('denied' in access) return access.denied;
  const tenantId = access.session.tenant_id;
  const before = new URL(request.url).searchParams.get('before');
  if (before && Number.isNaN(Date.parse(before))) return fail('Fecha inválida', 400);

  try {
    let q = supabaseAdmin.from('telegram_channel_posts').select(COLS).eq('tenant_id', tenantId);
    if (before) q = q.lt('created_at', before);
    const [{ data, error }, channels] = await Promise.all([
      q.order('created_at', { ascending: false }).limit(PAGE + 1), tenantChannels(tenantId),
    ]);
    if (error) throw new Error(error.message);
    const rows = ((data ?? []) as Row[]).slice(0, PAGE);
    const photos = await signedPhotos(rows);
    const active = channels.find((c) => !c.removed_at);
    return NextResponse.json({
      channel: active && access.config.bot_token_enc ? { id: active.id, title: active.title, username: active.username } : null,
      posts: rows.map((r) => toView(r, channels, photos)),
      more: (data ?? []).length > PAGE,
    }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (err) {
    console.error('[canal]', (err as Error).message);
    return fail('No se pudo leer el canal. Probá de nuevo.', 500);
  }
}

// Baja la foto y comprueba lo que Telegram exige, antes de registrar nada.
async function loadPhoto(path: string): Promise<{ upload: TelegramUpload } | { problem: string }> {
  const { data, error } = await supabaseAdmin.storage.from(CHANNEL_BUCKET).download(path);
  if (error || !data) return { problem: 'No se encontró la foto. Elegila de nuevo.' };
  let buffer: Buffer = Buffer.from(await data.arrayBuffer());
  try {
    const { format, width = 0, height = 0 } = await sharp(buffer).metadata();
    if (format !== 'jpeg' && format !== 'png' && format !== 'webp') return { problem: 'La foto tiene que ser JPG, PNG o WEBP.' };
    if (width + height > 10_000 || Math.max(width, height) > 20 * Math.min(width, height)) {
      return { problem: 'Telegram no acepta las medidas de esta foto: es demasiado grande o demasiado angosta.' };
    }
    if (format === 'webp') buffer = await sharp(buffer).flatten({ background: '#fff' }).jpeg({ quality: 92 }).toBuffer();
    if (buffer.length > MAX_PHOTO_BYTES) return { problem: 'La foto pesa más de 10 MB, el máximo de Telegram.' };
    const png = format === 'png';
    return { upload: { field: 'photo', data: buffer, name: png ? 'foto.png' : 'foto.jpg', mime: png ? 'image/png' : 'image/jpeg' } };
  } catch {
    return { problem: 'No se pudo abrir la foto. Probá con otra.' };
  }
}

export async function POST(request: Request) {
  const access = await requireChannelStaff();
  if ('denied' in access) return access.denied;
  const { session, config } = access;
  const tenantId = session.tenant_id;

  const body = await request.json().catch(() => null);
  const str = (v: unknown) => (typeof v === 'string' ? v.replace(/\u0000/g, '') : '');
  const requestId = str(body?.requestId);
  const photoPath = str(body?.photoPath) || null;
  const draft = { text: str(body?.text), hasPhoto: !!photoPath, buttonText: str(body?.buttonText), buttonUrl: str(body?.buttonUrl) };
  if (!UUID.test(requestId)) return fail('Faltan datos. Recargá la página.', 400);
  const problem = postProblem(draft);
  if (problem) return fail(problem, 400);
  // Solo fotos subidas por este mismo cliente.
  if (photoPath && !(photoPath.startsWith(`${tenantId}/`) && /^[0-9a-f-]{36}\.(jpg|png|webp)$/.test(photoPath.slice(tenantId.length + 1)))) {
    return fail('Esa foto no es válida. Elegila de nuevo.', 400);
  }

  let channels: Channel[];
  let token: string;
  let upload: TelegramUpload | undefined;
  try {
    token = channelToken(config);
    channels = await tenantChannels(tenantId);
    if (photoPath) {
      const photo = await loadPhoto(photoPath);
      if ('problem' in photo) return fail(photo.problem, 400);
      upload = photo.upload;
    }
  } catch (err) {
    return fail((err as Error).message, 409);
  }
  const channel = channels.find((c) => !c.removed_at);
  if (!channel) return fail('No hay un canal conectado.', 409);
  if (channel.id !== body?.channelId) {
    return fail(`El canal conectado ahora es "${channel.title}". Recargá la página y revisá antes de publicar.`, 409);
  }

  const answer = async (row: Row, repeated = false) =>
    NextResponse.json({ post: toView(row, channels, await signedPhotos([row])), repeated });

  // Se registra ANTES de enviar. El mismo requestId no entra dos veces: con doble clic, el
  // segundo pedido recibe lo que pasó con el primero y no manda nada.
  const button = draft.buttonText.trim();
  const { data: saved, error } = await supabaseAdmin.from('telegram_channel_posts').insert({
    tenant_id: tenantId, channel_id: channel.id, request_id: requestId, text: draft.text.trim(), photo_path: photoPath,
    button_text: button || null, button_url: button ? buttonLink(draft.buttonUrl) : null,
    status: 'enviando', started_at: new Date().toISOString(),
    created_by: session.sub, created_by_name: session.name, updated_by: session.sub, updated_by_name: session.name,
  }).select(COLS).single();
  if (error?.code === '23505') {
    const { data: first } = await supabaseAdmin
      .from('telegram_channel_posts').select(COLS).eq('tenant_id', tenantId).eq('request_id', requestId).maybeSingle();
    return first ? answer(first as Row, true) : fail('Ya se estaba publicando. Mirá el historial.', 409);
  }
  if (error || !saved) {
    console.error('[canal] No se pudo registrar la publicación:', error?.message);
    return fail('No se pudo registrar la publicación y no salió nada. Probá de nuevo.', 500);
  }
  const row = saved as Row;

  let result: Pick<Row, 'status' | 'error' | 'published_at' | 'telegram_message_id'>;
  try {
    const params = {
      chat_id: channel.chat_id,
      ...(row.button_text ? { reply_markup: JSON.stringify({ inline_keyboard: [[{ text: row.button_text, url: row.button_url }]] }) } : {}),
    };
    const sent = upload
      ? await callTelegram<{ message_id: number }>(token, 'sendPhoto', { ...params, ...(row.text ? { caption: row.text } : {}) }, { upload, timeoutMs: UPLOAD_TIMEOUT_MS })
      // Sin la tarjeta que Telegram arma con los links: sale lo mismo que se vio antes de publicar.
      : await callTelegram<{ message_id: number }>(token, 'sendMessage', { ...params, text: row.text, link_preview_options: { is_disabled: true } });
    result = { status: 'publicada', error: null, published_at: new Date().toISOString(), telegram_message_id: sent.message_id };
  } catch (err) {
    // Sin respuesta no se sabe si salió: queda a revisar y nadie la reintenta sola.
    const rejected = err instanceof TelegramApiError && !isUncertain(err) ? err : null;
    console.error(`[canal] ${rejected ? 'Rechazada' : 'Sin respuesta'} post=${row.id}: ${(err as Error).message}`);
    result = {
      status: rejected ? 'fallida' : 'a_revisar', error: rejected ? `No se publicó. ${channelReason(rejected)}` : UNCERTAIN,
      published_at: null, telegram_message_id: null,
    };
  }

  // Si no se puede guardar, queda "enviando" y a los 2 minutos se muestra a revisar.
  const save = () => supabaseAdmin.from('telegram_channel_posts')
    .update({ ...result, updated_at: new Date().toISOString() }).eq('id', row.id).eq('tenant_id', tenantId);
  let { error: saveErr } = await save();
  if (saveErr) ({ error: saveErr } = await save());
  if (saveErr) console.error(`[canal] No se pudo guardar el resultado post=${row.id}:`, saveErr.message);

  await logActivity({
    session, action: ACTIVITY.CHANNEL_POST, objectType: 'telegram_channel_post', objectId: row.id,
    details: { estado: result.status, canal: channel.title },
  });
  return answer({ ...row, ...result });
}
