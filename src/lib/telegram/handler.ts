import { after } from 'next/server';
import { supabaseAdmin } from '@/lib/db';
import { insertMessage } from '@/lib/messages';
import { notifyContactAgents } from '@/lib/push';
import { isOptOutRequest, markClientOptOut } from '@/lib/campaigns/optouts';
import { applyBusinessConnection, readTelegramSecret, type TelegramAccount } from './accounts';
import { codeInText, redeemLinkCode } from './link-code';
import { lastOfflineNotice, noteCodeRefused, replyJoined, replyOffline } from './auto-reply';
import { fetchTelegramMedia, inboundMedia, logInboundFailure } from './media';
import { callTelegram, telegramDisplayName, TelegramApiError, type BusinessConnection } from './client';

// Procesa UN aviso de Telegram ya autenticado. El cliente sale SIEMPRE de `account`
// (la URL + el secreto del webhook), nunca del contenido del mensaje.
//
// Contrato con la ruta: si tira, se responde 500 y Telegram reintenta. Por eso todo
// error de base se propaga, y los repetidos los frena el índice único de messages.
//
// Acá no hay bot: IRIS guarda y avisa, y responden los operadores. Lo único automático es
// la bienvenida a quien se une con su código y el aviso de offline (auto-reply.ts).

// Cuentas propias de Telegram: avisos de servicio, @replies, códigos de verificación y
// @BotFather (es un bot, pero su usuario no termina en "bot"; ahí viajan los tokens).
const TELEGRAM_SYSTEM_IDS = new Set([777000, 1271266957, 489000, 93372553]);

// Fotos, audios, videos y documentos se traen (ver media.ts). Esto otro entra como un
// aviso, para que el operador sepa que el cliente mandó algo y lo mire en el celular. Lo
// que no está acá (fijados, cambios de grupo, etc.) es un aviso del sistema y se ignora.
const NOTICES: [string, string][] = [
  ['sticker', '🌟 Sticker'], ['location', '📍 Ubicación'], ['contact', '👤 Contacto'], ['poll', '📊 Encuesta'],
];

function telegramText(message: any): string | null {
  const text = String(message?.text ?? '').trim();
  if (text) return text;
  const notice = NOTICES.find(([key]) => message?.[key]);
  return notice ? `${notice[1]} (abrilo en Telegram)` : null;
}

export function telegramMessageKey(ownerId: number, chatId: number, messageId: number): string {
  return `${ownerId}:${chatId}:${messageId}`;
}

export async function handleTelegramUpdate(account: TelegramAccount, update: any): Promise<string> {
  if (update?.business_connection) {
    const applied = await applyBusinessConnection(account, update.business_connection);
    return applied ? 'conexión actualizada' : 'conexión ignorada';
  }
  if (update?.business_message) return processMessage(account, update.business_message);
  return 'aviso ignorado';
}

// La conexión de la que dice venir el mensaje tiene que ser la de la cuenta fijada. Si
// no coincide (se reconectó, o el bot se cargó con la conexión ya hecha) se le
// pregunta a Telegram de quién es.
async function resolveConnection(account: TelegramAccount, connectionId: unknown): Promise<TelegramAccount | null> {
  if (typeof connectionId !== 'string' || !connectionId) return null;
  if (account.business_enabled && account.business_connection_id === connectionId) return account;

  let conn: BusinessConnection;
  try {
    conn = await callTelegram<BusinessConnection>(
      readTelegramSecret(account, 'bot_token_enc'), 'getBusinessConnection', { business_connection_id: connectionId },
    );
  } catch (err) {
    // Telegram dice que no existe → se ignora. Cualquier otra falla → que reintente.
    if (err instanceof TelegramApiError && err.code === 400) return null;
    throw err;
  }
  if (!conn?.is_enabled) return null;
  return applyBusinessConnection(account, conn);
}

