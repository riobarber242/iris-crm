import { supabaseAdmin } from '@/lib/db';
import { decryptSecret } from '@/lib/secure-secret';
import { callTelegram, telegramDisplayName, TelegramApiError, type BusinessConnection } from './client';

// Cuenta de Telegram de un cliente: la cuenta normal + el bot que la conecta con IRIS. Un
// cliente puede tener varias. Las quitadas (removed_at) quedan sin token: solo conservan
// la etiqueta para el historial.
export type TelegramAccount = {
  id: string;
  tenant_id: string;
  bot_id: number;
  bot_username: string | null;
  bot_token_enc: string | null;
  webhook_secret_enc: string | null;
  label: string | null;
  removed_at: string | null;
  business_connection_id: string | null;
  business_user_id: number | null;
  business_name: string | null;
  business_username: string | null;
  business_connected_at: string | null;
  business_enabled: boolean;
  business_can_reply: boolean;
};

// Tira si la base no responde: "no la pude leer" no es lo mismo que "no existe".
// Solo cuentas vigentes: una quitada cuenta como inexistente.
export async function accountById(id: string, tenantId?: string): Promise<TelegramAccount | null> {
  let q = supabaseAdmin.from('telegram_accounts').select('*').eq('id', id).is('removed_at', null);
  if (tenantId) q = q.eq('tenant_id', tenantId);
  const { data, error } = await q.maybeSingle();
  if (error) throw new Error(`No se pudo leer la cuenta de Telegram: ${error.message}`);
  return data ?? null;
}

// Todas las del cliente, también las quitadas, de la más vieja a la más nueva.
export async function tenantAccounts(tenantId: string): Promise<TelegramAccount[]> {
  const { data, error } = await supabaseAdmin
    .from('telegram_accounts').select('*').eq('tenant_id', tenantId).order('created_at', { ascending: true });
  if (error) throw new Error(`No se pudieron leer las cuentas de Telegram: ${error.message}`);
  return data ?? [];
}

// Tira si el secreto no abre (fail-closed, como readWaSecret en WhatsApp).
export function readTelegramSecret(account: TelegramAccount, field: 'bot_token_enc' | 'webhook_secret_enc'): string {
  const stored = account[field];
  if (!stored) throw new Error('Esa cuenta de Telegram ya no tiene un bot cargado.');
  try {
    return decryptSecret(stored);
  } catch (err) {
    console.error(`[telegram] DECRYPT-FAILED field=${field} account=${account.id}:`, (err as Error)?.message);
    throw new Error('No se pudo descifrar el bot de Telegram. Quitalo y volvé a cargar el token en Admin → Clientes.');
  }
}

// Guarda el estado de la conexión bot ↔ cuenta. Devuelve la cuenta al día, o null si
// la conexión es de OTRA persona (o quedó vieja) y hay que ignorarla.
//
// Todo el filtro va en el WHERE del UPDATE para que sea atómico:
//  · la primera cuenta que conecta el bot queda fija; las demás no matchean.
//  · un aviso atrasado (fecha anterior a la conexión guardada) tampoco.
export async function applyBusinessConnection(account: TelegramAccount, conn: BusinessConnection): Promise<TelegramAccount | null> {
  const owner = Number(conn?.user?.id);
  const at = new Date(Number(conn?.date) * 1000);
  if (!conn?.id || !Number.isSafeInteger(owner) || Number.isNaN(at.getTime())) return null;

  let q = supabaseAdmin.from('telegram_accounts').update({
    business_connection_id: conn.id,
    business_user_id:       owner,
    business_name:          telegramDisplayName(conn.user),
    business_username:      conn.user.username ?? null,
    business_connected_at:  at.toISOString(),
    business_enabled:       conn.is_enabled === true,
    business_can_reply:     conn.rights ? conn.rights.can_reply === true : conn.can_reply === true,
    updated_at:             new Date().toISOString(),
  }).eq('id', account.id)
    .or(`business_user_id.is.null,business_user_id.eq.${owner}`)
    .or(`business_connected_at.is.null,business_connected_at.lte.${at.toISOString()}`);
  // Una desconexión solo apaga la conexión vigente.
  if (conn.is_enabled !== true) q = q.eq('business_connection_id', conn.id);

  const { data, error } = await q.select('*');
  if (error) throw new Error(`No se pudo guardar la conexión de Telegram: ${error.message}`);
  if (!data?.length) {
    console.warn(`[telegram] Conexión ignorada (otra cuenta o aviso viejo) account=${account.id}`);
    return null;
  }
  return data[0];
}

// Le pregunta a Telegram cómo está la conexión guardada y la deja al día (nombre,
// @usuario, permiso para responder, o desconectada).
export async function refreshConnection(account: TelegramAccount): Promise<TelegramAccount> {
  if (!account.business_connection_id) return account;
  try {
    const conn = await callTelegram<BusinessConnection>(
      readTelegramSecret(account, 'bot_token_enc'), 'getBusinessConnection', { business_connection_id: account.business_connection_id },
    );
    return (await applyBusinessConnection(account, conn)) ?? account;
  } catch (err) {
    if (!(err instanceof TelegramApiError && err.code === 400)) throw err;
    // Telegram ya no la reconoce.
    const { data, error } = await supabaseAdmin.from('telegram_accounts')
      .update({ business_enabled: false, updated_at: new Date().toISOString() })
      .eq('id', account.id).eq('business_connection_id', account.business_connection_id).select('*').maybeSingle();
    if (error) throw new Error(`No se pudo guardar la conexión de Telegram: ${error.message}`);
    return data ?? account;
  }
}
