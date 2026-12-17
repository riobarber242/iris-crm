import { supabaseAdmin } from '@/lib/db';
import { decryptSecret } from '@/lib/secure-secret';
import { telegramDisplayName, type BusinessConnection } from './client';

// Bot de Telegram de un cliente + la cuenta normal que lo conectó.
export type TelegramAccount = {
  id: string;
  tenant_id: string;
  bot_id: number;
  bot_username: string | null;
  bot_token_enc: string;
  webhook_secret_enc: string;
  business_connection_id: string | null;
  business_user_id: number | null;
  business_name: string | null;
  business_username: string | null;
  business_connected_at: string | null;
  business_enabled: boolean;
  business_can_reply: boolean;
};

// Tira si la base no responde: "no la pude leer" no es lo mismo que "no existe".
async function findAccount(col: 'id' | 'tenant_id', value: string): Promise<TelegramAccount | null> {
  const { data, error } = await supabaseAdmin
    .from('telegram_accounts').select('*').eq(col, value).maybeSingle();
  if (error) throw new Error(`No se pudo leer la cuenta de Telegram: ${error.message}`);
  return data ?? null;
}
export const accountById     = (id: string)       => findAccount('id', id);
export const accountOfTenant = (tenantId: string) => findAccount('tenant_id', tenantId);

// Tira si el secreto no abre (fail-closed, como readWaSecret en WhatsApp).
export function readTelegramSecret(account: TelegramAccount, field: 'bot_token_enc' | 'webhook_secret_enc'): string {
  try {
    return decryptSecret(account[field]);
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
