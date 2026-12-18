import { supabaseAdmin } from '@/lib/db';
import { isMissingTable, phoneKey } from '@/lib/campaigns/optouts';

// Marca INTERNA de números inválidos que se eliminaron (tabla contact_suppressions,
// ver supabase-contact-suppressions.sql). NO es "no molestar": ninguna pantalla ni
// contador la lee a propósito. Sirve para dos cosas:
//   · que el número no vuelva a entrar por un import, y
//   · que una campaña nunca le mande (red de seguridad en send-core).
// Se borra sola cuando el número demuestra que es válido o alguien lo quiere de
// vuelta: escribe por WhatsApp (webhook) o un operador lo da de alta a mano.
//
// Mismo formato que contact_optouts: el teléfono va SOLO en dígitos (phoneKey).

const PAGE = 1000;

function chunk<T>(arr: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

// Todos los teléfonos con marca interna del tenant. Tabla inexistente = vacío
// (migración pendiente); cualquier otro error se devuelve (el envío NO sigue).
export async function loadSuppressedPhones(tenantId: string): Promise<{ phones: Set<string> } | { error: string }> {
  const phones = new Set<string>();
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await supabaseAdmin
      .from('contact_suppressions').select('phone')
      .eq('tenant_id', tenantId)
      .order('id', { ascending: true })
      .range(from, from + PAGE - 1);
    if (error) {
      if (isMissingTable(error)) return { phones };
      return { error: error.message };
    }
    for (const r of data ?? []) phones.add(r.phone);
    if (!data || data.length < PAGE) break;
  }
  return { phones };
}

// ¿Cuáles de estos teléfonos tienen marca interna? Devuelve claves phoneKey.
export async function suppressedAmong(tenantId: string, phones: (string | null | undefined)[]): Promise<{ keys: Set<string> } | { error: string }> {
  const keys = new Set<string>();
  const all = Array.from(new Set(phones.map(phoneKey).filter((p) => p.length >= 6)));
  for (const ks of chunk(all, 200)) {
    const { data, error } = await supabaseAdmin
      .from('contact_suppressions').select('phone')
      .eq('tenant_id', tenantId).in('phone', ks);
    if (error) {
      if (isMissingTable(error)) return { keys };
      return { error: error.message };
    }
    for (const r of data ?? []) keys.add(r.phone);
  }
  return { keys };
}

// Marca interna para números inválidos que se eliminan. Idempotente.
export async function addSuppressions(
  tenantId: string,
  entries: { phone: string | null | undefined }[],
  meta: { campaignId?: string | null; actorId?: string | null; actorName?: string | null },
): Promise<{ error: string | null }> {
  const rows = Array.from(new Set(entries.map((e) => phoneKey(e.phone)).filter((p) => p.length >= 6)))
    .map((phone) => ({
      tenant_id:          tenantId,
      phone,
      reason:             'numero_invalido_eliminado',
      source_campaign_id: meta.campaignId ?? null,
      created_by:         meta.actorId ?? null,
      created_by_name:    meta.actorName ?? null,
    }));
  for (const slice of chunk(rows, 500)) {
    const { error } = await supabaseAdmin
      .from('contact_suppressions')
      .upsert(slice, { onConflict: 'tenant_id,phone', ignoreDuplicates: true });
    if (error) return { error: error.message };
  }
  return { error: null };
}

// Borra la marca interna de esos teléfonos (escribió por WhatsApp o lo dieron de alta
// a mano). Nunca tira: no puede romper el flujo que la llama.
export async function removeSuppressions(tenantId: string, phones: (string | null | undefined)[]): Promise<void> {
  const keys = Array.from(new Set(phones.map(phoneKey).filter((p) => p.length >= 6)));
  try {
    for (const ks of chunk(keys, 200)) {
      const { error } = await supabaseAdmin
        .from('contact_suppressions').delete().eq('tenant_id', tenantId).in('phone', ks);
      if (error) {
        if (!isMissingTable(error)) console.error('[suppressions] No se pudo borrar la marca interna:', error.message);
        return;
      }
    }
  } catch (err) {
    console.error('[suppressions] Excepción borrando la marca interna (ignorada):', err);
  }
}
