import { NextResponse } from 'next/server';
import { supabaseAdmin } from '@/lib/db';
import { getSessionAgent } from '@/lib/current-agent';
import { logActivity, ACTIVITY } from '@/lib/activity-log';
import { tenantAccounts } from '@/lib/telegram/accounts';
import { freshAccount, inviteProblem, InviteProblem } from '@/lib/telegram/link-code';
import { INVITE_BUTTON, INVITE_TEXT, sendInvite } from '@/lib/telegram/send-invite';

export const maxDuration = 60;

// "Invitar a Telegram" por WhatsApp. Cualquier rol, de a un contacto.
//
// GET                                        → { accounts, text, button }: a qué cuentas se puede invitar y qué se manda
// POST { contactId, accountId, send: true }  → la manda con un código nuevo

const fail = (error: string, status: number) => NextResponse.json({ error }, { status });

export async function GET() {
  const session = await getSessionAgent();
  if (!session) return fail('No autenticado', 401);
  try {
    const active = (await tenantAccounts(session.tenant_id)).filter((a) => !a.removed_at);
    const accounts = await Promise.all(active.map((a) => (a.business_enabled && !a.business_username ? freshAccount(a) : a)));
    return NextResponse.json({
      text: INVITE_TEXT, button: INVITE_BUTTON,
      accounts: accounts.map((a) => ({ id: a.id, label: a.label ?? 'Telegram', username: a.business_username, problem: inviteProblem(a) })),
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
  // Una pestaña con la versión anterior espera el texto para escribirlo en el chat.
  if (body.send !== true) return fail('Hay una versión nueva. Recargá la página para invitar.', 409);

  const { data: contact, error } = await supabaseAdmin
    .from('contacts').select('id, phone, blocked, telegram_chat_id, whatsapp_number_id')
    .eq('id', body.contactId).eq('tenant_id', tenantId).maybeSingle();
  if (error) return fail('No se pudo leer el contacto', 500);
  if (!contact) return fail('Contacto no encontrado', 404);
  if (contact.phone === null) return fail('Este contacto ya habla por Telegram.', 409);
  if (contact.telegram_chat_id !== null) return fail('Este contacto ya está unido a un Telegram. Recargá la página.', 409);
  if (contact.blocked) return fail('Este contacto está bloqueado.', 409);

  try {
    const result = await sendInvite({
      tenantId, contactId: contact.id, to: contact.phone, numberId: contact.whatsapp_number_id, accountId: body.accountId,
      actor: { id: session.sub ?? null, name: session.name ?? null },
      author: { role: 'human', agent_id: session.sub ?? null, agent_name: session.name ?? null, agent_role: session.role ?? null },
    });
    if (result.outcome !== 'sent') return fail(`No se pudo confirmar el envío. ${result.reason}`, 502);
    await logActivity({
      session, action: ACTIVITY.CONTACT_INVITED, objectType: 'contact', objectId: contact.id,
      details: { telegram_account_id: body.accountId },
    });
    return NextResponse.json({ ok: true });
  } catch (err) {
    if (err instanceof InviteProblem) return fail(err.message, 409);
    console.error('[link-code]', (err as Error).message);
    return fail('No se pudo mandar la invitación. Probá de nuevo.', 500);
  }
}
