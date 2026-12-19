import axios from 'axios';
import { supabaseAdmin } from '@/lib/db';
import { insertMessage } from '@/lib/messages';
import { linkButtonContent, type LinkButton } from '@/lib/link-button';
import { sendWhatsAppLinkButton, sendWhatsAppText } from '@/lib/meta/client';
import { inviteLink } from './link-code';

// Manda por WhatsApp la invitación a Telegram, con un botón que abre el link personal. La
// usan el botón "Invitar a Telegram" y la respuesta automática (auto-invite.ts).

export const INVITE_TEXT = '¡Hola! 😊 También podés escribirnos por Telegram. Tocá el botón y después Enviar. Es personal, no lo reenvíes.';
export const INVITE_BUTTON = 'Abrir Telegram';
// Cuando WhatsApp rechaza el botón.
const plainInvite = (url: string) =>
  `¡Hola! También podés escribirnos por Telegram. Tocá este link y después Enviar: ${url}. El link es personal, no lo reenvíes.`;

// unsure: WhatsApp no contestó, así que no se sabe si salió y no hay que mandar nada más.
export type InviteResult = { outcome: 'sent' | 'failed' | 'unsure'; reason: string | null };
type Destination = { tenantId: string; to: string; numberId: string | null };

// Tira (InviteProblem si es por la cuenta) solo si no se llegó a mandar nada.
export async function sendInvite(opts: Destination & {
  contactId: string; accountId: string; actor: { id: string | null; name: string | null };
  author: Record<string, unknown>; // quién figura en el chat: role y, si es una persona, sus datos
}): Promise<InviteResult> {
  const url = await inviteLink(opts);
  const message: LinkButton = { text: INVITE_TEXT, button: INVITE_BUTTON, url };
  const { data: saved, error } = await insertMessage({
    ...opts.author, contact_id: opts.contactId, tenant_id: opts.tenantId, content: linkButtonContent(message), channel: 'whatsapp',
  });
  if (error || !saved) throw new Error(`No se pudo guardar la invitación: ${error?.message}`);

  try {
    await markSent(saved.id, await sendWhatsAppLinkButton(opts.to, message, opts.tenantId, opts.numberId));
    return { outcome: 'sent', reason: null };
  } catch (err) {
    if (!rejected(err)) return markFailed(saved.id, err);
  }
  const { error: putErr } = await supabaseAdmin.from('messages').update({ content: plainInvite(url) }).eq('id', saved.id);
  if (putErr) console.error('[invite] No se pudo guardar el texto sin botón:', putErr.message);
  return sendPlain(saved.id, url, opts);
}

// WhatsApp lo había aceptado y avisó después que no lo entregó: sale el texto con link, una
// sola vez aunque repita el aviso. null = ya se había hecho.
export async function resendWithoutButton(wamid: string, messageId: string, url: string, dest: Destination): Promise<InviteResult | null> {
  const { data, error } = await supabaseAdmin
    .from('messages').update({ content: plainInvite(url), whatsapp_message_id: null })
    .eq('id', messageId).eq('whatsapp_message_id', wamid).select('id');
  if (error) throw new Error(error.message);
  return data.length ? sendPlain(messageId, url, dest) : null;
}

async function sendPlain(messageId: string, url: string, { to, tenantId, numberId }: Destination): Promise<InviteResult> {
  try {
    await markSent(messageId, await sendWhatsAppText(to, plainInvite(url), tenantId, numberId));
    return { outcome: 'sent', reason: null };
  } catch (err) {
    return markFailed(messageId, err);
  }
}

// WhatsApp contestó que no. Sin respuesta o con un error suyo (5xx) no se sabe si salió.
const rejected = (err: unknown) => axios.isAxiosError(err) && !!err.response && err.response.status < 500;

async function markSent(id: string, wamid: string | null) {
  const { error } = await supabaseAdmin.from('messages')
    .update({ status: 'sent', whatsapp_message_id: wamid, error_code: null, error_title: null, error_message: null }).eq('id', id);
  if (error) console.error('[invite] Enviada, pero no se pudo guardar el estado:', error.message);
}

async function markFailed(id: string, err: unknown): Promise<InviteResult> {
  const unsure = axios.isAxiosError(err) && !rejected(err);
  const detail = axios.isAxiosError(err) ? err.response?.data?.error?.message : (err as Error)?.message;
  const reason = unsure ? 'WhatsApp no contestó: puede que le haya llegado.' : `WhatsApp no la aceptó${detail ? `: ${detail}` : '.'}`;
  const { error } = await supabaseAdmin.from('messages').update({ status: 'failed', error_message: reason }).eq('id', id);
  if (error) console.error('[invite] No se pudo marcar como fallida:', error.message);
  return { outcome: unsure ? 'unsure' : 'failed', reason };
}
