import { NextResponse } from 'next/server';
import { requireAgentOrAdmin } from '@/lib/current-agent';
import { getTenantSetting, setTenantSetting } from '@/lib/bot-config';
import { logActivity, ACTIVITY } from '@/lib/activity-log';
import { accountById, tenantAccounts } from '@/lib/telegram/accounts';
import { inviteProblem } from '@/lib/telegram/link-code';
import { AUTO_INVITE_ACCOUNT_KEY, AUTO_INVITE_FLAG_KEY } from '@/lib/telegram/auto-invite';

// Respuesta automática a "TELEGRAM" (lib/telegram/auto-invite). Solo admin y agent.
//
// GET                              → { enabled, accountId, accounts }
// POST { enabled?, accountId? }    → guarda

const fail = (error: string, status: number) => NextResponse.json({ error }, { status });

export async function GET() {
  const session = await requireAgentOrAdmin();
  if (!session) return fail('No autorizado', 403);
  try {
    const [flag, accountId, accounts] = await Promise.all([
      getTenantSetting(session.tenant_id, AUTO_INVITE_FLAG_KEY),
      getTenantSetting(session.tenant_id, AUTO_INVITE_ACCOUNT_KEY),
      tenantAccounts(session.tenant_id),
    ]);
    const active = accounts.filter((a) => !a.removed_at);
    return NextResponse.json({
      enabled: flag === 'true',
      accountId: active.some((a) => a.id === accountId) ? accountId : null,
      accounts: active.map((a) => ({ id: a.id, label: a.label ?? 'Telegram', problem: inviteProblem(a) })),
    }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (err) {
    console.error('[telegram-auto-invite]', (err as Error).message);
    return fail('No se pudo leer la configuración.', 500);
  }
}

export async function POST(request: Request) {
  const session = await requireAgentOrAdmin();
  if (!session) return fail('No autorizado', 403);
  const tid = session.tenant_id;
  const body = await request.json().catch(() => null);

  try {
    if (body?.accountId !== undefined) {
      const account = typeof body.accountId === 'string' ? await accountById(body.accountId, tid) : null;
      if (!account) return fail('Esa cuenta de Telegram no existe. Recargá la página.', 404);
      const err = await setTenantSetting(tid, AUTO_INVITE_ACCOUNT_KEY, account.id);
      if (err) throw new Error(err);
    }
    if (typeof body?.enabled === 'boolean') {
      if (body.enabled) {
        const id = await getTenantSetting(tid, AUTO_INVITE_ACCOUNT_KEY);
        const account = id ? await accountById(id, tid) : null;
        if (!account) return fail('Elegí primero a qué cuenta de Telegram invitar.', 400);
        const problem = inviteProblem(account);
        if (problem) return fail(`${account.label ?? 'La cuenta'}: ${problem}`, 409);
      }
      const err = await setTenantSetting(tid, AUTO_INVITE_FLAG_KEY, String(body.enabled));
      if (err) throw new Error(err);
      await logActivity({
        session, action: ACTIVITY.CONFIG_CHANGED, objectType: 'config', objectId: AUTO_INVITE_FLAG_KEY,
        details: { key: AUTO_INVITE_FLAG_KEY, value: body.enabled },
      });
    }
    return NextResponse.json({ ok: true });
  } catch (err) {
    console.error('[telegram-auto-invite]', (err as Error).message);
    return fail('No se pudo guardar. Probá de nuevo.', 500);
  }
}
