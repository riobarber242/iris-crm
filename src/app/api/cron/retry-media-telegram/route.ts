import { NextResponse } from 'next/server';
import { supabaseAdmin } from '@/lib/db';
import { accountById, readTelegramSecret } from '@/lib/telegram/accounts';
import { fetchTelegramMedia } from '@/lib/telegram/media';

export const dynamic = 'force-dynamic';
export const maxDuration = 120;

const BUDGET_MS = 60_000;      // no arranca otra descarga pasado este tiempo
const GRACE_MS  = 2 * 60_000;  // deja terminar al webhook que todavía lo está bajando

// Reintenta los archivos de Telegram que quedaron en "procesando…". El de WhatsApp es
// aparte (retry-media): cada canal baja con su propio token, y cada cuenta con el suyo.
export async function GET(req: Request) {
  const secret = process.env.CRON_SECRET;
  if (!secret || req.headers.get('authorization') !== `Bearer ${secret}`) {
    return NextResponse.json({ error: 'No autorizado' }, { status: 401 });
  }

  const started = Date.now();
  const { data: rows, error } = await supabaseAdmin
    .from('messages')
    .select('id, tenant_id, contact_id, telegram_message_key, telegram_account_id, content')
    .not('telegram_message_key', 'is', null)
    .like('content', '{%"pending":true%')
    .lt('created_at', new Date(started - GRACE_MS).toISOString())
    .order('created_at', { ascending: false })
    .limit(20);
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });

  const result: Record<string, number> = { recuperado: 0, pendiente: 0, perdido: 0 };
  for (const row of rows ?? []) {
    if (Date.now() - started > BUDGET_MS) break;
    try {
      if (!JSON.parse(row.content)?.tg) continue; // un texto que justo contiene esa frase
      const account = row.telegram_account_id ? await accountById(row.telegram_account_id, row.tenant_id) : null;
      result[await fetchTelegramMedia(row, account && readTelegramSecret(account, 'bot_token_enc'))]++;
    } catch (err) {
      console.error(`[retry-media-telegram] message=${row.id}:`, (err as Error).message);
    }
  }
  return NextResponse.json({ ok: true, ...result });
}
