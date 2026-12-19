import sharp from 'sharp';
import { supabaseAdmin } from '@/lib/db';
import { logActivity, ACTIVITY } from '@/lib/activity-log';
import { notifyAgent } from '@/lib/push';
import { callTelegram, TelegramApiError, type TelegramUpload } from './client';
import { CHANNEL_BUCKET, channelConfig, channelReason, channelToken, isUncertain, tenantChannels, type Channel } from './channel';
import { arLabel, MAX_LATE_MS, MAX_PHOTO_BYTES, type PostStatus } from './channel-post';

// Envío de una publicación del canal. Lo usan "Publicar ahora" y la tarea de programadas.

export const POST_COLS = 'id, tenant_id, channel_id, text, photo_path, button_text, button_url, status, scheduled_at, started_at, published_at, telegram_message_id, error, created_by, created_by_name, created_at, updated_by, updated_by_name, updated_at';

export type PostRow = {
  id: string; tenant_id: string; channel_id: string; text: string; photo_path: string | null;
  button_text: string | null; button_url: string | null; status: PostStatus; scheduled_at: string | null;
  started_at: string | null; published_at: string | null; telegram_message_id: number | null; error: string | null;
  created_by: string | null; created_by_name: string | null; created_at: string;
  updated_by: string | null; updated_by_name: string | null; updated_at: string;
};
// started_at: null = no se llegó a intentar; sin el campo, no se toca.
type PostResult = Pick<PostRow, 'status' | 'error' | 'published_at' | 'telegram_message_id'> & { started_at?: null };

export const UNCERTAIN = 'Telegram no respondió y no se sabe si salió. Fijate en el canal antes de publicarla de nuevo.';
const UPLOAD_TIMEOUT_MS = 30_000;
const STUCK_MS = 6 * 60_000; // más que maxDuration de la tarea: nadie la está enviando