async function processMessage(received: TelegramAccount, message: any): Promise<string> {
  const chat = message?.chat;
  const from = message?.from;
  const chatId = Number(chat?.id);
  const messageId = Number(message?.message_id);
  if (chat?.type !== 'private' || !from || !Number.isSafeInteger(chatId) || !(messageId > 0)) return 'no es un chat privado';
  if (TELEGRAM_SYSTEM_IDS.has(chatId) || TELEGRAM_SYSTEM_IDS.has(Number(from.id))) return 'aviso de Telegram';

  const media = inboundMedia(message);
  const content = media ? JSON.stringify(media.content) : telegramText(message);
  if (!content) return 'aviso del sistema';

  const account = await resolveConnection(received, message.business_connection_id);
  if (!account?.business_user_id) return 'conexión ajena';

  const owner = account.business_user_id;
  const outgoing = Number(from.id) === owner;
  if (chatId === owner) return 'mensajes guardados';
  if (!outgoing && Number(from.id) !== chatId) return 'remitente inesperado';
  // Chats con otros bots: todo usuario terminado en "bot" es un bot.
  if (from.is_bot || /bot$/i.test(String(chat.username ?? ''))) return 'chat con un bot';
  // Eco de lo que IRIS mandó por este mismo bot: ya está en el chat.
  if (message.sender_business_bot && Number(message.sender_business_bot.id) === Number(account.bot_id)) return 'eco de IRIS';

  if (await isOwnAccount(account.tenant_id, chatId)) return 'chat entre cuentas del cliente';

  let contact = await findOrCreateContact(account.tenant_id, chatId, chat);

  // Saludo/ausencia automáticos de Telegram: van como 'assistant' para que la
  // conversación siga pendiente. Como 'human' figuraría atendida sin estarlo.
  const automatic = outgoing && message.is_from_offline === true;
  const key = telegramMessageKey(owner, chatId, messageId);
  const { data: saved, error } = await insertMessage({
    tenant_id:            account.tenant_id,
    contact_id:           contact.id,
    role:                 !outgoing ? 'user' : automatic ? 'assistant' : 'human',
    content,
    type:                 media?.type ?? 'text',
    channel:              'telegram',
    telegram_account_id:  account.id,
    telegram_message_key: key,
    ...(outgoing ? { status: 'sent' } : {}),
    ...(outgoing && !automatic ? { agent_name: 'Desde el celular' } : {}),
  });
  const repeated = error?.code === '23505';
  if (error && !repeated) throw new Error(`No se pudo guardar el mensaje: ${error.message}`);

  // Llegó por el link "Invitar a Telegram": se une con su WhatsApp y sigue como ese
  // contacto. También si es un reintento: la vez anterior pudo fallar justo acá.
  let joined = false; // mandó un código y está unido: el aviso de offline ya le llegó con el "¡Listo!"
  if (!outgoing && contact.phone === null) {
    const lastNotice = codeInText(message.text) ? await lastOfflineNotice(account.tenant_id, contact.id) : null;
    const code = await redeemLinkCode(account.tenant_id, contact.id, message.text);
    if (code?.status === 'joined') {
      after(replyJoined({ tenantId: account.tenant_id, contactId: code.contactId, accountId: account.id }, lastNotice));
    }
    if (code?.status === 'refused') {
      // Mandó el código dos veces casi juntas y el otro mensaje ya lo unió: no hay nada que avisar.
      const current = await contactByChat(account.tenant_id, chatId);
      if (current?.phone) { contact = current; joined = true; }
      else await noteCodeRefused({ tenantId: account.tenant_id, contactId: contact.id, accountId: account.id, key }, `No se pudo unir con su WhatsApp. ${code.reason}`);
    } else if (code) {
      joined = true;
      contact = await contactById(account.tenant_id, code.contactId) ?? contact;
    }
  } else if (!outgoing && !repeated && codeInText(message.text)) {
    joined = true;
    await noteCodeRefused({ tenantId: account.tenant_id, contactId: contact.id, accountId: account.id, key },
      'Mandó un código de invitación, pero ya estaba unido. No se cambió nada.');
  }
  if (repeated) return 'repetido';

  // El archivo se baja con el mensaje ya guardado y Telegram ya respondido. Si la función
  // muere en el medio, lo retoma el cron retry-media-telegram.
  if (media?.content.pending) {
    const token = readTelegramSecret(account, 'bot_token_enc');
    after(fetchTelegramMedia({ id: saved.id, tenant_id: account.tenant_id, contact_id: contact.id, telegram_message_key: key, content }, token));
  } else if (media) {
    after(logInboundFailure({ tenant_id: account.tenant_id, contact_id: contact.id }, media.content, media.content.error));
  }

  if (outgoing) {
    // Contestar desde el celular es haberla leído, igual que abrirla en IRIS.
    if (!automatic) {
      const { error: readErr } = await supabaseAdmin.from('contacts')
        .update({ last_read_at: new Date().toISOString(), human_taken: true })
        .eq('id', contact.id).eq('tenant_id', account.tenant_id);
      if (readErr) console.warn('[telegram] No se pudo marcar como leída:', readErr.message);
    }
    return 'saliente guardado';
  }

  // Contacto unido a un WhatsApp: la baja vale para su teléfono. Si todavía no está unido,
  // se aplica al unirlo (api/contacts/merge).
  if (contact.phone && isOptOutRequest(message.text)) {
    after(markClientOptOut({ tenantId: account.tenant_id, contactId: contact.id, phone: contact.phone, channel: 'telegram' }));
  }

  after(
    notifyContactAgents(contact.assigned_agent_id ?? null, account.tenant_id, {
      title: `IRIS · Telegram${account.label ? ` · ${account.label}` : ''}`,
      body:  `${contact.casino_username || contact.name || contact.telegram_name || 'Cliente'}: ${(media?.label ?? content).slice(0, 120)}`,
      url:   `/conversaciones/${contact.id}`,
      kind:  'conversation',
    }).catch((err) => console.warn('[telegram] push falló (ignorado):', err?.message ?? err)),
  );
  // Los automáticos del otro lado no se contestan: podrían contestarse entre sí sin fin.
  if (!joined && !contact.blocked && message.is_from_offline !== true) {
    after(replyOffline({ tenantId: account.tenant_id, contactId: contact.id, accountId: account.id }));
  }
  return 'entrante guardado';
}

