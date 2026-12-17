import { createHash, timingSafeEqual } from 'crypto';
import { NextResponse } from 'next/server';
import { accountById, readTelegramSecret } from '@/lib/telegram/accounts';
import { handleTelegramUpdate } from '@/lib/telegram/handler';

// Webhook de Telegram, separado del de Meta (/api/webhook). Una URL por bot: el id de
// la URL dice de qué cliente es y el secret_token prueba que la llamada es de Telegram.
// Queda público en el middleware por el prefijo /api/webhook.
//
// Distinto de 2xx = Telegram reintenta. Solo se devuelve 5xx cuando reintentar sirve.

// La respuesta es inmediata; el margen es para bajar el archivo después (hasta 20 MB).
export const maxDuration = 60;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const sha = (s: string) => createHash('sha256').update(s).digest();

export async function POST(request: Request, { params }: { params: Promise<{ accountId: string }> }) {
  const { accountId } = await params;
  const received = request.headers.get('x-telegram-bot-api-secret-token');
  const denied = () => new NextResponse('No autorizado', { status: 401 });
  if (!UUID.test(accountId) || !received) return denied();

  try {
    const account = await accountById(accountId);
    if (!account || !timingSafeEqual(sha(received), sha(readTelegramSecret(account, 'webhook_secret_enc')))) return denied();

    const update = await request.json().catch(() => null);
    const result = update ? await handleTelegramUpdate(account, update) : 'cuerpo inválido';
    console.log(`[telegram] account=${account.id} update=${update?.update_id ?? '?'} → ${result}`);
    return NextResponse.json({ ok: true });
  } catch (err) {
    console.error(`[telegram] account=${accountId} falló, Telegram va a reintentar:`, (err as Error)?.message);
    return new NextResponse('Error temporal', { status: 500 });
  }
}
