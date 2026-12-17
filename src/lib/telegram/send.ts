import { supabaseAdmin } from '@/lib/db';
import { accountOfTenant, readTelegramSecret } from './accounts';
import { callTelegram, TelegramApiError } from './client';
import { telegramMessageKey } from './handler';

const MAX_TEXT = 4096;
const DAY_MS = 24 * 60 * 60 * 1000;

// Para las rutas que todavía no soportan Telegram (imágenes, audios, plantillas).
export const TELEGRAM_ONLY_TEXT = 'Por Telegram, desde IRIS por ahora solo se puede mandar texto. Usá el celular para esto.';

const DISCONNECTED = 'La cuenta de Telegram está desconectada del bot. Volvé a conectarla en Telegram → Ajustes → Telegram Business → Chatbots.';

// Manda por Telegram un mensaje del operador YA guardado en `messages` y lo deja como
// enviado o fallido. Si falla, tira un Error con el motivo listo para mostrar.
export async function sendTelegramReply(opts: {
  tenantId: string; contactId: string; messageId: string; text: string;
}): Promise<void> {
  let key: string;
  try {
    key = await deliver(opts);
  } catch (err) {
    const { error } = await supabaseAdmin.from('messages')
      .update({ status: 'failed', error_message: (err as Error).message })
      .eq('id', opts.messageId).eq('tenant_id', opts.tenantId);
    if (error) console.error('[telegram] No se pudo marcar como fallido:', error.message);
    throw err;
  }
  await markSent(opts, key);
}

async function deliver({ tenantId, contactId, text }: { tenantId: string; contactId: string; text: string }): Promise<string> {
  if (text.length > MAX_TEXT) throw new Error(`Telegram acepta hasta ${MAX_TEXT} caracteres por mensaje. Dividilo en dos.`);

  const { data: contact, error } = await supabaseAdmin
    .from('contacts').select('telegram_chat_id').eq('id', contactId).eq('tenant_id', tenantId).maybeSingle();
  if (error || !contact?.telegram_chat_id) throw new Error('No se pudo leer el chat de Telegram de este contacto. Reintentá.');

  const account = await accountOfTenant(tenantId);
  if (!account) throw new Error('Este cliente no tiene un bot de Telegram cargado.');
  if (!account.business_connection_id || !account.business_user_id || !account.business_enabled) throw new Error(DISCONNECTED);

  const token = readTelegramSecret(account, 'bot_token_enc');
  try {
    const sent = await callTelegram<{ message_id: number }>(token, 'sendMessage', {
      business_connection_id: account.business_connection_id,
      chat_id: contact.telegram_chat_id,
      text,
    });
    return telegramMessageKey(account.business_user_id, contact.telegram_chat_id, sent.message_id);
  } catch (err) {
    if (!(err instanceof TelegramApiError)) throw err;
    console.error(`[telegram] Envío rechazado account=${account.id} code=${err.code}: ${err.message}`);
    throw new Error(await reasonFor(err, tenantId, contactId, account.business_can_reply));
  }
}

async function reasonFor(err: TelegramApiError, tenantId: string, contactId: string, canReply: boolean): Promise<string> {
  // Sin respuesta no se sabe si llegó. No se reintenta solo: podría duplicarse.
  if (err.code === null || err.code >= 500) return 'Telegram no respondió y no se sabe si el mensaje llegó. Fijate en el celular antes de reenviarlo.';
  if (err.code === 429) return `Telegram pidió esperar ${err.retryAfter ?? 'unos'} segundos antes de mandar otro mensaje.`;
  if (err.code === 401) return 'El token del bot de Telegram ya no sirve. Cargá el nuevo en Admin → Clientes.';
  if (/connection/i.test(err.message)) return DISCONNECTED;
  if (!canReply) return 'El bot no tiene permiso para responder. Activalo en Telegram → Ajustes → Telegram Business → Chatbots.';

  // La ventana la decide Telegram; acá solo se explica el rechazo.
  const { data } = await supabaseAdmin
    .from('messages').select('created_at')
    .eq('contact_id', contactId).eq('tenant_id', tenantId).eq('role', 'user')
    .order('created_at', { ascending: false }).limit(1).maybeSingle();
  if (!data || Date.now() - new Date(data.created_at).getTime() > DAY_MS) {
    return 'Pasaron más de 24 horas desde el último mensaje del cliente y Telegram no deja responder desde IRIS. Escribile desde el celular.';
  }
  return `Telegram rechazó el mensaje: ${err.message.replace(/^Telegram \w+: /, '')}`;
}

// El mensaje ya salió: nada de acá puede hacerlo figurar como fallido.
async function markSent(opts: { tenantId: string; messageId: string }, key: string): Promise<void> {
  const update = () => supabaseAdmin.from('messages')
    .update({ status: 'sent', telegram_message_key: key })
    .eq('id', opts.messageId).eq('tenant_id', opts.tenantId);
  let { error } = await update();
  // El eco llegó antes que esta línea y ocupó la clave: se borra el eco, queda el del operador.
  if (error?.code === '23505') {
    await supabaseAdmin.from('messages').delete()
      .eq('tenant_id', opts.tenantId).eq('telegram_message_key', key).neq('id', opts.messageId);
    ({ error } = await update());
  }
  if (error) console.error('[telegram] Enviado, pero no se pudo guardar el estado:', error.message);
}
