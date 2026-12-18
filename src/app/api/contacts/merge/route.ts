import { NextResponse } from 'next/server';
import { supabaseAdmin } from '@/lib/db';
import { getSessionAgent } from '@/lib/current-agent';
import { logActivity, ACTIVITY } from '@/lib/activity-log';
import { contactChannels, tenantLines, type Line } from '@/lib/channels';
import { reconcileContactStatus } from '@/lib/contact-status';
import { broadcastNewMessage } from '@/lib/realtime-broadcast';
import { afterMerge, lastOptOutRequest } from '@/lib/contact-merge';
import { phoneKey } from '@/lib/campaigns/optouts';

// Unir un contacto de WhatsApp con uno de Telegram (misma persona) y deshacerlo. Queda
// el de WhatsApp, con todo lo de Telegram, de cualquiera de las cuentas del cliente.
// Los datos los mueve la base, todo o nada (supabase-telegram-unir.sql).
//
// GET    ?contactId=…        → { merge }: la unión vigente, o null
// GET    ?contactId=…&q=…    → { self, results }: candidatos del OTRO canal
// POST   { contactId, otherId } → une. Cualquier rol.
// PATCH  { mergeId }            → "Confirmado": es la misma persona. Cualquier rol.
// DELETE { mergeId }            → deshace. Solo agente y admin.

const COLS = 'id, phone, name, casino_username, status, blocked, whatsapp_number_id, telegram_chat_id, telegram_name, telegram_username';
const MAX_RESULTS = 8;
const fail = (error: string, status: number) => NextResponse.json({ error }, { status });

