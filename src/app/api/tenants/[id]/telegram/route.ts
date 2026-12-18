import { randomBytes } from 'crypto';
import { NextResponse } from 'next/server';
import { supabaseAdmin } from '@/lib/db';
import { requireAdmin } from '@/lib/current-agent';
import { encryptSecret, isSecretEncryptionConfigured } from '@/lib/secure-secret';
import { accountById, readTelegramSecret, refreshConnection, tenantAccounts, type TelegramAccount } from '@/lib/telegram/accounts';
import { ALLOWED_UPDATES, callTelegram, telegramWebhookUrl, TelegramApiError, type TelegramUser } from '@/lib/telegram/client';

// Cuentas de Telegram de un cliente (panel admin), cada una con su bot. El token entra
// por el POST, se cifra y no vuelve a salir: las respuestas solo muestran el estado.

type Ctx = { params: Promise<{ id: string }> };
const fail = (error: string, status: number) => NextResponse.json({ error }, { status });
const forbidden = () => fail('Requiere rol admin', 403);

const MAX_LABEL = 40;
const LABEL_TAKEN = 'Ya hay otra cuenta de este cliente con ese nombre.';

async function quotaMax(tenantId: string): Promise<number> {
  const { data, error } = await supabaseAdmin.from('tenants').select('max_telegram_accounts').eq('id', tenantId).maybeSingle();
  if (error) throw new Error(error.message);
  return data?.max_telegram_accounts ?? 1;
}

// Lo que ve el panel después de cualquier cambio.
async function view(tenantId: string) {
  const [all, max] = await Promise.all([tenantAccounts(tenantId), quotaMax(tenantId)]);
  return {
    max,
    accounts: all.filter((a) => !a.removed_at).map((a) => ({
      id:               a.id,
      label:            a.label,
      bot_username:     a.bot_username,
      connected:        !!a.business_connection_id && a.business_enabled,
      can_reply:        a.business_can_reply,
      account_name:     a.business_name,
      account_username: a.business_username,
    })),
  };
}

export async function GET(_req: Request, { params }: Ctx) {
  if (!(await requireAdmin())) return forbidden();
  try {
    return NextResponse.json(await view((await params).id));
  } catch (err) {
    return fail((err as Error).message, 500);
  }
}

// Sin account_id agrega una cuenta (label + bot_token); con account_id le cambia el token.
// Valida el bot, lo cifra y configura el webhook. Si el webhook no queda, vuelve todo a
// como estaba.
export async function POST(request: Request, { params }: Ctx) {
  if (!(await requireAdmin())) return forbidden();
  const { id: tenantId } = await params;

  const body = await request.json().catch(() => null);
  const token = String(body?.bot_token ?? '').trim();
  const label = String(body?.label ?? '').trim().slice(0, MAX_LABEL);
  const accountId = typeof body?.account_id === 'string' ? body.account_id : null;
  if (!accountId && !label) return fail('Poné un nombre para reconocer la cuenta (por ejemplo, Iris Club 2).', 400);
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
    return fail(`@${bot.username} no tiene activado el modo Business (Secretary Mode). Activalo en @BotFather y volvé a guardar.`, 400);
  }

  try {
    const { data: taken, error: takenErr } = await supabaseAdmin
      .from('telegram_accounts').select('id, tenant_id, label').eq('bot_id', bot.id).is('removed_at', null).maybeSingle();
    if (takenErr) return fail(takenErr.message, 500);
    if (taken && taken.id !== accountId) {
      return fail(taken.tenant_id === tenantId
        ? `Ese bot ya está cargado en "${taken.label}". Cada cuenta necesita su propio bot.`
        : 'Ese bot ya está cargado en otro cliente. Quitalo de ahí primero.', 409);
    }

    const all = await tenantAccounts(tenantId);
    let previous: TelegramAccount | undefined;
    if (accountId) {
      previous = all.find((a) => a.id === accountId && !a.removed_at);
      if (!previous) return fail('Esa cuenta ya no está cargada. Recargá la página.', 404);
    } else {
      const max = await quotaMax(tenantId);
      if (all.filter((a) => !a.removed_at).length >= max) return fail(`Cupo alcanzado (${max}). Subilo en Membresía.`, 409);
      // El mismo bot que se había quitado: sigue donde estaba, con su historial.
      previous = all.filter((a) => a.removed_at && Number(a.bot_id) === bot.id).pop();
    }

    const sameBot = !!previous && Number(previous.bot_id) === bot.id;
    const secret = sameBot && previous!.webhook_secret_enc
      ? readTelegramSecret(previous!, 'webhook_secret_enc')
      : randomBytes(32).toString('base64url');
    const fields = {
      bot_id:             bot.id,
      bot_username:       bot.username ?? null,
      bot_token_enc:      encryptSecret(token),
      webhook_secret_enc: encryptSecret(secret),
      removed_at:         null,
      updated_at:         new Date().toISOString(),
      ...(accountId ? {} : { label }),
      // Otro bot en la misma cuenta: hay que volver a conectarlo, pero desde ESA cuenta
      // (business_user_id queda fijo). Otra cuenta se agrega aparte, para no mezclar chats.
      ...(sameBot ? {} : { business_connection_id: null, business_connected_at: null, business_enabled: false, business_can_reply: false }),
    };
    const { data: saved, error } = previous
      ? await supabaseAdmin.from('telegram_accounts').update(fields).eq('id', previous.id).select('*').single()
      : await supabaseAdmin.from('telegram_accounts').insert({ tenant_id: tenantId, ...fields }).select('*').single();
    if (error) {
      if (error.code !== '23505') return fail(error.message, 500);
      return fail(/label/.test(error.message) ? LABEL_TAKEN : 'Ese bot ya está cargado.', 409);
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
    // Al volver a cargar un bot, la conexión pudo haber cambiado mientras no estaba.
    if (sameBot) await refreshConnection(saved).catch((err) => console.warn('[telegram] No se pudo releer la conexión:', (err as Error).message));
    return NextResponse.json({ ...(await view(tenantId)), saved_id: saved.id });
  } catch (err) {
    return fail((err as Error).message, 500);
  }
}

