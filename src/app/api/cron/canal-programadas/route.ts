import { NextResponse } from 'next/server';
import { runDuePosts } from '@/lib/telegram/channel-publish';

export const dynamic = 'force-dynamic';
export const maxDuration = 300;

const BUDGET_MS = 200_000; // no arranca otra pasado este tiempo

// Manda lo programado del canal de promos, cada 5 minutos. Solo el cron de Vercel.
export async function GET(req: Request) {
  const secret = process.env.CRON_SECRET;
  if (!secret || req.headers.get('authorization') !== `Bearer ${secret}`) {
    return NextResponse.json({ error: 'No autorizado' }, { status: 401 });
  }
  try {
    return NextResponse.json({ ok: true, ...(await runDuePosts(BUDGET_MS)) });
  } catch (err) {
    console.error('[canal-programadas]', (err as Error).message);
    return NextResponse.json({ error: 'No se pudo leer lo programado' }, { status: 500 });
  }
}
