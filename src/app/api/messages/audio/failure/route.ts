import { NextRequest, NextResponse } from 'next/server';
import { supabaseAdmin } from '@/lib/db';
import { getSessionAgent } from '@/lib/current-agent';
import { logAudioFailure } from '@/lib/audio/failures';

const STAGES = ['grabacion', 'red', 'respuesta'] as const;

// Fallas de audio que ocurrieron en el navegador (ver lib/audio/reportFailure.ts).
// Tenant y operador salen de la sesión, nunca del body.
export async function POST(req: NextRequest) {
  const session = await getSessionAgent();
  if (!session) return NextResponse.json({ error: 'No autenticado' }, { status: 401 });

  const body = await req.json().catch(() => null);
  const stage = STAGES.find((s) => s === body?.stage);
  if (!stage || typeof body?.contactId !== 'string') {
    return NextResponse.json({ error: 'stage y contactId requeridos' }, { status: 400 });
  }

  const { data: contact, error } = await supabaseAdmin
    .from('contacts')
    .select('id, phone')
    .eq('id', body.contactId)
    .eq('tenant_id', session.tenant_id)
    .maybeSingle();
  if (error) return NextResponse.json({ error: 'No se pudo validar el contacto' }, { status: 500 });
  if (!contact) return NextResponse.json({ error: 'Contacto no encontrado' }, { status: 404 });

  const int = (v: unknown) => (Number.isInteger(v) && (v as number) >= 0 && (v as number) < 2 ** 31 ? (v as number) : null);
  const when = new Date(body.occurredAt ?? NaN);
  const ok = await logAudioFailure({
    tenant_id: session.tenant_id,
    contact_id: contact.id,
    ...(contact.phone === null || body.channel === 'telegram' ? { channel: 'telegram' as const } : {}),
    agent_id: session.sub,
    agent_name: session.name,
    stage,
    http_status: int(body.httpStatus),
    error_message: String(body.message ?? ''),
    mime: typeof body.mime === 'string' ? body.mime.slice(0, 100) : null,
    size_bytes: int(body.size),
    user_agent: req.headers.get('user-agent'),
    ...(Number.isNaN(when.getTime()) ? {} : { occurred_at: when.toISOString() }),
  });
  return NextResponse.json({ ok }, { status: ok ? 201 : 500 });
}