// Dos cuentas del mismo cliente hablando entre sí: ninguna es un cliente.
async function isOwnAccount(tenantId: string, chatId: number): Promise<boolean> {
  const { data, error } = await supabaseAdmin
    .from('telegram_accounts').select('id')
    .eq('tenant_id', tenantId).eq('business_user_id', chatId).is('removed_at', null).limit(1);
  if (error) throw new Error(`No se pudieron leer las cuentas de Telegram: ${error.message}`);
  return !!data?.length;
}

const CONTACT_COLS = 'id, phone, name, casino_username, telegram_name, telegram_username, assigned_agent_id, blocked';

async function contactById(tenantId: string, id: string): Promise<any> {
  const { data, error } = await supabaseAdmin
    .from('contacts').select(CONTACT_COLS).eq('id', id).eq('tenant_id', tenantId).maybeSingle();
  if (error) throw new Error(`No se pudo leer el contacto: ${error.message}`);
  return data;
}

async function contactByChat(tenantId: string, chatId: number): Promise<any> {
  const { data, error } = await supabaseAdmin
    .from('contacts').select(CONTACT_COLS)
    .eq('tenant_id', tenantId).eq('telegram_chat_id', chatId).maybeSingle();
  if (error) throw new Error(`No se pudo leer el contacto: ${error.message}`);
  return data;
}

async function findOrCreateContact(tenantId: string, chatId: number, chat: any): Promise<any> {
  // telegram_name y NO name: un trigger copia `name` al usuario del casino.
  const names = { telegram_name: telegramDisplayName(chat), telegram_username: chat.username ?? null };

  const existing = await contactByChat(tenantId, chatId);
  if (existing) {
    if (existing.telegram_name !== names.telegram_name || existing.telegram_username !== names.telegram_username) {
      const { error } = await supabaseAdmin.from('contacts').update(names).eq('id', existing.id).eq('tenant_id', tenantId);
      if (error) console.warn('[telegram] No se pudo actualizar el nombre:', error.message);
    }
    return { ...existing, ...names };
  }

  const { data, error } = await supabaseAdmin
    .from('contacts')
    .insert({ tenant_id: tenantId, channel: 'telegram', phone: null, telegram_chat_id: chatId, status: 'nuevo', ...names })
    .select(CONTACT_COLS).single();
  if (!error) return data;
  // Dos mensajes a la vez de alguien nuevo: el otro lo creó primero.
  const other = error.code === '23505' ? await contactByChat(tenantId, chatId) : null;
  if (other) return other;
  throw new Error(`No se pudo crear el contacto: ${error.message}`);
}
