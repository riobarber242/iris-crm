import { supabaseAdmin } from '@/lib/db';
import { insertMessage } from '@/lib/messages';
import { getOfflineMode, getOfflineMsg, getTenantSetting } from '@/lib/bot-config';
import { sendTelegramReply } from './send';

// Lo que IRIS contesta solo por Telegram: la confirmación a quien se une con el código del
// link "Invitar a Telegram", y el aviso de modo offline.

export const OFFLINE_FLAG_KEY = 'telegram_offline';     // 'true' = el aviso sale también por Telegram
export const OFFLINE_MSG_KEY  = 'telegram_offline_msg'; // vacío = el mismo de WhatsApp
export const OFFLINE_MSG_MAX  = 300;
const OFFLINE_EVERY_MS = 30 * 60_000; // por persona, aunque escriba a varias cuentas

const JOINED_TEXT = '¡Listo! 🙌 Ya podés escribirnos y mandar tus comprobantes por acá.';

type Chat = { tenantId: string; contactId: string; accountId: string };

// Quedó unido: se le confirma y, con el modo offline prendido, se le manda además el aviso
// (tenga o no prendido el de Telegram), salvo que lo haya recibido recién. lastNotice: el
// último que recibió antes de unirse, que estaba anotado en su contacto de Telegram. La base canjea cada código una sola vez, así que esto corre una vez por unión.
// Sale como 'assistant' para que la conversación siga pendiente para el equipo. Nunca tira:
// si un mensaje no sale, queda en el chat como no entregado con el motivo, y no se sigue.
export async function replyJoined(chat: Chat, lastNotice: string | null): Promise<void> {
  try {
    await send(chat, JOINED_TEXT);
    if (lastNotice && Date.now() - new Date(lastNotice).getTime() < OFFLINE_EVERY_MS) await keepNotice(chat, lastNotice);
    else await sendOffline(chat);
  } catch (err) {
    console.error('[telegram] bienvenida:', (err as Error).message);
  }
}

// Modo offline: como máximo un aviso cada 30 minutos por persona. Se prende aparte, por cliente.
export async function replyOffline(chat: Chat): Promise<void> {
  try {
    if ((await getTenantSetting(chat.tenantId, OFFLINE_FLAG_KEY)) === 'true') await sendOffline(chat);
  } catch (err) {
    console.error('[telegram] aviso offline:', (err as Error).message);
  }
}

async function sendOffline(chat: Chat): Promise<void> {
  if (!(await getOfflineMode(chat.tenantId))) return;
  // Se anota antes de mandar y en un solo paso: con varias fotos juntas, pasa una sola. Si
  // después no sale, tampoco se insiste hasta que pasen los 30 minutos.
  const { data, error } = await supabaseAdmin
    .from('contacts').update({ telegram_offline_at: new Date().toISOString() })
    .eq('id', chat.contactId).eq('tenant_id', chat.tenantId)
    .or(`telegram_offline_at.is.null,telegram_offline_at.lt.${new Date(Date.now() - OFFLINE_EVERY_MS).toISOString()}`)
    .select('id');
  if (error) throw new Error(error.message);
  if (data.length) await send(chat, await offlineText(chat.tenantId));
}

// Cuándo recibió el último aviso. Si no se puede leer, null: no frena la unión.
export async function lastOfflineNotice(tenantId: string, contactId: string): Promise<string | null> {
  const { data, error } = await supabaseAdmin
    .from('contacts').select('telegram_offline_at').eq('id', contactId).eq('tenant_id', tenantId).maybeSingle();
  if (error) console.warn('[telegram] No se pudo leer el último aviso offline:', error.message);
  return data?.telegram_offline_at ?? null;
}

async function keepNotice({ tenantId, contactId }: Chat, at: string): Promise<void> {
  const { error } = await supabaseAdmin
    .from('contacts').update({ telegram_offline_at: at }).eq('id', contactId).eq('tenant_id', tenantId);
  if (error) throw new Error(error.message);
}

async function offlineText(tenantId: string): Promise<string> {
  return (await getTenantSetting(tenantId, OFFLINE_MSG_KEY))?.trim() || getOfflineMsg(tenantId);
}

async function send({ tenantId, contactId, accountId }: Chat, text: string): Promise<void> {
  const { data, error } = await insertMessage({
    tenant_id: tenantId, contact_id: contactId, role: 'assistant', content: text, channel: 'telegram', telegram_account_id: accountId,
    agent_name: 'Iris', // el chat lo distingue así de los automáticos que manda Telegram solo
  });
  if (error) throw new Error(`No se pudo guardar la respuesta: ${error.message}`);
  await sendTelegramReply({ tenantId, contactId, accountId, messageId: data.id, payload: { text } });
}

// Nota para el equipo (el cliente no la ve). La clave sale del mensaje con el código: si
// Telegram lo reintenta, el índice único evita repetirla.
export async function noteCodeRefused({ tenantId, contactId, accountId, key }: Chat & { key: string }, text: string): Promise<void> {
  const { error } = await insertMessage({
    tenant_id: tenantId, contact_id: contactId, role: 'system', content: JSON.stringify({ _type: 'system_note', text }),
    channel: 'telegram', telegram_account_id: accountId, telegram_message_key: `${key}:nota`,
  });
  if (error && error.code !== '23505') throw new Error(`No se pudo guardar la nota: ${error.message}`);
}
