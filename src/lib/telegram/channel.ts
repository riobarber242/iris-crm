import { NextResponse } from 'next/server';
import { supabaseAdmin } from '@/lib/db';
import { getSessionAgent, requireAdmin } from '@/lib/current-agent';
import { decryptSecret } from '@/lib/secure-secret';
import type { SessionPayload } from '@/lib/session';
import { callTelegram, TelegramApiError } from './client';

// Canal de promos de un cliente. Usa un bot propio, aparte de los de atención
// (telegram_accounts): acá no se leen ni se tocan mensajes de personas.

export const CHANNEL_BUCKET = 'canal-promos';

export type ChannelConfig = {
  tenant_id: string; enabled: boolean; bot_id: number | null; bot_username: string | null; bot_token_enc: string | null;
};
export type Channel = { id: string; chat_id: number; title: string; username: string | null; removed_at: string | null };

// null = el cliente no tiene la función. Tira si la base no responde.
export async function channelConfig(tenantId: string): Promise<ChannelConfig | null> {
  const { data, error } = await supabaseAdmin
    .from('telegram_channel_config').select('tenant_id, enabled, bot_id, bot_username, bot_token_enc')
    .eq('tenant_id', tenantId).eq('enabled', true).maybeSingle();
  if (error) throw new Error(`No se pudo leer el canal: ${error.message}`);
  return data ?? null;
}

// Todos los del cliente, también los que ya no están conectados (el historial los nombra).
export async function tenantChannels(tenantId: string): Promise<Channel[]> {
  const { data, error } = await supabaseAdmin
    .from('telegram_channels').select('id, chat_id, title, username, removed_at')
    .eq('tenant_id', tenantId).order('connected_at', { ascending: false });
  if (error) throw new Error(`No se pudieron leer los canales: ${error.message}`);
  return data ?? [];
}

export function channelToken(config: ChannelConfig): string {
  if (!config.bot_token_enc) throw new Error('Falta cargar el bot del canal en Admin → Clientes.');
  try {
    return decryptSecret(config.bot_token_enc);
  } catch {
    throw new Error('No se pudo leer el bot del canal. Volvé a cargar el token en Admin → Clientes.');
  }
}

// ── Permisos ─────────────────────────────────────────────────────────────────
type Denied = { denied: NextResponse };
type Allowed = { session: SessionPayload; config: ChannelConfig };
const deny = (error: string, status: number): Denied => ({ denied: NextResponse.json({ error }, { status }) });

// ¿Puede usar el canal de SU cliente? Admin y agente. El rol se lee de la base y no solo
// de la sesión, que dura 7 días: a quien le sacaron el acceso no publica más.
export async function channelStaff(session: SessionPayload | null): Promise<ChannelConfig | null> {
  if (!session || (session.role !== 'admin' && session.role !== 'agent')) return null;
  const [config, { data: agent, error }] = await Promise.all([
    channelConfig(session.tenant_id),
    supabaseAdmin.from('agents').select('role, active').eq('id', session.sub).eq('tenant_id', session.tenant_id).maybeSingle(),
  ]);
  if (error) throw new Error(`No se pudo leer el usuario: ${error.message}`);
  return config && agent?.active && (agent.role === 'admin' || agent.role === 'agent') ? config : null;
}

export async function requireChannelStaff(): Promise<Allowed | Denied> {
  const session = await getSessionAgent();
  if (!session) return deny('No autenticado', 401);
  if (session.role === 'operator') return deny('No autorizado', 403);
  try {
    const config = await channelStaff(session);
    return config ? { session, config } : deny('No encontrado', 404);
  } catch (err) {
    console.error('[canal]', (err as Error).message);
    return deny('No se pudo comprobar el permiso. Probá de nuevo.', 500);
  }
}

// Conectar el bot y el canal: solo admin, desde Admin → Clientes, y solo en un cliente habilitado.
export async function requireChannelAdmin(tenantId: string): Promise<Allowed | Denied> {
  const session = await requireAdmin();
  if (!session) return deny('Requiere rol admin', 403);
  try {
    const config = await channelConfig(tenantId);
    return config ? { session, config } : deny('Este cliente no tiene habilitado el canal.', 404);
  } catch (err) {
    return deny((err as Error).message, 500);
  }
}

// ── Telegram ─────────────────────────────────────────────────────────────────
const NOT_MEMBER = 'El bot no está en el canal o no es administrador. Agregalo en Telegram → el canal → Administradores, con permiso para publicar mensajes.';
const NO_PERMISSION = 'El bot está en el canal, pero sin permiso para publicar. Activá "Publicar mensajes" en Telegram → el canal → Administradores.';

export type ChannelInfo = { chat_id: number; title: string; username: string | null; members: number | null };

// Le pregunta a Telegram por un canal (id o @nombre) y comprueba que el bot pueda publicar.
// Tira un Error con el motivo listo para mostrar.
export async function inspectChannel(config: ChannelConfig, ref: number | string): Promise<ChannelInfo> {
  const token = channelToken(config);
  try {
    const chat = await callTelegram<{ id: number; type: string; title?: string; username?: string }>(token, 'getChat', { chat_id: ref });
    if (chat.type !== 'channel') throw new Error('Eso no es un canal de Telegram.');
    const me = await callTelegram<{ status: string; can_post_messages?: boolean }>(token, 'getChatMember', { chat_id: chat.id, user_id: config.bot_id });
    if (me.status !== 'administrator') throw new Error(NOT_MEMBER);
    if (!me.can_post_messages) throw new Error(NO_PERMISSION);
    const members = await callTelegram<number>(token, 'getChatMemberCount', { chat_id: chat.id }).catch(() => null);
    return { chat_id: chat.id, title: chat.title ?? 'Canal sin nombre', username: chat.username ?? null, members };
  } catch (err) {
    throw err instanceof TelegramApiError ? new Error(channelReason(err)) : err;
  }
}

// ¿Puede haber salido igual? Sin respuesta de Telegram no se sabe.
export const isUncertain = (err: TelegramApiError) => err.code === null || err.code >= 500;

export function channelReason(err: TelegramApiError): string {
  const text = err.message;
  if (isUncertain(err)) return 'Telegram no respondió. Probá de nuevo en un rato.';
  if (err.code === 401 || /^Telegram \w+: Not Found$/i.test(text)) return 'El token del bot del canal ya no sirve. Cargá el nuevo en Admin → Clientes.';
  if (err.code === 429) return `Telegram pidió esperar ${err.retryAfter ?? 'unos'} segundos.`;
  if (/administrator rights|not enough rights|ADMIN_REQUIRED|WRITE_FORBIDDEN/i.test(text)) return NO_PERMISSION;
  if (err.code === 403 || /not a member|kicked|member list is inaccessible|PARTICIPANT|CHANNEL_PRIVATE/i.test(text)) return NOT_MEMBER;
  if (/chat not found/i.test(text)) return 'Telegram no encuentra el canal. Puede que hayan sacado al bot, o que el nombre esté mal escrito.';
  if (/BUTTON|URL/i.test(text)) return 'Telegram no acepta el link del botón. Revisalo.';
  if (/PHOTO|IMAGE|DIMENSIONS/i.test(text)) return 'Telegram no acepta esta foto (formato o medidas). Probá con un JPG más chico.';
  return `Telegram lo rechazó: ${text.replace(/^Telegram \w+: /, '')}`;
}