export async function GET(request: Request) {
  const session = await getSessionAgent();
  if (!session) return fail('No autenticado', 401);
  const tenantId = session.tenant_id;

  const params = new URL(request.url).searchParams;
  const { data: self, error } = await supabaseAdmin
    .from('contacts').select(COLS).eq('id', params.get('contactId') ?? '').eq('tenant_id', tenantId).maybeSingle();
  if (error) return fail('No se pudo leer el contacto', 500);
  if (!self) return fail('Contacto no encontrado', 404);

  const search = params.get('q');
  if (search === null) {
    const { data: merge, error: mergeErr } = await supabaseAdmin
      .from('contact_merges').select('id, method, merged_by_name, merged_at, confirmed_by_name, confirmed_at')
      .eq('tenant_id', tenantId).eq('contact_id', self.id).is('undone_at', null)
      .order('merged_at', { ascending: false }).limit(1).maybeSingle();
    if (mergeErr) return fail('No se pudo leer la unión', 500);
    return NextResponse.json({ merge: merge ?? null }, { headers: { 'Cache-Control': 'no-store' } });
  }

  // Fuera lo que tiene significado en el filtro de PostgREST. Siempre busca el operador:
  // nunca se sugiere a alguien por parecido de nombre.
  const q = search.replace(/[,()*%\\"@:]/g, ' ').replace(/\s+/g, ' ').trim();
  const digits = phoneKey(q);
  if (q.length < 2) return NextResponse.json({ self: null, results: [] });

  const fields = self.phone === null ? ['casino_username', 'name'] : ['casino_username', 'telegram_name', 'telegram_username'];
  const filters = fields.map((f) => `${f}.ilike.*${q}*`);
  if (self.phone === null && digits.length >= 4) filters.push(`phone.ilike.*${digits}*`);
  let query = supabaseAdmin.from('contacts').select(COLS).eq('tenant_id', tenantId).or(filters.join(','));
  query = self.phone === null
    ? query.not('phone', 'is', null).is('telegram_chat_id', null)
    : query.is('phone', null);
  const { data: found, error: findErr } = await query.order('created_at', { ascending: false }).limit(MAX_RESULTS);
  if (findErr) return fail('No se pudo buscar', 500);

  try {
    const lines = await tenantLines(tenantId);
    const [selfCard, ...results] = await Promise.all([self, ...(found ?? [])].map((c) => card(tenantId, c, lines)));
    return NextResponse.json({ self: selfCard, results }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (err) {
    console.error('[merge] búsqueda:', (err as Error).message);
    return fail('No se pudo buscar', 500);
  }
}

// Lo que el operador compara antes de confirmar.
async function card(tenantId: string, c: any, lines: Line[]) {
  const [channels, last, cargas] = await Promise.all([
    contactChannels(tenantId, c, lines),
    supabaseAdmin.from('messages').select('content, created_at')
      .eq('contact_id', c.id).eq('tenant_id', tenantId).eq('role', 'user')
      .order('created_at', { ascending: false }).limit(1).maybeSingle(),
    supabaseAdmin.from('comprobantes').select('id', { count: 'exact', head: true })
      .eq('contact_id', c.id).eq('tenant_id', tenantId).eq('estado', 'verificado').neq('tipo', 'pago'),
  ]);
  return {
    id: c.id, phone: c.phone, name: c.name, casino_username: c.casino_username, blocked: !!c.blocked,
    telegram_name: c.telegram_name, telegram_username: c.telegram_username,
    channels: channels.map((o) => ({ channel: o.channel, label: o.label })),
    last_message: last.data ? { content: last.data.content, created_at: last.data.created_at } : null,
    cargas: cargas.count ?? 0,
  };
}

export async function POST(request: Request) {
  const session = await getSessionAgent();
  if (!session) return fail('No autenticado', 401);
  const tenantId = session.tenant_id;

  const body = await request.json().catch(() => null);
  const ids = [body?.contactId, body?.otherId];
  if (ids.some((x) => typeof x !== 'string' || !x) || ids[0] === ids[1]) return fail('Faltan los dos contactos', 400);

  const { data: pair, error } = await supabaseAdmin
    .from('contacts').select('id, phone').eq('tenant_id', tenantId).in('id', ids);
  if (error) return fail('No se pudieron leer los contactos', 500);
  const whatsapp = pair?.find((c: any) => c.phone !== null);
  const telegram = pair?.find((c: any) => c.phone === null);
  if (pair?.length !== 2) return fail('Uno de los dos contactos ya no existe. Recargá la página.', 404);
  if (!whatsapp || !telegram) return fail('Tiene que ser un contacto de WhatsApp y uno de Telegram.', 409);

  const { data: raw, error: rpcErr } = await supabaseAdmin.rpc('fn_merge_contacts', {
    p_tenant_id: tenantId, p_contact_id: whatsapp.id, p_telegram_contact_id: telegram.id,
    p_method: 'manual', p_actor_id: session.sub ?? null, p_actor_name: session.name ?? null,
  });
  if (rpcErr) {
    console.error('[merge] fn_merge_contacts:', rpcErr.message);
    return fail('No se pudo unir. No se cambió nada.', 500);
  }
  const merged = raw as { ok: boolean; error?: string; merge_id?: string };
  if (!merged?.ok) return fail(merged?.error ?? 'No se pudo unir.', 409);

  await afterMerge({
    tenantId, actor: { id: session.sub ?? null, name: session.name ?? null, role: session.role },
    contact: { id: whatsapp.id, phone: whatsapp.phone }, telegramContactId: telegram.id, mergeId: merged.merge_id, method: 'manual',
  });
  return NextResponse.json({ ok: true, contact_id: whatsapp.id });
}

// Las uniones con código las hace el cliente: un operador tiene que confirmar que es la
// misma persona. Queda la primera confirmación.
export async function PATCH(request: Request) {
  const session = await getSessionAgent();
  if (!session) return fail('No autenticado', 401);
  const body = await request.json().catch(() => null);
  if (typeof body?.mergeId !== 'string' || !body.mergeId) return fail('Falta la unión', 400);

  const { data, error } = await supabaseAdmin
    .from('contact_merges')
    .update({ confirmed_at: new Date().toISOString(), confirmed_by: session.sub ?? null, confirmed_by_name: session.name ?? null })
    .eq('id', body.mergeId).eq('tenant_id', session.tenant_id)
    .eq('method', 'codigo').is('undone_at', null).is('confirmed_at', null)
    .select('id, contact_id').maybeSingle();
  if (error) return fail('No se pudo guardar. Probá de nuevo.', 500);
  if (data) {
    await logActivity({
      session, action: ACTIVITY.CONTACT_MERGE_CONFIRMED, objectType: 'contact', objectId: data.contact_id, details: { merge_id: data.id },
    });
    return NextResponse.json({ ok: true });
  }
  const { data: current, error: readErr } = await supabaseAdmin
    .from('contact_merges').select('confirmed_at, undone_at').eq('id', body.mergeId).eq('tenant_id', session.tenant_id).maybeSingle();
  if (readErr) return fail('No se pudo guardar. Probá de nuevo.', 500);
  // Otro operador lo confirmó antes.
  if (current?.confirmed_at && !current.undone_at) return NextResponse.json({ ok: true });
  return fail('Esa unión ya no existe. Recargá la página.', 404);
}

export async function DELETE(request: Request) {
  const session = await getSessionAgent();
  if (!session) return fail('No autenticado', 401);
  if (session.role !== 'admin' && session.role !== 'agent') return fail('Solo el agente o un admin pueden deshacer una unión.', 403);
  const tenantId = session.tenant_id;

  const body = await request.json().catch(() => null);
  if (typeof body?.mergeId !== 'string' || !body.mergeId) return fail('Falta la unión', 400);
  const { data: merge, error } = await supabaseAdmin
    .from('contact_merges').select('id, merged_at').eq('id', body.mergeId).eq('tenant_id', tenantId).maybeSingle();
  if (error) return fail('No se pudo leer la unión', 500);
  if (!merge) return fail('Esa unión no existe.', 404);

  const { data: raw, error: rpcErr } = await supabaseAdmin.rpc('fn_unmerge_contacts', {
    p_tenant_id: tenantId, p_merge_id: merge.id, p_actor_id: session.sub ?? null, p_actor_name: session.name ?? null,
  });
  if (rpcErr) {
    console.error('[merge] fn_unmerge_contacts:', rpcErr.message);
    return fail('No se pudo deshacer. No se cambió nada.', 500);
  }
  const undone = raw as { ok: boolean; error?: string; contact_id: string; telegram_contact_id: string };
  if (!undone?.ok) return fail(undone?.error ?? 'No se pudo deshacer.', 409);

  await Promise.all([reconcileContactStatus(undone.contact_id), reconcileContactStatus(undone.telegram_contact_id)]);
  const notice = await restoreOptOut(tenantId, undone, merge.merged_at);
  await logActivity({
    session, action: ACTIVITY.CONTACT_UNMERGED, objectType: 'contact', objectId: undone.contact_id,
    details: { merge_id: merge.id, telegram_contact_id: undone.telegram_contact_id },
  });
  await Promise.all([undone.contact_id, undone.telegram_contact_id].map((id) => broadcastNewMessage(tenantId, id).catch(() => {})));
  return NextResponse.json({ ok: true, contact_id: undone.contact_id, telegram_contact_id: undone.telegram_contact_id, notice });
}

// Vuelve el "No molestar" que se había levantado por una carga que era de la otra
// persona. Devuelve un aviso si hay algo para que revise quien deshizo.
async function restoreOptOut(
  tenantId: string, ids: { contact_id: string; telegram_contact_id: string }, mergedAt: string,
): Promise<string | null> {
  const WARNING = 'No se pudo revisar el "No molestar" de este contacto. Fijate en la ficha si tiene que tenerlo.';
  const { data: lifts, error } = await supabaseAdmin
    .from('contact_optout_lifts').select('phone, reason, source_campaign_id, optout_created_by, optout_created_by_name, optout_created_at')
    .eq('tenant_id', tenantId).eq('contact_id', ids.contact_id).gte('lifted_at', mergedAt)
    .order('lifted_at', { ascending: false }).limit(1);
  if (error) return WARNING;

  const lift = lifts?.[0];
  if (lift) {
    const { data: own, error: ownErr } = await supabaseAdmin
      .from('comprobantes').select('id')
      .eq('contact_id', ids.contact_id).eq('tenant_id', tenantId).eq('estado', 'verificado').eq('tipo', 'carga')
      .gt('created_at', lift.optout_created_at).limit(1);
    if (ownErr) return WARNING;
    // Si cargó por WhatsApp después de la marca, se levantaba igual.
    if (!own?.length) {
      const { error: putErr } = await supabaseAdmin.from('contact_optouts').upsert({
        tenant_id: tenantId, phone: lift.phone, reason: lift.reason, source_campaign_id: lift.source_campaign_id,
        created_by: lift.optout_created_by, created_by_name: lift.optout_created_by_name, created_at: lift.optout_created_at,
      }, { onConflict: 'tenant_id,phone', ignoreDuplicates: true });
      if (putErr) return WARNING;
    }
  }

  // La baja pedida por Telegram no se saca sola: ante la duda, mejor no molestar.
  const { data: w } = await supabaseAdmin.from('contacts').select('phone').eq('id', ids.contact_id).eq('tenant_id', tenantId).maybeSingle();
  const { data: mark } = await supabaseAdmin
    .from('contact_optouts').select('reason').eq('tenant_id', tenantId).eq('phone', phoneKey(w?.phone)).maybeSingle();
  if (mark?.reason === 'baja_cliente' && !(await lastOptOutRequest(tenantId, ids.contact_id, 'whatsapp'))) {
    return 'El contacto de WhatsApp quedó en "No molestar" por la baja que se pidió en Telegram. Si era otra persona, quitala desde la ficha.';
  }
  return null;
}