// Cambia el nombre de una cuenta: { account_id, label }.
export async function PATCH(request: Request, { params }: Ctx) {
  if (!(await requireAdmin())) return forbidden();
  const { id: tenantId } = await params;
  const body = await request.json().catch(() => null);
  const label = String(body?.label ?? '').trim().slice(0, MAX_LABEL);
  if (!label) return fail('El nombre no puede quedar vacío.', 400);
  try {
    const { data, error } = await supabaseAdmin.from('telegram_accounts')
      .update({ label, updated_at: new Date().toISOString() })
      .eq('id', String(body?.account_id ?? '')).eq('tenant_id', tenantId).is('removed_at', null).select('id');
    if (error) return error.code === '23505' ? fail(LABEL_TAKEN, 409) : fail(error.message, 500);
    if (!data?.length) return fail('Esa cuenta ya no está cargada. Recargá la página.', 404);
    return NextResponse.json(await view(tenantId));
  } catch (err) {
    return fail((err as Error).message, 500);
  }
}

// Quita una cuenta (?account=). Se borran el token y el secreto; la fila queda para que el
// historial conserve su nombre. Los contactos y mensajes no se tocan.
export async function DELETE(request: Request, { params }: Ctx) {
  if (!(await requireAdmin())) return forbidden();
  const { id: tenantId } = await params;
  try {
    const account = await accountById(new URL(request.url).searchParams.get('account') ?? '', tenantId);
    if (!account) return fail('Esa cuenta ya no está cargada. Recargá la página.', 404);
    const now = new Date().toISOString();
    const { error } = await supabaseAdmin.from('telegram_accounts')
      .update({ removed_at: now, updated_at: now, bot_token_enc: null, webhook_secret_enc: null })
      .eq('id', account.id).eq('tenant_id', tenantId);
    if (error) return fail(error.message, 500);
    await removeWebhook(account);
    return NextResponse.json(await view(tenantId));
  } catch (err) {
    return fail((err as Error).message, 500);
  }
}

// Best-effort: de una cuenta quitada, lo que llegue a esa URL ya se rechaza con 401.
async function removeWebhook(account: TelegramAccount): Promise<void> {
  try {
    await callTelegram(readTelegramSecret(account, 'bot_token_enc'), 'deleteWebhook');
  } catch (err) {
    console.warn('[telegram] No se pudo sacar el webhook del bot anterior:', (err as Error).message);
  }
}