// Baja la foto y comprueba lo que Telegram exige.
export async function loadPhoto(path: string): Promise<{ upload: TelegramUpload } | { problem: string }> {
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

// La manda UNA vez. La fila ya tiene que estar en "enviando". Nunca tira.
export async function sendPost(token: string, channel: Channel, row: PostRow, upload?: TelegramUpload): Promise<PostResult> {
  try {
    const params = {
      chat_id: channel.chat_id,
      ...(row.button_text ? { reply_markup: JSON.stringify({ inline_keyboard: [[{ text: row.button_text, url: row.button_url }]] }) } : {}),
    };
    const sent = upload
      ? await callTelegram<{ message_id: number }>(token, 'sendPhoto', { ...params, ...(row.text ? { caption: row.text } : {}) }, { upload, timeoutMs: UPLOAD_TIMEOUT_MS })
      // Sin la tarjeta que Telegram arma con los links: sale lo mismo que se vio antes de publicar.
      : await callTelegram<{ message_id: number }>(token, 'sendMessage', { ...params, text: row.text, link_preview_options: { is_disabled: true } });
    return { status: 'publicada', error: null, published_at: new Date().toISOString(), telegram_message_id: sent.message_id };
  } catch (err) {
    // Sin respuesta no se sabe si salió: queda a revisar y nadie la reintenta sola.
    const rejected = err instanceof TelegramApiError && !isUncertain(err) ? err : null;
    console.error(`[canal] ${rejected ? 'Rechazada' : 'Sin respuesta'} post=${row.id}: ${(err as Error).message}`);
    return {
      status: rejected ? 'fallida' : 'a_revisar', error: rejected ? `No se publicó. ${channelReason(rejected)}` : UNCERTAIN,
      published_at: null, telegram_message_id: null,
    };
  }
}

// Si no se puede guardar, queda "enviando" y más tarde se muestra a revisar.
export async function saveResult(row: PostRow, result: PostResult): Promise<void> {
  const save = () => supabaseAdmin.from('telegram_channel_posts')
    .update({ ...result, updated_at: new Date().toISOString() }).eq('id', row.id).eq('tenant_id', row.tenant_id);
  let { error } = await save();
  if (error) ({ error } = await save());
  if (error) console.error(`[canal] No se pudo guardar el resultado post=${row.id}:`, error.message);
}

// ── Programadas ──────────────────────────────────────────────────────────────

// Aviso al celular de quien la programó y, si otra persona la cambió después, también a esa.
// Solo a usuarios activos del mismo cliente que sigan siendo admin o agente. Nunca tira.
async function notifyAuthors(row: PostRow, title: string, body: string): Promise<void> {
  try {
    const ids = [...new Set([row.created_by, row.updated_by].filter((id): id is string => !!id))];
    if (!ids.length) return;
    const { data, error } = await supabaseAdmin.from('agents').select('id')
      .in('id', ids).eq('tenant_id', row.tenant_id).eq('active', true).in('role', ['admin', 'agent']);
    if (error) throw new Error(error.message);
    for (const a of data ?? []) await notifyAgent(a.id, { title, body, url: '/canal', tag: `canal-${row.id}` });
  } catch (err) {
    console.warn(`[canal] No se pudo avisar post=${row.id}:`, (err as Error).message);
  }
}

const REVIEW = 'IRIS · Revisá una publicación del canal';
const excerpt = (row: PostRow) => (row.text ? `"${row.text.slice(0, 60)}${row.text.length > 60 ? '…' : ''}"` : 'La foto');

async function finish(row: PostRow, result: PostResult, channelTitle: string | null): Promise<PostStatus> {
  await saveResult(row, result);
  await logActivity({
    tenantId: row.tenant_id, actor: { name: 'IRIS (programada)' }, action: ACTIVITY.CHANNEL_POST,
    objectType: 'telegram_channel_post', objectId: row.id, details: { estado: result.status, canal: channelTitle },
  });
  if (result.status !== 'publicada') {
    await notifyAuthors(row, REVIEW, `${excerpt(row)}, programada para el ${arLabel(row.scheduled_at!)}. ${result.error}`);
  }
  return result.status;
}

// Frenada antes de intentar: se puede volver a programar sin riesgo de repetirla.
const held = (error: string, status: PostStatus = 'a_revisar'): PostResult =>
  ({ status, error: `No salió: ${error}`, published_at: null, telegram_message_id: null, started_at: null });

// Todo lo que hay que comprobar justo antes de mandarla.
async function prepare(row: PostRow): Promise<{ title: string | null } & ({ stop: PostResult } | { channel: Channel; token: string; upload?: TelegramUpload })> {
  const [config, channels, { data: author, error }] = await Promise.all([
    channelConfig(row.tenant_id), tenantChannels(row.tenant_id),
    supabaseAdmin.from('agents').select('role, active').eq('id', row.updated_by ?? row.created_by).eq('tenant_id', row.tenant_id).maybeSingle(),
  ]);
  if (error) throw new Error(error.message);
  const channel = channels.find((c) => !c.removed_at);
  const title = channels.find((c) => c.id === row.channel_id)?.title ?? null;
  const stop = (reason: string, status?: PostStatus) => ({ title, stop: held(reason, status) });

  if (!config) return stop('este cliente ya no tiene habilitado el canal.');
  if (!channel) return stop(`"${title}" ya no está conectado.`);
  if (channel.id !== row.channel_id) {
    return stop(`era para "${title}" y ahora está conectado "${channel.title}". Si la querés en el nuevo, volvé a programarla.`);
  }
  if (!author?.active || (author.role !== 'admin' && author.role !== 'agent')) {
    return stop('quien la programó ya no tiene acceso. Revisala y volvé a programarla.');
  }
  let token: string;
  try { token = channelToken(config); } catch (err) { return stop((err as Error).message); }
  if (!row.photo_path) return { title, channel, token };
  const photo = await loadPhoto(row.photo_path);
  return 'problem' in photo ? stop(photo.problem, 'fallida') : { title, channel, token, upload: photo.upload };
}

async function publishClaimed(row: PostRow): Promise<PostStatus> {
  let ready: Awaited<ReturnType<typeof prepare>>;
  try {
    ready = await prepare(row);
  } catch (err) {
    // Falló la base ANTES de mandar nada: vuelve a quedar programada y la toma la próxima corrida.
    console.error(`[canal] No se pudo preparar post=${row.id}:`, (err as Error).message);
    await supabaseAdmin.from('telegram_channel_posts')
      .update({ status: 'programada', started_at: null }).eq('id', row.id).eq('status', 'enviando');
    return 'programada';
  }
  return finish(row, 'stop' in ready ? ready.stop : await sendPost(ready.token, ready.channel, row, ready.upload), ready.title);
}

// Publica lo que ya tiene que salir. Puede correr dos veces a la vez: cada publicación se
// reserva con un UPDATE condicional y solo una de las corridas la consigue.
export async function runDuePosts(budgetMs: number): Promise<Record<string, number>> {
  const started = Date.now();
  const result: Record<string, number> = {};
  const count = (status: string) => { result[status] = (result[status] ?? 0) + 1; };
  const posts = () => supabaseAdmin.from('telegram_channel_posts');

  // Las que quedaron a mitad de camino (se cortó la tarea): no se sabe si salieron.
  const { data: stuck, error: stuckErr } = await posts()
    .update({ status: 'a_revisar', error: UNCERTAIN, updated_at: new Date().toISOString() })
    .eq('status', 'enviando').not('scheduled_at', 'is', null).lt('started_at', new Date(started - STUCK_MS).toISOString())
    .select(POST_COLS);
  if (stuckErr) throw new Error(stuckErr.message);
  for (const row of (stuck ?? []) as PostRow[]) {
    count('a_revisar');
    await notifyAuthors(row, REVIEW, `${excerpt(row)}: ${UNCERTAIN}`);
  }

  const { data: due, error } = await posts().select('id')
    .eq('status', 'programada').lte('scheduled_at', new Date(started).toISOString()).order('scheduled_at').limit(100);
  if (error) throw new Error(error.message);

  for (const { id } of (due ?? []) as { id: string }[]) {
    if (Date.now() - started > budgetMs) break;
    const now = new Date();
    const limit = new Date(now.getTime() - MAX_LATE_MS).toISOString();

    // Las condiciones sobre la hora cubren que alguien la haya cambiado recién.
    const { data: late, error: lateErr } = await posts()
      .update({ status: 'a_revisar' }).eq('id', id).eq('status', 'programada').lt('scheduled_at', limit).select(POST_COLS).maybeSingle();
    if (lateErr) { console.error(`[canal] post=${id}:`, lateErr.message); continue; }
    if (late) {
      count(await finish(late as PostRow, held('se atrasó más de 30 minutos. Si todavía sirve, volvé a programarla.'), null));
      continue;
    }

    const { data: mine, error: claimErr } = await posts()
      .update({ status: 'enviando', started_at: now.toISOString() })
      .eq('id', id).eq('status', 'programada').gte('scheduled_at', limit).lte('scheduled_at', now.toISOString())
      .select(POST_COLS).maybeSingle();
    if (claimErr) { console.error(`[canal] post=${id}:`, claimErr.message); continue; }
    if (mine) count(await publishClaimed(mine as PostRow));
  }
  return result;
}

// Cuántas hay programadas en el cliente, para avisar antes de cambiar o quitar el canal.
export async function countScheduled(tenantId: string): Promise<number> {
  const { count, error } = await supabaseAdmin.from('telegram_channel_posts')
    .select('id', { count: 'exact', head: true }).eq('tenant_id', tenantId).eq('status', 'programada');
  if (error) throw new Error(error.message);
  return count ?? 0;
}

// Ya cambió (o se quitó) el canal: avisa a cada persona que tenía algo programado para otro.
export async function warnChannelChanged(tenantId: string, channel: { id: string; title: string } | null): Promise<void> {
  let q = supabaseAdmin.from('telegram_channel_posts').select(POST_COLS).eq('tenant_id', tenantId).eq('status', 'programada');
  if (channel) q = q.neq('channel_id', channel.id);
  const { data, error } = await q;
  if (error) { console.warn('[canal] No se pudo avisar el cambio de canal:', error.message); return; }
  const byAuthor = new Map(((data ?? []) as PostRow[]).map((r) => [r.created_by, r]));
  for (const row of byAuthor.values()) {
    await notifyAuthors({ ...row, updated_by: null }, 'IRIS · Cambió el canal de promos', channel
      ? `Ahora es "${channel.title}". Lo que tenías programado no sale ahí hasta que lo confirmes en Canal.`
      : 'No hay un canal conectado: lo que tenías programado no va a salir.');
  }
}
