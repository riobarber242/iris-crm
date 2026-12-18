import { supabaseAdmin } from '@/lib/db';

// "No molestar" persistente por teléfono (tabla contact_optouts, ver
// supabase-contact-optouts.sql). Es por TELÉFONO y no por contact_id a propósito:
// tiene que sobrevivir al borrado del contacto y a un re-import del mismo número.
// Solo excluye de campañas; el bot y el chat 1 a 1 no lo miran.

// baja_cliente: lo pidió la persona por mensaje. Ninguna carga la levanta; solo se quita a mano.
export type OptOutReason = 'boton_negativo' | 'numero_invalido' | 'manual' | 'baja_cliente';

// Clave de matcheo: solo dígitos. contacts.phone viene sin '+' desde el webhook,
// pero el alta manual y el import pueden traerlo con '+' o separadores.
export function phoneKey(raw: string | null | undefined): string {
  return String(raw ?? '').replace(/\D/g, '');
}

// ¿El error es "la tabla no existe"? (migración todavía sin correr). PostgREST
// devuelve PGRST205 cuando la tabla no está en el schema cache; 42P01 es el de
// Postgres. Cualquier otro error NO es esto y no se debe tratar como "sin opt-outs".
export function isMissingTable(err: { code?: string } | null | undefined): boolean {
  return !!err && (err.code === 'PGRST205' || err.code === '42P01');
}

// Todos los teléfonos con "no molestar" del tenant, como Set de claves.
// Devuelve { error } ante un fallo real para que el que llama decida (el envío de
// campaña NO debe seguir como si no hubiera opt-outs: mandaría a gente que pidió
// que no). Tabla inexistente = set vacío con aviso (migración pendiente).
export async function loadOptedOutPhones(
  tenantId: string,
): Promise<{ phones: Set<string> } | { error: string }> {
  const phones = new Set<string>();
  const PAGE = 1000;
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await supabaseAdmin
      .from('contact_optouts')
      .select('phone')
      .eq('tenant_id', tenantId)
      .order('id', { ascending: true })
      .range(from, from + PAGE - 1);
    if (error) {
      if (isMissingTable(error)) {
        console.warn('[optouts] Tabla contact_optouts inexistente (¿migración pendiente?): sin exclusión.');
        return { phones };
      }
      return { error: error.message };
    }
    for (const r of data ?? []) phones.add(r.phone);
    if (!data || data.length < PAGE) break;
  }
  return { phones };
}

// Levanta el "no molestar" de BOTÓN NEGATIVO cuando el contacto vuelve a cargar.
// Reglas (todas en fn_lift_optout_boton_negativo, en una sola sentencia):
//   · solo motivo 'boton_negativo' (las manuales y las de número inválido no se
//     levantan nunca solas);
//   · solo si la marca es ANTERIOR a la carga (created_at del comprobante: cuándo
//     llegó, no cuándo se verificó);
//   · la fila original se copia a contact_optout_lifts (se puede revertir).
// Mismo tenant siempre. Además deja el registro en activity_log. Nunca tira: un
// fallo acá no puede voltear la verificación de la carga.
export async function liftNegativeOptOutOnRecharge(opts: {
  session: { tenant_id: string; sub?: string | null; name?: string | null } & Record<string, any>;
  contactId: string;
  comprobanteId: string;
  cargaCreatedAt: string;
}): Promise<void> {
  const { session, contactId, comprobanteId, cargaCreatedAt } = opts;
  try {
    const { data: contact } = await supabaseAdmin
      .from('contacts').select('phone')
      .eq('id', contactId).eq('tenant_id', session.tenant_id).maybeSingle();
    const key = phoneKey(contact?.phone);
    if (key.length < 6) return;

    const { data, error } = await supabaseAdmin.rpc('fn_lift_optout_boton_negativo', {
      p_tenant_id:      session.tenant_id,
      p_phone:          key,
      p_before:         cargaCreatedAt,
      p_contact_id:     contactId,
      p_comprobante_id: comprobanteId,
      p_actor_id:       session.sub ?? null,
      p_actor_name:     session.name ?? null,
    });
    if (error) { console.warn('[optouts] No se pudo levantar el no molestar por carga:', error.message); return; }

    const lifted = (data ?? []) as { phone: string; source_campaign_id: string | null; optout_created_at: string }[];
    if (lifted.length === 0) return;
    // Import diferido: activity-log importa la sesión y no queremos ciclos acá.
    const { logActivity, ACTIVITY } = await import('@/lib/activity-log');
    await logActivity({
      session: session as any,
      action:     ACTIVITY.CONTACT_OPTOUT_REMOVED,
      objectType: 'contact',
      objectId:   contactId,
      details: {
        automatico:         true,
        motivo:             'carga_verificada',
        reason_original:    'boton_negativo',
        comprobante_id:     comprobanteId,
        carga_created_at:   cargaCreatedAt,
        optout_created_at:  lifted[0].optout_created_at,
        source_campaign_id: lifted[0].source_campaign_id,
      },
    });
  } catch (err) {
    console.warn('[optouts] Excepción levantando el no molestar por carga (ignorada):', err);
  }
}

