import { supabaseAdmin } from '@/lib/db';
import { broadcastNewMessage } from '@/lib/realtime-broadcast';
import { logAudioFailure } from '@/lib/audio/failures';
import { makeThumb, thumbPathFor } from '@/lib/thumb-generate';
import { downloadTelegramFile, TelegramApiError } from './client';

// Fotos, audios, videos y documentos que entran por Telegram. El mensaje se guarda
// enseguida como "procesando…" y el archivo se baja después (fetchTelegramMedia): así
// el webhook responde rápido y el índice único sigue frenando los repetidos.
//
// Ya descargado, el content queda igual que el de WhatsApp ({ _type, url, … }): el chat
// y "Enviar a verificar" no distinguen de dónde vino.

const BUCKET = 'comprobantes';
// Tope de descarga de la Bot API. No depende de IRIS ni de Telegram Premium.
const MAX_BYTES = 20 * 1024 * 1024;
const MAX_ATTEMPTS = 12; // 1 por el webhook + el cron cada 5 min ≈ 1 hora

type MediaType = 'image' | 'audio' | 'video' | 'document';

const LABEL: Record<MediaType, string> = {
  image: '📷 Imagen', audio: '🎤 Audio', video: '🎬 Video', document: '📄 Documento',
};

const EXT: Record<string, string> = {
  'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif',
  'audio/ogg': 'ogg', 'audio/mpeg': 'mp3', 'audio/mp4': 'm4a', 'audio/x-m4a': 'm4a', 'audio/wav': 'wav', 'audio/x-wav': 'wav',
  'video/mp4': 'mp4', 'video/quicktime': 'mov', 'video/webm': 'webm',
  'application/pdf': 'pdf',
};

export type InboundMedia = { type: MediaType; content: Record<string, any>; label: string };

// Arma el content inicial de un mensaje con archivo. null = no es un archivo soportado.
export function inboundMedia(message: any): InboundMedia | null {
  // `animation` trae además `document` por compatibilidad: va antes.
  const video = message.video ?? message.video_note ?? message.animation;
  const audio = message.voice ?? message.audio;
  const doc   = message.document;

  let type: MediaType, file: any, mime: string;
  if (Array.isArray(message.photo) && message.photo.length > 0) {
    type = 'image'; file = message.photo[message.photo.length - 1]; mime = 'image/jpeg'; // viene de menor a mayor
  } else if (video) {
    type = 'video'; file = video; mime = video.mime_type || 'video/mp4';
  } else if (audio) {
    type = 'audio'; file = audio; mime = audio.mime_type || (message.voice ? 'audio/ogg' : 'audio/mpeg');
  } else if (doc) {
    // Una foto mandada "como archivo" se trata como foto: así se puede verificar.
    mime = doc.mime_type || 'application/octet-stream';
    type = /^image\/(jpeg|png|webp)$/.test(mime) ? 'image' : 'document'; file = doc;
  } else {
    return null;
  }
  if (!file?.file_id) return null;

  const caption = String(message.caption ?? '').trim();
  const filename = type === 'document' ? (String(file.file_name ?? '').trim() || null) : null;
  const meta = { _type: type, caption, ...(type === 'document' ? { filename, mime } : {}) };
  const size = Number(file.file_size) || null;
  const label = `${type === 'document' && filename ? `📄 ${filename}` : LABEL[type]}${caption ? `: ${caption}` : ''}`;

  return {
    type, label,
    content: size && size > MAX_BYTES
      ? { ...meta, failed: true, error: tooBig(size), tg: { size, mime } }
      : { ...meta, pending: true, tg: { file_id: file.file_id, size, mime } },
  };
}

function tooBig(size: number | null): string {
  return `${size ? `Pesa ${Math.round(size / 1024 / 1024)} MB y` : 'Es muy pesado:'} Telegram solo deja traer archivos de hasta 20 MB. Abrilo en el celular.`;
}

