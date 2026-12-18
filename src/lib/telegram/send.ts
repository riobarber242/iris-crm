import { supabaseAdmin } from '@/lib/db';
import { insertMessage } from '@/lib/messages';
import { broadcastNewMessage } from '@/lib/realtime-broadcast';
import type { SessionPayload } from '@/lib/session';
import { accountById, readTelegramSecret } from './accounts';
import { callTelegram, TelegramApiError, type TelegramUpload } from './client';
import { telegramMessageKey } from './handler';

const MAX_TEXT = 4096;
const MAX_CAPTION = 1024;
const DAY_MS = 24 * 60 * 60 * 1000;
const UPLOAD_TIMEOUT_MS = 20_000; // el navegador corta a los 30 s

export const TELEGRAM_NO_TEMPLATES = 'Las plantillas son solo de WhatsApp.';

const DISCONNECTED = 'La cuenta de Telegram está desconectada del bot. Volvé a conectarla en Telegram → Ajustes → Telegram Business → Chatbots.';

type Payload =
  | { text: string }
  | { photo: Buffer; mime: string; caption: string }
  | { voice: Buffer }
  | { document: Buffer; filename: string; mime: string; caption: string };

// accountId: la cuenta del cliente por la que sale (ver resolveReplyAccount).
type Target = { tenantId: string; contactId: string; messageId: string; accountId: string };

// Manda por Telegram un mensaje del operador YA guardado en `messages` y lo deja como
// enviado o fallido. Si falla, tira un Error con el motivo listo para mostrar.
export async function sendTelegramReply({ payload, ...target }: Target & { payload: Payload }): Promise<void> {
  let key: string;
  try {
    key = await deliver(target, payload);
  } catch (err) {
    const { error } = await supabaseAdmin.from('messages')
      .update({ status: 'failed', error_message: (err as Error).message })
      .eq('id', target.messageId).eq('tenant_id', target.tenantId);
    if (error) console.error('[telegram] No se pudo marcar como fallido:', error.message);
    throw err;
  }
  await markSent(target, key);
}

// Foto, audio o documento ya subido a Storage: lo guarda en el chat y lo manda. Se guarda ANTES de
// enviar: si la base no responde, no sale nada. `unsaved` = no se guardó ni se envió;
// `failure` = quedó en el chat como no entregado.
//
// La señal a los navegadores sale al terminar: si saliera al guardar, quien la manda
// vería dos burbujas (la propia y la guardada) mientras Telegram recibe el archivo.
export async function sendTelegramMedia(opts: {
  session: SessionPayload; contactId: string; accountId: string; type: 'image' | 'audio' | 'document'; content: Record<string, any>; payload: Payload;
}): Promise<{ saved?: any; unsaved?: string; failure?: string }> {
  const { session, contactId, accountId, type, content, payload } = opts;
  const { data: row, error } = await insertMessage({
    tenant_id: session.tenant_id, contact_id: contactId, role: 'human', type, content: JSON.stringify(content),
    channel: 'telegram', telegram_account_id: accountId,
    agent_id: session.sub, agent_name: session.name, agent_role: session.role,
  }, { broadcast: false });
  if (error || !row) return { unsaved: error?.message ?? 'sin datos' };

  try {
    await sendTelegramReply({ tenantId: session.tenant_id, contactId, accountId, messageId: row.id, payload });
    return { saved: { ...row, status: 'sent' } };
  } catch (err) {
    const failure = (err as Error).message;
    return { saved: { ...row, status: 'failed', error_message: failure }, failure };
  } finally {
    await broadcastNewMessage(session.tenant_id, contactId).catch(() => {});
  }
}

function toRequest(payload: Payload): { method: string; params: Record<string, unknown>; upload?: TelegramUpload } {
  if ('text' in payload) {
    if (payload.text.length > MAX_TEXT) throw new Error(`Telegram acepta hasta ${MAX_TEXT} caracteres por mensaje. Dividilo en dos.`);
    return { method: 'sendMessage', params: { text: payload.text } };
  }
  // Los archivos van adjuntos y no por URL: por URL Telegram acepta menos (1 MB en
  // notas de voz, 5 MB en fotos).
  if ('voice' in payload) {
    return { method: 'sendVoice', params: {}, upload: { field: 'voice', data: payload.voice, name: 'audio.ogg', mime: 'audio/ogg' } };
  }
  if (payload.caption.length > MAX_CAPTION) throw new Error(`Telegram acepta hasta ${MAX_CAPTION} caracteres junto a una foto o un archivo. Mandá el texto aparte.`);
  if ('document' in payload) {
    return {
      method: 'sendDocument', params: payload.caption ? { caption: payload.caption } : {},
      upload: { field: 'document', data: payload.document, name: payload.filename, mime: payload.mime },
    };
  }
  return {
    method: 'sendPhoto', params: payload.caption ? { caption: payload.caption } : {},
    upload: { field: 'photo', data: payload.photo, name: 'foto', mime: payload.mime },
  };
}