// ¿El cliente está pidiendo la baja? Solo si el mensaje ENTERO es el pedido: "baja" suelta
// aparece en montones de mensajes que no lo son ("trabaja", "bajame el bono").
const OPT_OUT_REQUESTS = new Set(['baja', 'stop', 'dar de baja', 'darme de baja']);
export function isOptOutRequest(text: string | null | undefined): boolean {
  const clean = String(text ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().replace(/[^a-z]+/g, ' ').trim();
  return OPT_OUT_REQUESTS.has(clean);
}

// El cliente pidió la baja. Pisa la marca que hubiera: si ya había apretado el botón
// negativo, manda el pedido, que no se levanta con una carga. Nunca tira.
export async function markClientOptOut(opts: {
  tenantId: string; contactId: string; phone: string | null | undefined; at?: string; channel: 'whatsapp' | 'telegram';
}): Promise<void> {
  const phone = phoneKey(opts.phone);
  if (phone.length < 6) return;
  try {
    const { error } = await supabaseAdmin.from('contact_optouts').upsert({
      tenant_id: opts.tenantId, phone, reason: 'baja_cliente', source_campaign_id: null,
      created_by: null, created_by_name: null, created_at: opts.at ?? new Date().toISOString(),
    }, { onConflict: 'tenant_id,phone' });
    if (error) { console.error('[optouts] No se pudo guardar la baja pedida por el cliente:', error.message); return; }
    const { logActivity, ACTIVITY } = await import('@/lib/activity-log');
    await logActivity({
      tenantId: opts.tenantId, action: ACTIVITY.CONTACT_OPTOUT, objectType: 'contact', objectId: opts.contactId,
      details: { reason: 'baja_cliente', automatico: true, canal: opts.channel },
    });
  } catch (err) {
    console.error('[optouts] Excepción guardando la baja (ignorada):', err);
  }
}

// Marca "no molestar" a una lista de teléfonos. Idempotente: si el teléfono ya
// estaba marcado se respeta la marca original (motivo y fecha de la primera vez).
export async function addOptOuts(
  tenantId: string,
  entries: { phone: string | null | undefined }[],
  meta: {
    reason: OptOutReason;
    campaignId?: string | null;
    actorId?: string | null;
    actorName?: string | null;
  },
): Promise<{ error: string | null }> {
  const rows = Array.from(new Set(entries.map((e) => phoneKey(e.phone)).filter((p) => p.length >= 6)))
    .map((phone) => ({
      tenant_id:          tenantId,
      phone,
      reason:             meta.reason,
      source_campaign_id: meta.campaignId ?? null,
      created_by:         meta.actorId ?? null,
      created_by_name:    meta.actorName ?? null,
    }));
  for (let i = 0; i < rows.length; i += 500) {
    const { error } = await supabaseAdmin
      .from('contact_optouts')
      .upsert(rows.slice(i, i + 500), { onConflict: 'tenant_id,phone', ignoreDuplicates: true });
    if (error) return { error: error.message };
  }
  return { error: null };
}
