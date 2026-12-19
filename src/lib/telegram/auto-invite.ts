import axios from 'axios';
import { after } from 'next/server';
import { supabaseAdmin } from '@/lib/db';
import { insertMessage } from '@/lib/messages';
import { getTenantSetting } from '@/lib/bot-config';
import { sendWhatsAppText } from '@/lib/meta/client';
import { notifyContactAgents } from '@/lib/push';
import { logActivity, ACTIVITY } from '@/lib/activity-log';
import { inviteMessage, InviteProblem } from './link-code';

// Respuesta automática a "TELEGRAM": si un cliente de WhatsApp manda solo esa palabra, se
// le contesta con la misma invitación del botón "Invitar a Telegram". Se prende por cliente
// en Configuración y arranca apagada.

export const AUTO_INVITE_FLAG_KEY    = 'telegram_auto_invite';         // 'true' = prendida
export const AUTO_INVITE_ACCOUNT_KEY = 'telegram_auto_invite_account'; // telegram_accounts.id

const REPEAT_MS = 60 * 60_000;
const SAME_REQUEST_MS = 2 * 60_000;
const ACTOR = { id: null, name: 'Respuesta automática' };

// Solo la palabra, sin importar mayúsculas, espacios, signos o emojis.
export function isTelegramWord(text: string): boolean {
  return text.length <= 60 && text.normalize('NFKD').replace(/[^\p{L}\p{N}]/gu, '').toLowerCase() === 'telegram';
}

type Incoming = { tenantId: string; contactId: string; to: string; numberId: string | null; agentId: string | null; who: string };

// true = el cliente ya tiene su respuesta y no hay que mandarle nada más (ni el aviso de
// offline ni el bot). false = sigue todo como siempre. Nunca tira.
export async function replyTelegramInvite(m: Incoming): Promise<boolean> {
  if ((await getTenantSetting(m.tenantId, AUTO_INVITE_FLAG_KEY)) !== 'true') return false;

  let text: string, accountId: string | null, claimed = false;
  try {
    claimed = !(await recentlyInvited(m)) && await claim(m);
    if (!claimed) return await justClaimed(m);
    accountId = await getTenantSetting(m.tenantId, AUTO_INVITE_ACCOUNT_KEY);
    if (!accountId) throw new InviteProblem('Falta elegir la cuenta de Telegram en Configuración.');
    text = await inviteMessage({ tenantId: m.tenantId, contactId: m.contactId, accountId, actor: ACTOR });
  } catch (err) {
    console.error('[auto-invite]', (err as Error).message);
    if (claimed) await release(m);
    await warnOperators(m, err instanceof InviteProblem ? err.message : null);
    return false;
  }

  const { data: saved } = await insertMessage({ contact_id: m.contactId, role: 'assistant', content: text, tenant_id: m.tenantId });
  const mark = async (fields: Record<string, unknown>) => {
    if (!saved) return;
    const { error } = await supabaseAdmin.from('messages').update(fields).eq('id', saved.id);
    if (error) console.error('[auto-invite] No se pudo guardar el estado del mensaje:', error.message);
  };
  try {
    const wamid = await sendWhatsAppText(m.to, text, m.tenantId, m.numberId);
    await mark({ status: 'sent', whatsapp_message_id: wamid });
  } catch (err) {
    await mark({ status: 'failed' });
    // Sin respuesta de WhatsApp no se sabe si salió: no se manda nada más, para que el
    // cliente no reciba dos respuestas. El operador se entera igual.
    const unsure = axios.isAxiosError(err) && !err.response;
    if (!unsure) await release(m);
    await warnOperators(m, unsure ? 'WhatsApp no contestó: puede que le haya llegado.' : null);
    return unsure;
  }
  after(logActivity({
    tenantId: m.tenantId, actor: ACTOR, action: ACTIVITY.CONTACT_INVITED, objectType: 'contact', objectId: m.contactId,
    details: { telegram_account_id: accountId, automatica: true },
  }));
  return true;
}