async function deliver({ tenantId, contactId, accountId }: Target, payload: Payload): Promise<string> {
  const { method, params, upload } = toRequest(payload);

  const { data: contact, error } = await supabaseAdmin
    .from('contacts').select('telegram_chat_id').eq('id', contactId).eq('tenant_id', tenantId).maybeSingle();
  if (error || !contact?.telegram_chat_id) throw new Error('No se pudo leer el chat de Telegram de este contacto. Reintentá.');

  const account = await accountById(accountId, tenantId);
  if (!account) throw new Error('Esa cuenta de Telegram ya no está cargada en IRIS. Elegí otra para responder.');
  if (!(await lastUserMessageAt(tenantId, contactId, accountId))) {
    throw new Error(`Esta persona todavía no le escribió a ${account.label ?? 'esa cuenta'} y Telegram no deja iniciar la conversación desde IRIS.`);
  }
  if (!account.business_connection_id || !account.business_user_id || !account.business_enabled) throw new Error(DISCONNECTED);

  const token = readTelegramSecret(account, 'bot_token_enc');
  try {
    const sent = await callTelegram<{ message_id: number }>(token, method, {
      business_connection_id: account.business_connection_id,
      chat_id: contact.telegram_chat_id,
      ...params,
    }, upload && { upload, timeoutMs: UPLOAD_TIMEOUT_MS });
    return telegramMessageKey(account.business_user_id, contact.telegram_chat_id, sent.message_id);
  } catch (err) {
    if (!(err instanceof TelegramApiError)) throw err;
    console.error(`[telegram] Envío rechazado account=${account.id} code=${err.code}: ${err.message}`);
    throw new Error(await reasonFor(err, { tenantId, contactId, accountId }, account.business_can_reply));
  }
}

// Último mensaje del cliente A ESA cuenta: la ventana de 24 h de Telegram es por cuenta.
async function lastUserMessageAt(tenantId: string, contactId: string, accountId: string): Promise<string | null> {
  const { data, error } = await supabaseAdmin
    .from('messages').select('created_at')
    .eq('contact_id', contactId).eq('tenant_id', tenantId).eq('telegram_account_id', accountId).eq('role', 'user')
    .order('created_at', { ascending: false }).limit(1).maybeSingle();
  if (error) throw new Error('No se pudo leer la conversación. Reintentá.');
  return data?.created_at ?? null;
}

async function reasonFor(err: TelegramApiError, target: Omit<Target, 'messageId'>, canReply: boolean): Promise<string> {
  // Sin respuesta no se sabe si llegó. No se reintenta solo: podría duplicarse.
  if (err.code === null || err.code >= 500) return 'Telegram no respondió y no se sabe si el mensaje llegó. Fijate en el celular antes de reenviarlo.';
  if (err.code === 429) return `Telegram pidió esperar ${err.retryAfter ?? 'unos'} segundos antes de mandar otro mensaje.`;
  if (err.code === 401) return 'El token del bot de Telegram ya no sirve. Cargá el nuevo en Admin → Clientes.';
  if (/connection/i.test(err.message)) return DISCONNECTED;
  if (/VOICE_MESSAGES_FORBIDDEN/i.test(err.message)) return 'Esta persona no acepta notas de voz en Telegram. Escribile un texto.';
  if (/PHOTO_INVALID_DIMENSIONS|IMAGE_PROCESS_FAILED/i.test(err.message)) return 'Telegram no acepta esta imagen (formato o medidas). Probá con una captura o un JPG más chico.';
  if (!canReply) return 'El bot no tiene permiso para responder. Activalo en Telegram → Ajustes → Telegram Business → Chatbots.';

  // La ventana la decide Telegram; acá solo se explica el rechazo.
  const last = await lastUserMessageAt(target.tenantId, target.contactId, target.accountId);
  if (!last || Date.now() - new Date(last).getTime() > DAY_MS) {
    return 'Pasaron más de 24 horas desde el último mensaje del cliente a esta cuenta y Telegram no deja responder desde IRIS. Escribile desde el celular.';
  }
  return `Telegram rechazó el mensaje: ${err.message.replace(/^Telegram \w+: /, '')}`;
}

// El mensaje ya salió: nada de acá puede hacerlo figurar como fallido.
async function markSent({ tenantId, messageId }: Target, key: string): Promise<void> {
  const update = () => supabaseAdmin.from('messages')
    .update({ status: 'sent', telegram_message_key: key })
    .eq('id', messageId).eq('tenant_id', tenantId);
  let { error } = await update();
  // El eco llegó antes que esta línea y ocupó la clave: se borra el eco, queda el del operador.
  if (error?.code === '23505') {
    await supabaseAdmin.from('messages').delete()
      .eq('tenant_id', tenantId).eq('telegram_message_key', key).neq('id', messageId);
    ({ error } = await update());
  }
  if (error) console.error('[telegram] Enviado, pero no se pudo guardar el estado:', error.message);
}
