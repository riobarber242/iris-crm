import { randomInt } from 'crypto';
import { after } from 'next/server';
import { supabaseAdmin } from '@/lib/db';
import { logActivity, ACTIVITY } from '@/lib/activity-log';
import { afterMerge } from '@/lib/contact-merge';
import { accountById, refreshConnection, type TelegramAccount } from './accounts';

// Link "Invitar a Telegram": abre el chat con la cuenta del cliente con un mensaje ya
// escrito que lleva un código. Cuando la persona lo manda, su Telegram se une al contacto
// de WhatsApp al que se le hizo la invitación (fn_redeem_link_code). El código sirve una
// sola vez, vence y solo vale dentro del mismo cliente.

const DAYS_VALID = 7;
const LENGTH = 10;
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // sin I, L, O, 0 ni 1: se confunden
const PATTERN = new RegExp(`(?:^|[^A-Z0-9])IRIS-([A-Z0-9]{${LENGTH}})(?![A-Z0-9])`, 'i');

export function codeInText(text: unknown): string | null {
  return typeof text === 'string' ? text.match(PATTERN)?.[1]?.toUpperCase() ?? null : null;
}

// Motivo para mostrar por el que no se puede invitar.
export class InviteProblem extends Error {}

export const inviteProblem = (a: TelegramAccount) =>
  !a.business_enabled ? 'Está desconectada de IRIS.'
  : !a.business_username ? 'No tiene @usuario. Hay que ponerle uno en Telegram → Ajustes.' : null;

// El @usuario al día, porque el link se arma con él. Si Telegram no contesta, queda el guardado.
export async function freshAccount(account: TelegramAccount): Promise<TelegramAccount> {
  try {
    return await refreshConnection(account);
  } catch (err) {
    console.warn('[link-code] No se pudo releer la cuenta:', (err as Error).message);
    return account;
  }
}

type InviteFor = { tenantId: string; contactId: string; actor: { id: string | null; name: string | null } };

// El mensaje de invitación a esa cuenta, con un código nuevo. Quien llama ya comprobó que
// el contacto es del cliente. Tira InviteProblem si con esa cuenta no se puede.
export async function inviteMessage(opts: InviteFor & { accountId: string }): Promise<string> {
  const saved = await accountById(opts.accountId, opts.tenantId);
  if (!saved) throw new InviteProblem('Esa cuenta de Telegram ya no existe.');
  const account = await freshAccount(saved);
  const problem = inviteProblem(account);
  if (problem) throw new InviteProblem(`${account.label ?? 'La cuenta'}: ${problem}`);
  return createInvite({ ...opts, username: account.business_username! });
}

// Guarda un código nuevo para ese contacto y arma el mensaje.
async function createInvite(opts: InviteFor & { username: string }): Promise<string> {
  const code = Array.from({ length: LENGTH }, () => ALPHABET[randomInt(ALPHABET.length)]).join('');
  const { error } = await supabaseAdmin.from('contact_link_codes').insert({
    tenant_id: opts.tenantId, contact_id: opts.contactId, code,
    created_by: opts.actor.id, created_by_name: opts.actor.name,
    expires_at: new Date(Date.now() + DAYS_VALID * 86_400_000).toISOString(),
  });
  if (error) throw new Error(`No se pudo guardar el código: ${error.message}`);
  const link = `https://t.me/${opts.username}?text=${encodeURIComponent(`Hola, mi código es IRIS-${code}`)}`;
  return `¡Hola! También podés escribirnos por Telegram. Tocá este link y después Enviar: ${link}. El link es personal, no lo reenvíes.`;
}

// joined: lo unió este mensaje. already: ya lo había unido otro. refused: no se unió, y el
// motivo listo para mostrarle al equipo.
type Redeemed = { status: 'joined' | 'already'; contactId: string } | { status: 'refused'; reason: string };

// Un contacto que está solo en Telegram mandó un mensaje. Si trae un código que vale, lo
// une con su WhatsApp. Sin código, null y el mensaje sigue como cualquier otro.
// Tira si la base no responde, para que Telegram reintente.
export async function redeemLinkCode(tenantId: string, telegramContactId: string, text: unknown): Promise<Redeemed | null> {
  const code = codeInText(text);
  if (!code) return null;

  const { data, error } = await supabaseAdmin.rpc('fn_redeem_link_code', {
    p_tenant_id: tenantId, p_code: code, p_telegram_contact_id: telegramContactId,
  });
  if (error) throw new Error(`No se pudo canjear el código: ${error.message}`);
  const res = data as { ok: boolean; error?: string; contact_id?: string; merge_id?: string; already?: boolean };
  if (res?.ok && res.already) return { status: 'already', contactId: res.contact_id! };

  // De quién era el código: para el registro, se haya podido unir o no.
  const { data: invite } = await supabaseAdmin
    .from('contact_link_codes').select('contact_id, created_by, created_by_name, used_at, expires_at')
    .eq('tenant_id', tenantId).eq('code', code).maybeSingle();

  if (!res?.ok) {
    const expired = !!invite && new Date(invite.expires_at).getTime() <= Date.now();
    // Código bueno que no se pudo usar (por ejemplo, usuarios de casino distintos): queda
    // anotado en el contacto invitado. Uno inventado, vencido o usado no deja rastro.
    if (invite && !invite.used_at && !expired) {
      after(logActivity({
        tenantId, actor: { name: 'Link de Telegram' }, action: ACTIVITY.CONTACT_LINK_REFUSED,
        objectType: 'contact', objectId: invite.contact_id,
        details: { telegram_contact_id: telegramContactId, motivo: res?.error ?? null },
      }));
    }
    const reason = !invite ? 'El código no existe.' : invite.used_at ? 'El código ya se usó.' : expired ? 'El código está vencido.'
      : res?.error ?? 'Motivo desconocido.';
    return { status: 'refused', reason };
  }

  const contactId = res.contact_id!;
  after(async () => {
    const { data: contact } = await supabaseAdmin
      .from('contacts').select('id, phone').eq('id', contactId).eq('tenant_id', tenantId).maybeSingle();
    if (!contact?.phone) return;
    await afterMerge({
      tenantId, contact: { id: contact.id, phone: contact.phone }, telegramContactId, mergeId: res.merge_id, method: 'codigo',
      actor: { id: invite?.created_by ?? null, name: invite?.created_by_name ?? null },
    });
  });
  return { status: 'joined', contactId };
}
