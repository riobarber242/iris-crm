import { supabaseAdmin } from '@/lib/db';
import { notifyActiveAgents } from '@/lib/push';
import { loadAttempted, REMOVED_LINE_PUSH, resolveAudience } from '@/lib/campaigns/send-core';
import { campaignLineIds } from '@/lib/campaigns/sender-lines';

// Se llama ANTES de borrar una línea: detiene las campañas en curso o en pausa que
// todavía tienen mensajes para mandar por ella. Después de borrarla, la base le saca la
// línea a sus contactos y lo que falta saldría por la principal sin que nadie se entere.
// Devuelve los nombres de las detenidas. Tira si algo falla: la línea no se borra.
export async function stopCampaignsUsingLine(tenantId: string, lineId: string): Promise<string[]> {
  const { data, error } = await supabaseAdmin
    .from('campaigns').select('*').eq('tenant_id', tenantId).in('status', ['enviando', 'pausada']);
  if (error) throw new Error(error.message);

  const affected: { id: string; name: string }[] = [];
  for (const c of data ?? []) {
    const lines = campaignLineIds(c);
    if (lines.length > 0 ? lines.includes(lineId) : await pendingOnLine(c, tenantId, lineId)) affected.push(c);
  }
  if (affected.length === 0) return [];

  const { error: upErr } = await supabaseAdmin
    .from('campaigns')
    .update({ status: 'cancelada', paused_reason: 'linea_eliminada', paused_at: new Date().toISOString() })
    .eq('tenant_id', tenantId).in('id', affected.map((c) => c.id)).in('status', ['enviando', 'pausada']);
  if (upErr) throw new Error(upErr.message);
  for (const c of affected) {
    await notifyActiveAgents(tenantId, REMOVED_LINE_PUSH(c.name))
      .catch((err) => console.warn('[line-removal] No se pudo avisar por push:', err));
  }
  return affected.map((c) => c.name);
}

// Campaña "cada contacto por su línea habitual": ¿le falta mandarle a alguien de esta línea?
async function pendingOnLine(campaign: any, tenantId: string, lineId: string): Promise<boolean> {
  const audience = await resolveAudience(campaign, tenantId);
  if ('error' in audience) throw new Error(audience.error);
  const mine = audience.contacts.filter((c: any) => c.whatsapp_number_id === lineId);
  if (mine.length === 0) return false;
  const attempted = await loadAttempted(campaign.id);
  if ('error' in attempted) throw new Error(attempted.error);
  return mine.some((c: any) => !attempted.ids.has(c.id));
}
