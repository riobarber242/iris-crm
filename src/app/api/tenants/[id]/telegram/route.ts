import { randomBytes } from 'crypto';
import { NextResponse } from 'next/server';
import { supabaseAdmin } from '@/lib/db';
import { requireAdmin } from '@/lib/current-agent';
import { encryptSecret, isSecretEncryptionConfigured } from '@/lib/secure-secret';
import { accountOfTenant, readTelegramSecret, type TelegramAccount } from '@/lib/telegram/accounts';
import { ALLOWED_UPDATES, callTelegram, telegramWebhookUrl, TelegramApiError, type TelegramUser } from '@/lib/telegram/client';

// Bot de Telegram de un cliente (panel admin). El token entra por el POST, se cifra y
// no vuelve a salir: el GET solo muestra el estado.

type Ctx = { params: Promise<{ id: string }> };
const fail = (error: string, status: number) => NextResponse.json({ error }, { status });
const forbidden = () => fail('Requiere rol admin', 403);

function publicView(a: TelegramAccount | null) {
  if (!a) return { configured: false };
  return {
    configured:       true,
    bot_username:     a.bot_username,
    connected:        !!a.business_connection_id && a.business_enabled,
    can_reply:        a.business_can_reply,
    account_name:     a.business_name,
    account_username: a.business_username,
  };
}

export async function GET(_req: Request, { params }: Ctx) {
  if (!(await requireAdmin())) return forbidden();
  try {
    return NextResponse.json(publicView(await accountOfTenant((await params).id)));
  } catch (err) {
    return fail((err as Error).message, 500);
  }
}

// Guarda el token: valida el bot, lo cifra y configura el webhook. Si el webhook no
// queda, vuelve todo a como estaba.
export async function POST(request: Request, { params }: Ctx) {
  if (!(await requireAdmin())) return forbidden();
  const { id: tenantId } = await params;

  const token = String((await request.json().catch(() => null))?.bot_token ?? '').trim();
  if (!/^\d{5,}:[A-Za-z0-9_-]{30,}$/.test(token)) return fail('Ese token no tiene el formato de @BotFather (123456789:AA…).', 400);
  if (!isSecretEncryptionConfigured()) return fail('Falta SECRET_ENC_KEY (clave de cifrado) en el entorno', 500);

  let bot: TelegramUser;
  try {
    bot = await callTelegram<TelegramUser>(token, 'getMe');
  } catch (err) {
    const invalid = err instanceof TelegramApiError && (err.code === 401 || err.code === 404);
    return invalid ? fail('Telegram no reconoce ese token. Copialo de nuevo desde @BotFather.', 400) : fail((err as Error).message, 502);
  }
  if (!bot.can_connect_to_business) {
    return fail(`@${bot.username} no tiene activado el modo Business. Activalo en @BotFather y volvé a guardar.`, 400);
  }

  try {
    const { data: taken, error: takenErr } = await supabaseAdmin
      .from('telegram_accounts').select('tenant_id').eq('bot_id', bot.id).neq('tenant_id', tenantId).maybeSingle();
    if (takenErr) return fail(takenErr.message, 500);
    if (taken) return fail('Ese bot ya está cargado en otro cliente. Quitalo de ahí primero.', 409);

    const previous = await accountOfTenant(tenantId);
    const sameBot = !!previous && Number(previous.bot_id) === bot.id;
    // Mismo bot (token renovado): se conservan el secreto y la cuenta conectada.
    const secret = sameBot ? readTelegramSecret(previous, 'webhook_secret_enc') : randomBytes(32).toString('base64url');
    const { data: saved, error } = await supabaseAdmin
      .from('telegram_accounts')
      .upsert({
        tenant_id:          tenantId,
        bot_id:             bot.id,
        bot_username:       bot.username ?? null,
        bot_token_enc:      encryptSecret(token),
        webhook_secret_enc: encryptSecret(secret),
        updated_at:         new Date().toISOString(),
        ...(sameBot ? {} : {
          business_connection_id: null, business_user_id: null, business_name: null, business_username: null,
          business_connected_at: null, business_enabled: false, business_can_reply: false,
        }),
      }, { onConflict: 'tenant_id' })
      .select('*').single();
    if (error) {
      return error.code === '23505' ? fail('Ese bot ya está cargado en otro cliente.', 409) : fail(error.message, 500);
    }

    try {
      await callTelegram(token, 'setWebhook', {
        url: telegramWebhookUrl(saved.id), secret_token: secret, allowed_updates: ALLOWED_UPDATES, max_connections: 20,
      });
    } catch (err) {
      const { error: undoErr } = previous
        ? await supabaseAdmin.from('telegram_accounts').update(previous).eq('id', previous.id)
        : await supabaseAdmin.from('telegram_accounts').delete().eq('id', saved.id);
      if (undoErr) console.error('[telegram] No se pudo deshacer el guardado:', undoErr.message);
      return fail(`El bot es válido pero no se pudo configurar el webhook, así que no se guardó. ${(err as Error).message}`, 502);
    }

    if (previous && !sameBot) await removeWebhook(previous);
    return NextResponse.json(publicView(saved));
  } catch (err) {
    return fail((err as Error).message, 500);
  }
}

// Quita el bot del cliente. Los contactos y mensajes de Telegram se conservan.
export async function DELETE(_req: Request, { params }: Ctx) {
  if (!(await requireAdmin())) return forbidden();
  try {
    const account = await accountOfTenant((await params).id);
    if (!account) return fail('Este cliente no tiene un bot cargado.', 404);
    const { error } = await supabaseAdmin.from('telegram_accounts').delete().eq('id', account.id);
    if (error) return fail(error.message, 500);
    await removeWebhook(account);
    return NextResponse.json({ configured: false });
  } catch (err) {
    return fail((err as Error).message, 500);
  }
}

// Best-effort: sin la fila, lo que llegue a esa URL ya se rechaza con 401.
async function removeWebhook(account: TelegramAccount): Promise<void> {
  try {
    await callTelegram(readTelegramSecret(account, 'bot_token_enc'), 'deleteWebhook');
  } catch (err) {
    console.warn('[telegram] No se pudo sacar el webhook del bot anterior:', (err as Error).message);
  }
}
