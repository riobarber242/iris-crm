import { NextResponse } from 'next/server';
import { supabaseAdmin } from '@/lib/db';
import { getSessionAgent } from '@/lib/current-agent';
import { isTargetScope, loadAttempted, resolveAudience } from '@/lib/campaigns/send-core';

// Cantidad EXACTA de destinatarios del asistente de campañas + alcance por defecto
// de la cuenta. Solo lee: no crea, no modifica y no envía nada. Cuelga de
// /api/campaigns, así que el middleware ya exige permiso de Campañas.

export const maxDuration = 60;

// Clave en `settings` (por tenant). Sin fila = 'lineas', el default de siempre.
const DEFAULT_SCOPE_KEY = 'campaign_default_scope';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const uuids = (raw: unknown): string[] =>
  Array.isArray(raw) ? Array.from(new Set(raw.filter((x): x is string => typeof x === 'string' && UUID.test(x)))) : [];

// GET → { defaultScope }. Un error NO se disfraza de "sin configurar": el
// asistente abriría con un alcance más amplio que el elegido para la cuenta.
export async function GET() {
  const session = await getSessionAgent();
  if (!session) return new NextResponse('No autenticado', { status: 401 });

  const { data, error } = await supabaseAdmin
    .from('settings').select('value')
    .eq('tenant_id', session.tenant_id).eq('key', DEFAULT_SCOPE_KEY).limit(1);
  if (error) return new NextResponse(error.message, { status: 500 });
  const value = data?.[0]?.value;
  return NextResponse.json({ defaultScope: isTargetScope(value) ? value : 'lineas' });
}

// POST (misma definición de destinatarios que al crear la campaña) → cuántos
// contactos la van a recibir y por qué quedan afuera los demás.
export async function POST(request: Request) {
  const session = await getSessionAgent();
  if (!session) return new NextResponse('No autenticado', { status: 401 });
  const tid = session.tenant_id;

  const body = await request.json().catch(() => null);
  if (!body) return new NextResponse('Cuerpo inválido', { status: 400 });

  const scope     = isTargetScope(body.target_scope) ? body.target_scope : null;
  const senderIds = uuids(body.sender_number_ids);

  const audience = await resolveAudience({
    recipient_ids:        uuids(body.recipient_ids),
    sender_number_ids:    senderIds,
    target_filter:        typeof body.target_filter === 'string' ? body.target_filter : 'todos',
    target_scope:         scope,
    exclude_campaign_ids: uuids(body.exclude_campaign_ids),
    send_limit:           body.send_limit ? Number(body.send_limit) : null,
  }, tid);
  if ('error' in audience) return new NextResponse(audience.error, { status: 500 });

  // Relanzar: a los ya intentados en ESTA campaña el envío no les repite.
  let pending = audience.contacts;
  if (typeof body.campaignId === 'string' && UUID.test(body.campaignId)) {
    const { data: own, error } = await supabaseAdmin
      .from('campaigns').select('id').eq('id', body.campaignId).eq('tenant_id', tid).limit(1);
    if (error) return new NextResponse(error.message, { status: 500 });
    if (own?.length) {
      const attempted = await loadAttempted(body.campaignId);
      if ('error' in attempted) return new NextResponse(attempted.error, { status: 500 });
      pending = pending.filter((c: any) => !attempted.ids.has(c.id));
    }
  }

  // Desglose por línea de los que coinciden (antes de exclusiones).
  const byLine = new Map<string | null, number>();
  for (const c of audience.matched) {
    const k = c.whatsapp_number_id ?? null;
    byLine.set(k, (byLine.get(k) ?? 0) + 1);
  }

  // Con el alcance estricto, cuántos de la base quedan afuera por la línea.
  let outside: { sueltos: number; otrasLineas: number } | null = null;
  if (scope === 'solo_lineas') {
    const count = () => supabaseAdmin.from('contacts')
      .select('id', { count: 'exact', head: true }).eq('tenant_id', tid).neq('blocked', true)
      .not('phone', 'is', null); // sin los de Telegram, igual que el envío
    const conLinea = count().not('whatsapp_number_id', 'is', null);
    const [sueltos, otras] = await Promise.all([
      count().is('whatsapp_number_id', null),
      senderIds.length > 0 ? conLinea.not('whatsapp_number_id', 'in', `(${senderIds.join(',')})`) : conLinea,
    ]);
    const err = sueltos.error ?? otras.error;
    if (err) return new NextResponse(err.message, { status: 500 });
    outside = { sueltos: sueltos.count ?? 0, otrasLineas: otras.count ?? 0 };
  }

  return NextResponse.json({
    total:         pending.length,
    matched:       audience.matched.length,
    byLine:        Array.from(byLine, ([id, count]) => ({ id, count })).sort((a, b) => b.count - a.count),
    alreadySent:   audience.contacts.length - pending.length,
    ...audience.excluded,
    outside,
  });
}
