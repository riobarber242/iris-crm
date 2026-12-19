import { NextResponse } from 'next/server';
import { requireAgentOrAdmin } from '@/lib/current-agent';
import { getOfflineMsg, getTenantSetting, setTenantSetting, validateBotText } from '@/lib/bot-config';
import { logActivity, ACTIVITY } from '@/lib/activity-log';
import { tenantAccounts } from '@/lib/telegram/accounts';
import { OFFLINE_FLAG_KEY, OFFLINE_MSG_KEY, OFFLINE_MSG_MAX } from '@/lib/telegram/auto-reply';

// Aviso offline por Telegram (lib/telegram/auto-reply). Solo admin y agent.
//
// GET                        → { hasTelegram, enabled, msg, fallback }. msg vacío = se usa fallback
// POST { enabled?, msg? }    → guarda

const fail = (error: string, status: number) => NextResponse.json({ error }, { status });

const hasTelegram = async (tenantId: string) => (await tenantAccounts(tenantId)).some((a) => !a.removed_at);

export async function GET() {
  const session = await requireAgentOrAdmin();
  if (!session) return fail('No autorizado', 403);
  const tid = session.tenant_id;
  try {
    const [has, flag, msg, fallback] = await Promise.all([
      hasTelegram(tid), getTenantSetting(tid, OFFLINE_FLAG_KEY), getTenantSetting(tid, OFFLINE_MSG_KEY), getOfflineMsg(tid),
    ]);
    return NextResponse.json({ hasTelegram: has, enabled: flag === 'true', msg: msg ?? '', fallback }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (err) {
    console.error('[telegram-offline]', (err as Error).message);
    return fail('No se pudo leer la configuración.', 500);
  }
}

export async function POST(request: Request) {
  const session = await requireAgentOrAdmin();
  if (!session) return fail('No autorizado', 403);
  const tid = session.tenant_id;
  const body = await request.json().catch(() => null);
  const changes: [string, string][] = [];

  if (typeof body?.msg === 'string') {
    const msg = body.msg.trim();
    if (msg.length > OFFLINE_MSG_MAX) return fail(`El mensaje supera el máximo de ${OFFLINE_MSG_MAX} caracteres.`, 400);
    const invalid = validateBotText(msg);
    if (invalid) return fail(`El mensaje ${invalid}.`, 400);
    changes.push([OFFLINE_MSG_KEY, msg]);
  }
  if (typeof body?.enabled === 'boolean') changes.push([OFFLINE_FLAG_KEY, String(body.enabled)]);

  try {
    if (!(await hasTelegram(tid))) return fail('No hay cuentas de Telegram cargadas.', 409);
    for (const [key, value] of changes) {
      const err = await setTenantSetting(tid, key, value);
      if (err) throw new Error(err);
      await logActivity({ session, action: ACTIVITY.CONFIG_CHANGED, objectType: 'config', objectId: key, details: { key, value } });
    }
    return NextResponse.json({ ok: true });
  } catch (err) {
    console.error('[telegram-offline]', (err as Error).message);
    return fail('No se pudo guardar. Probá de nuevo.', 500);
  }
}
