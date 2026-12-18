import { supabaseAdmin } from '@/lib/db';
import { logActivity, ACTIVITY } from '@/lib/activity-log';
import { reconcileContactStatus } from '@/lib/contact-status';
import { broadcastNewMessage } from '@/lib/realtime-broadcast';
import { isOptOutRequest, liftNegativeOptOutOnRecharge, markClientOptOut } from '@/lib/campaigns/optouts';

// Lo que sigue a unir un WhatsApp con un Telegram, se haya unido a mano
// (api/contacts/merge) o con el código del link (lib/telegram/link-code). Los datos ya los
// movió la base.
export async function afterMerge(opts: {
  tenantId: string;
  actor: { id: string | null; name: string | null; role?: string | null }; // quién unió, o quién invitó
  contact: { id: string; phone: string };                                  // el de WhatsApp, que queda
  telegramContactId: string;
  mergeId?: string;
  method: 'manual' | 'codigo';
}): Promise<void> {
  const { tenantId, actor, contact } = opts;
  await reconcileContactStatus(contact.id);
  await applyTelegramHistory(tenantId, actor, contact);
  await logActivity({
    tenantId, actor, action: ACTIVITY.CONTACT_MERGED, objectType: 'contact', objectId: contact.id,
    details: { merge_id: opts.mergeId, telegram_contact_id: opts.telegramContactId, method: opts.method },
  });
  await broadcastNewMessage(tenantId, contact.id).catch(() => {});
}

// El "No molestar" es por teléfono, así que lo que pasó en Telegram antes de unir recién
// vale ahora: primero la baja que haya pedido, después las cargas.
async function applyTelegramHistory(
  tenantId: string, actor: { id: string | null; name: string | null }, contact: { id: string; phone: string },
) {
  const baja = await lastOptOutRequest(tenantId, contact.id, 'telegram');
  if (baja) {
    await markClientOptOut({ tenantId, contactId: contact.id, phone: contact.phone, at: baja, channel: 'telegram' });
  }
  const { data: carga } = await supabaseAdmin
    .from('comprobantes').select('id, created_at')
    .eq('contact_id', contact.id).eq('tenant_id', tenantId).eq('estado', 'verificado').eq('tipo', 'carga')
    .order('created_at', { ascending: false }).limit(1).maybeSingle();
  if (carga) {
    await liftNegativeOptOutOnRecharge({
      session: { tenant_id: tenantId, sub: actor.id, name: actor.name },
      contactId: contact.id, comprobanteId: carga.id, cargaCreatedAt: carga.created_at,
    });
  }
}

// Fecha del último mensaje en que el cliente pidió la baja por ese canal.
export async function lastOptOutRequest(tenantId: string, contactId: string, channel: 'whatsapp' | 'telegram'): Promise<string | null> {
  const { data, error } = await supabaseAdmin
    .from('messages').select('content, created_at')
    .eq('contact_id', contactId).eq('tenant_id', tenantId).eq('channel', channel).eq('role', 'user')
    .or('content.ilike.*baja*,content.ilike.*stop*')
    .order('created_at', { ascending: false }).limit(200);
  if (error) console.error('[merge] No se pudo buscar el pedido de baja:', error.message);
  return (data ?? []).find((m: any) => isOptOutRequest(m.content))?.created_at ?? null;
}