type MediaRow = { id: string; tenant_id: string; contact_id: string; telegram_message_key: string; content: string };

export async function logInboundFailure(row: Pick<MediaRow, 'tenant_id' | 'contact_id'>, content: any, reason: string): Promise<void> {
  await logAudioFailure({
    tenant_id: row.tenant_id, contact_id: row.contact_id, channel: 'telegram', media_type: content._type,
    stage: 'descarga', error_message: reason, mime: content.tg?.mime ?? null, size_bytes: content.tg?.size ?? null,
  });
}

// Baja el archivo de un mensaje "procesando…" y lo deja visible. Nunca tira: si falla,
// queda pendiente para el cron y, agotados los intentos, como no disponible.
// `token` null = la cuenta que lo recibió ya no está cargada. Tiene que ser el de ESA
// cuenta: el archivo solo lo puede bajar el bot que lo recibió.
export async function fetchTelegramMedia(row: MediaRow, token: string | null): Promise<'recuperado' | 'pendiente' | 'perdido'> {
  const p = JSON.parse(row.content);
  const { tg, pending: _pending, attempts: previous, ...meta } = p;
  const attempts = Number(previous ?? 0) + 1;
  try {
    if (!token) throw new Error('La cuenta de Telegram que recibió el archivo ya no está cargada');
    const url = await download(row, tg, token);
    await save(row, { ...meta, url });
    return 'recuperado';
  } catch (err) {
    const reason = (err as Error).message;
    const isTooBig = err instanceof TelegramApiError && /too big/i.test(reason);
    const giveUp = isTooBig || attempts >= MAX_ATTEMPTS;
    console.error(`[telegram] No se pudo traer el archivo message=${row.id} intento=${attempts}: ${reason}`);
    if (attempts === 1 || giveUp) await logInboundFailure(row, p, reason);
    await save(row, giveUp
      ? { ...meta, failed: true, error: isTooBig ? tooBig(tg.size) : 'No se pudo traer de Telegram. Abrilo en el celular.', tg }
      : { ...p, attempts },
    ).catch((e) => console.error('[telegram] No se pudo guardar el estado del archivo:', e.message));
    return giveUp ? 'perdido' : 'pendiente';
  }
}

async function download(row: MediaRow, tg: { file_id: string; mime: string }, token: string): Promise<string> {
  const buffer = await downloadTelegramFile(token, tg.file_id);
  // Ruta fija por mensaje: un reintento pisa el mismo archivo en vez de dejar otro.
  const path = `${row.contact_id}/tg-${row.telegram_message_key.replace(/:/g, '-')}.${EXT[tg.mime] ?? 'bin'}`;
  const storage = supabaseAdmin.storage.from(BUCKET);
  const { error } = await storage.upload(path, buffer, { contentType: EXT[tg.mime] ? tg.mime : 'application/octet-stream', upsert: true });
  if (error) throw new Error(`No se pudo subir al almacenamiento: ${error.message}`);

  if (tg.mime.startsWith('image/')) {
    // Best-effort: sin miniatura, el chat muestra el original.
    const thumb = await makeThumb(buffer);
    if (thumb) await storage.upload(thumbPathFor(path), thumb, { contentType: 'image/webp', upsert: true }).catch(() => {});
  }
  return storage.getPublicUrl(path).data.publicUrl;
}

// Solo si sigue pendiente: no pisa lo que ya resolvió otra corrida.
async function save(row: MediaRow, content: Record<string, any>): Promise<void> {
  const { error } = await supabaseAdmin.from('messages')
    .update({ content: JSON.stringify(content) })
    .eq('id', row.id).eq('tenant_id', row.tenant_id).like('content', '%"pending":true%');
  if (error) throw new Error(`No se pudo actualizar el mensaje: ${error.message}`);
  if (!content.pending) await broadcastNewMessage(row.tenant_id, row.contact_id).catch(() => {});
}
