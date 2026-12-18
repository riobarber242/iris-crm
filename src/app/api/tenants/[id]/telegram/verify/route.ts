import { NextResponse } from 'next/server';
import { requireAdmin } from '@/lib/current-agent';
import { accountById, readTelegramSecret, refreshConnection } from '@/lib/telegram/accounts';
import { callTelegram, telegramWebhookUrl } from '@/lib/telegram/client';

// Le pregunta a Telegram cómo está una cuenta ({ account_id }): token, webhook, avisos trabados y conexión.
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const bad = (error: string, status = 200) => NextResponse.json({ ok: false, error }, { status });
  if (!(await requireAdmin())) return bad('Requiere rol admin', 403);
  try {
    const accountId = String((await req.json().catch(() => null))?.account_id ?? '');
    let account = await accountById(accountId, (await params).id);
    if (!account) return bad('Esa cuenta ya no está cargada. Recargá la página.');

    const info = await callTelegram<any>(readTelegramSecret(account, 'bot_token_enc'), 'getWebhookInfo');
    if (info.url !== telegramWebhookUrl(account.id)) return bad('El bot no está apuntando a IRIS. Volvé a guardar el token.');
    if (info.pending_update_count > 0 && info.last_error_message) {
      return bad(`Hay ${info.pending_update_count} avisos sin entregar. Último error: ${info.last_error_message}`);
    }
    account = await refreshConnection(account);
    if (!account.business_connection_id || !account.business_enabled) {
      return bad('El bot anda, pero falta conectarlo a la cuenta en Telegram → Ajustes → Telegram Business → Chatbots.');
    }
    if (!account.business_can_reply) return bad('El bot está conectado pero sin permiso para responder. Activalo en Chatbots.');
    return NextResponse.json({ ok: true, summary: `Todo listo: recibe y responde por ${account.business_name ?? 'la cuenta conectada'}.` });
  } catch (err) {
    return bad((err as Error).message);
  }
}
