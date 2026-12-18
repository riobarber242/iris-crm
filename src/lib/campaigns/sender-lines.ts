import { supabaseAdmin } from '@/lib/db';

// Línea(s) de WhatsApp por las que sale una campaña, para mostrarlas y para no mandar
// nada si alguna se borró.

type LineSpec = { sender_number_ids?: unknown; target_number_ids?: unknown; target_number_id?: string | null };
export type CampaignLine = { id: string; label: string | null; removed: boolean };

const ids = (x: unknown): string[] => (Array.isArray(x) ? x.filter((v): v is string => typeof v === 'string' && !!v) : []);

// Las elegidas al crearla. En las campañas viejas, las de su filtro por línea: sus
// contactos eran de esas líneas. [] = cada contacto por su línea habitual.
export function campaignLineIds(c: LineSpec): string[] {
  const sender = ids(c.sender_number_ids);
  if (sender.length > 0) return sender;
  const target = ids(c.target_number_ids);
  return target.length > 0 ? target : ids([c.target_number_id]);
}

// Cuáles de estas líneas ya no existen. Tira si no se pudo leer.
export async function missingLines(tenantId: string, lineIds: string[]): Promise<string[]> {
  if (lineIds.length === 0) return [];
  const { data, error } = await supabaseAdmin
    .from('whatsapp_numbers').select('id').eq('tenant_id', tenantId).in('id', lineIds);
  if (error) throw new Error(`No se pudieron leer las líneas: ${error.message}`);
  const alive = new Set((data ?? []).map((n: any) => n.id));
  return lineIds.filter((id) => !alive.has(id));
}

// Agrega `sender_lines` a cada campaña. Si no se pueden leer las líneas no agrega nada:
// mejor sin etiqueta que decir "eliminada" de una que existe.
export async function attachSenderLines(tenantId: string, campaigns: any[]): Promise<void> {
  const { data, error } = await supabaseAdmin
    .from('whatsapp_numbers').select('id, label').eq('tenant_id', tenantId);
  if (error) { console.warn('[campaigns] No se pudieron leer las líneas:', error.message); return; }
  const labels = new Map<string, string | null>((data ?? []).map((n: any) => [n.id, n.label ?? null]));
  for (const c of campaigns) {
    c.sender_lines = campaignLineIds(c).map((id): CampaignLine => ({ id, label: labels.get(id) ?? null, removed: !labels.has(id) }));
  }
}