// WhatsApp avisó que un mensaje no se entregó. Si era una invitación automática, se avisa
// a los operadores (una sola vez) y el cliente puede volver a pedirla.
export async function autoInviteRejected(wamid: string): Promise<void> {
  const { data: msg } = await supabaseAdmin
    .from('messages').select('tenant_id, contact_id')
    .eq('whatsapp_message_id', wamid).eq('role', 'assistant').like('content', '%t.me/%IRIS-%').limit(1).maybeSingle();
  if (!msg) return;
  const { data: contact } = await supabaseAdmin
    .from('contacts').select('phone, name, assigned_agent_id').eq('id', msg.contact_id).eq('tenant_id', msg.tenant_id).maybeSingle();
  const m = { tenantId: msg.tenant_id, contactId: msg.contact_id };
  if (!contact || !(await release(m))) return;
  await warnOperators({ ...m, agentId: contact.assigned_agent_id, who: contact.name || contact.phone }, 'WhatsApp no la entregó.');
}

// ¿Ya salió una invitación en la última hora, automática o de un operador?
async function recentlyInvited(m: Incoming): Promise<boolean> {
  const { data, error } = await supabaseAdmin
    .from('messages').select('id')
    .eq('contact_id', m.contactId).eq('tenant_id', m.tenantId).eq('channel', 'whatsapp').neq('role', 'user')
    .like('content', '%t.me/%IRIS-%').gte('created_at', new Date(Date.now() - REPEAT_MS).toISOString())
    .or('status.is.null,status.neq.failed').limit(1);
  if (error) throw new Error(error.message);
  return data.length > 0;
}

// Reserva la invitación en un solo paso: con dos mensajes casi juntos, pasa uno. Tampoco
// pasa quien ya está unido a un Telegram o está bloqueado.
async function claim(m: Incoming): Promise<boolean> {
  const { data, error } = await supabaseAdmin
    .from('contacts').update({ telegram_invited_at: new Date().toISOString() })
    .eq('id', m.contactId).eq('tenant_id', m.tenantId).is('telegram_chat_id', null)
    .or('blocked.is.null,blocked.eq.false')
    .or(`telegram_invited_at.is.null,telegram_invited_at.lt.${new Date(Date.now() - REPEAT_MS).toISOString()}`)
    .select('id');
  if (error) throw new Error(error.message);
  return data.length > 0;
}

// ¿Otro mensaje casi simultáneo, o el mismo aviso repetido por WhatsApp, ya la está
// mandando? Entonces este no recibe nada: ni otra invitación ni el aviso de offline.
async function justClaimed(m: Incoming): Promise<boolean> {
  const { data, error } = await supabaseAdmin
    .from('contacts').select('id').eq('id', m.contactId).eq('tenant_id', m.tenantId)
    .gte('telegram_invited_at', new Date(Date.now() - SAME_REQUEST_MS).toISOString()).limit(1);
  if (error) throw new Error(error.message);
  return data.length > 0;
}

async function release(m: { tenantId: string; contactId: string }): Promise<boolean> {
  const { data, error } = await supabaseAdmin
    .from('contacts').update({ telegram_invited_at: null })
    .eq('id', m.contactId).eq('tenant_id', m.tenantId).not('telegram_invited_at', 'is', null).select('id');
  if (error) console.error('[auto-invite] No se pudo liberar la reserva:', error.message);
  return !!data?.length;
}

// Nota en el chat (el cliente no la ve) y notificación a los operadores.
async function warnOperators(m: { tenantId: string; contactId: string; agentId: string | null; who: string }, reason: string | null) {
  const text = `No se pudo mandar la invitación a Telegram.${reason ? ` ${reason}` : ''} Mandala vos desde + → Invitar a Telegram.`;
  const { error } = await insertMessage({
    contact_id: m.contactId, role: 'system', content: JSON.stringify({ _type: 'system_note', text }), tenant_id: m.tenantId, channel: 'whatsapp',
  });
  if (error) console.error('[auto-invite] No se pudo dejar la nota:', error.message);
  after(notifyContactAgents(m.agentId, m.tenantId, {
    title: 'IRIS', body: `${m.who}: no se pudo mandar la invitación a Telegram`, url: `/conversaciones/${m.contactId}`, kind: 'conversation',
  }).catch((err) => console.warn('[auto-invite] Falló la notificación:', err)));
}
