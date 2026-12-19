import { NextResponse } from 'next/server';
import { supabaseAdmin } from '@/lib/db';
import { requireAdmin } from '@/lib/current-agent';
import { encryptSecret, isSecretEncryptionConfigured } from '@/lib/secure-secret';
import { logActivity, ACTIVITY } from '@/lib/activity-log';
import { callTelegram, TelegramApiError, type TelegramUser } from '@/lib/telegram/client';
import { channelConfig, requireChannelAdmin, tenantChannels } from '@/lib/telegram/channel';
import { countScheduled, warnChannelChanged } from '@/lib/telegram/channel-publish';

// Canal de promos de un cliente (panel admin): el bot que publica y el canal conectado. El
// token entra por el POST, se cifra y no vuelve a salir.

type Ctx = { params: Promise<{ id: string }> };
const fail = (error: string, status: number) => NextResponse.json({ error }, { status });

async function view(tenantId: string) {
  const config = await channelConfig(tenantId);
  if (!config) return { enabled: false };
  const channel = (await tenantChannels(tenantId)).find((c) => !c.removed_at);
  return {
    enabled: true,
    bot_username: config.bot_token_enc ? config.bot_username : null,
    channel: channel ? { chat_id: channel.chat_id, title: channel.title, username: channel.username } : null,
    scheduled: await countScheduled(tenantId),
  };
}

export async function GET(_req: Request, { params }: Ctx) {
  if (!(await requireAdmin())) return fail('Requiere rol admin', 403);
  try {
    return NextResponse.json(await view((await params).id), { headers: { 'Cache-Control': 'no-store' } });
  } catch (err) {
    return fail((err as Error).message, 500);
  }
}

// Carga o cambia el bot: { bot_token }. El canal conectado no cambia.
export async function POST(request: Request, { params }: Ctx) {
  const { id: tenantId } = await params;
  const access = await requireChannelAdmin(tenantId);
  if ('denied' in access) return access.denied;

  const token = String((await request.json().catch(() => null))?.bot_token ?? '').trim();
  if (!/^\d{5,}:[A-Za-z0-9_-]{30,}$/.test(token)) return fail('Ese token no tiene el formato de @BotFather (123456789:AA…).', 400);
  if (!isSecretEncryptionConfigured()) return fail('Falta SECRET_ENC_KEY (clave de cifrado) en el entorno', 500);

  let bot: TelegramUser;
  try {
    bot = await callTelegram<TelegramUser>(token, 'getMe');
    // Un bot que ya atiende otra cosa no se toca: para buscar canales no puede tener webhook.
    const hook = await callTelegram<{ url?: string }>(token, 'getWebhookInfo');
    if (hook.url) return fail(`@${bot.username} ya se usa para otra cosa. Creá un bot nuevo en @BotFather, solo para el canal.`, 409);
  } catch (err) {
    const invalid = err instanceof TelegramApiError && (err.code === 401 || err.code === 404);
    return invalid ? fail('Telegram no reconoce ese token. Copialo de nuevo desde @BotFather.', 400) : fail((err as Error).message, 502);
  }

  try {
    const { data: attending, error: readErr } = await supabaseAdmin
      .from('telegram_accounts').select('id').eq('bot_id', bot.id).is('removed_at', null).limit(1);
    if (readErr) return fail(readErr.message, 500);
    if (attending?.length) return fail(`@${bot.username} es un bot de atención. El canal necesita uno aparte.`, 409);

    const { data, error } = await supabaseAdmin.from('telegram_channel_config').update({
      bot_id: bot.id, bot_username: bot.username ?? null, bot_token_enc: encryptSecret(token),
      updated_at: new Date().toISOString(), updated_by: access.session.sub, updated_by_name: access.session.name,
    }).eq('tenant_id', tenantId).eq('enabled', true).select('tenant_id');
    if (error) return error.code === '23505' ? fail('Ese bot ya está cargado en otro cliente.', 409) : fail(error.message, 500);
    if (!data?.length) return fail('Este cliente no tiene habilitado el canal.', 404);

    await logActivity({ session: access.session, tenantId, action: ACTIVITY.CHANNEL_CONFIGURED, details: { bot: bot.username ?? null } });
    return NextResponse.json(await view(tenantId));
  } catch (err) {
    return fail((err as Error).message, 500);
  }
}

// Quita el bot y desconecta el canal. El historial queda; lo programado no sale.
export async function DELETE(_req: Request, { params }: Ctx) {
  const { id: tenantId } = await params;
  const access = await requireChannelAdmin(tenantId);
  if ('denied' in access) return access.denied;
  try {
    const now = new Date().toISOString();
    // Primero el token: sin él ya no se puede publicar, aunque falle lo que sigue.
    const { error } = await supabaseAdmin.from('telegram_channel_config').update({
      bot_id: null, bot_username: null, bot_token_enc: null,
      updated_at: now, updated_by: access.session.sub, updated_by_name: access.session.name,
    }).eq('tenant_id', tenantId);
    if (error) return fail(error.message, 500);
    const { error: channelErr } = await supabaseAdmin.from('telegram_channels')
      .update({ removed_at: now }).eq('tenant_id', tenantId).is('removed_at', null);
    if (channelErr) return fail(channelErr.message, 500);
    await logActivity({ session: access.session, tenantId, action: ACTIVITY.CHANNEL_CONFIGURED, details: { bot: null } });
    await warnChannelChanged(tenantId, null);
    return NextResponse.json(await view(tenantId));
  } catch (err) {
    return fail((err as Error).message, 500);
  }
}
