import { NextResponse } from 'next/server';
import { supabaseAdmin } from '@/lib/db';
import { getSessionAgent } from '@/lib/current-agent';
import { logActivity, ACTIVITY } from '@/lib/activity-log';
import { accountById, refreshConnection, tenantAccounts, type TelegramAccount } from '@/lib/telegram/accounts';
import { createInvite } from '@/lib/telegram/link-code';

// "Invitar a Telegram". Acá no se envía nada: devuelve el mensaje para que el operador lo
// revise y lo mande. Cualquier rol, de a un contacto.
//
// GET                             → { accounts }: a qué cuentas se puede invitar
// POST { contactId, accountId }   → { message } con un código nuevo

const fail = (error: string, status: number) => NextResponse.json({ error }, { status });
const NO_USERNAME = 'No tiene @usuario. Hay que ponerle uno en Telegram → Ajustes.';
const OFF = 'Está desconectada de IRIS.';

// El @usuario al día, porque el link se arma con él. Si Telegram no contesta, queda el guardado.
async function fresh(account: TelegramAccount): Promise<TelegramAccount> {
  try {
    return await refreshConnection(account);
  } catch (err) {
    console.warn('[link-code] No se pudo releer la cuenta:', (err as Error).message);
    return account;
  }
}
const problem = (a: TelegramAccount) => (!a.business_enabled ? OFF : !a.business_username ? NO_USERNAME : null);

export async function GET() {
  const session = await getSessionAgent();
  if (!session) return fail('No autenticado', 401);
  try {
    const active = (await tenantAccounts(session.tenant_id)).filter((a) => !a.removed_at);
    const accounts = await Promise.all(active.map((a) => (a.business_enabled && !a.business_username ? fresh(a) : a)));
    return NextResponse.json({
      accounts: accounts.map((a) => ({ id: a.id, label: a.label ?? 'Telegram', username: a.business_username, problem: problem(a) })),
    }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (err) {
    console.error('[link-code]', (err as Error).message);
    return fail('No se pudieron leer las cuentas de Telegram', 500);
  }
}

export async function POST(request: Request) {
  const session = await getSessionAgent();
  if (!session) return fail('No autenticado', 401);
  const tenantId = session.tenant_id;

  const body = await request.json().catch(() => null);
  if (typeof body?.contactId !== 'string' || typeof body?.accountId !== 'string') return fail('Faltan datos', 400);

  const { data: contact, error } = await supabaseAdmin
    .from('contacts').select('id, phone, blocked, telegram_chat_id')
    .eq('id', body.contactId).eq('tenant_id', tenantId).maybeSingle();
  if (error) return fail('No se pudo leer el contacto', 500);
  if (!contact) return fail('Contacto no encontrado', 404);
  if (contact.phone === null) return fail('Este contacto ya habla por Telegram.', 409);
  if (contact.telegram_chat_id !== null) return fail('Este contacto ya está unido a un Telegram. Recargá la página.', 409);
  if (contact.blocked) return fail('Este contacto está bloqueado.', 409);

  try {
    const saved = await accountById(body.accountId, tenantId);
    if (!saved) return fail('Esa cuenta de Telegram ya no existe. Recargá la página.', 404);
    const account = await fresh(saved);
    const why = problem(account);
    if (why) return fail(`${account.label ?? 'La cuenta'}: ${why}`, 409);

    const message = await createInvite({
      tenantId, contactId: contact.id, username: account.business_username!,
      actor: { id: session.sub ?? null, name: session.name ?? null },
    });
    await logActivity({
      session, action: ACTIVITY.CONTACT_INVITED, objectType: 'contact', objectId: contact.id,
      details: { telegram_account_id: account.id },
    });
    return NextResponse.json({ message });
  } catch (err) {
    console.error('[link-code]', (err as Error).message);
    return fail('No se pudo armar la invitación. Probá de nuevo.', 500);
  }
}
