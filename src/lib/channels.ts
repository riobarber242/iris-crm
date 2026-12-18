import { supabaseAdmin } from '@/lib/db';
import { tenantAccounts } from '@/lib/telegram/accounts';

// Por dónde se habla con un contacto: un número de WhatsApp o una cuenta de Telegram.
// En la API viaja como `via`: 'whatsapp' o el id de la cuenta de Telegram.

export type Line = { id: string; channel: 'whatsapp' | 'telegram'; label: string; removed?: boolean };
export type ChannelOption = {
  via: string;
  channel: 'whatsapp' | 'telegram';
  label: string;
  last_user_at: string | null; // último mensaje del cliente por acá (ventana de 24 h)
  removed: boolean;            // cuenta quitada en Admin → Clientes: ya no se puede usar
};

type ContactRef = { id: string; phone: string | null; whatsapp_number_id: string | null; telegram_chat_id: number | null };

// Motivo listo para mostrarle al operador.
export class ChannelError extends Error {}

// Números y cuentas del cliente, con las cuentas quitadas (el historial las nombra).
export async function tenantLines(tenantId: string): Promise<Line[]> {
  const [numbers, accounts] = await Promise.all([
    supabaseAdmin.from('whatsapp_numbers').select('id, label').eq('tenant_id', tenantId).order('created_at', { ascending: true }),
    tenantAccounts(tenantId),
  ]);
  if (numbers.error) throw new Error(`No se pudieron leer los números: ${numbers.error.message}`);
  return [
    ...(numbers.data ?? []).map((n: any): Line => ({ id: n.id, channel: 'whatsapp', label: n.label ?? 'WhatsApp' })),
    ...accounts.map((a): Line => ({ id: a.id, channel: 'telegram', label: a.label ?? 'Telegram', removed: !!a.removed_at })),
  ];
}

// Por dónde se le puede responder a un contacto. La primera es la del último mensaje del
// cliente: es la que se usa si nadie elige otra.
export async function contactChannels(tenantId: string, contact: ContactRef, lines?: Line[]): Promise<ChannelOption[]> {
  const known = lines ?? await tenantLines(tenantId);
  const { data, error } = await supabaseAdmin.rpc('fn_contact_channels', { p_tenant_id: tenantId, p_contact_id: contact.id });
  if (error) throw new Error(`No se pudieron leer los canales del contacto: ${error.message}`);
  const rows: { channel: string; telegram_account_id: string | null; last_user_at: string | null }[] = data ?? [];

  const options: ChannelOption[] = [];
  if (contact.phone !== null) {
    options.push({
      via: 'whatsapp', channel: 'whatsapp', removed: false,
      label: known.find((l) => l.id === contact.whatsapp_number_id)?.label ?? 'WhatsApp',
      last_user_at: rows.find((r) => r.channel === 'whatsapp')?.last_user_at ?? null,
    });
  }
  for (const r of rows) {
    const line = r.channel === 'telegram' ? known.find((l) => l.id === r.telegram_account_id) : null;
    if (line) options.push({ via: line.id, channel: 'telegram', label: line.label, last_user_at: r.last_user_at, removed: !!line.removed });
  }
  const at = (o: ChannelOption) => (o.last_user_at ? new Date(o.last_user_at).getTime() : 0);
  return options.sort((a, b) => at(b) - at(a));
}

// Cuenta de Telegram por la que sale una respuesta. null = sale por WhatsApp.
// Sin `via` (pestaña abierta antes de este cambio) va por donde escribió el cliente.
export async function resolveReplyAccount(tenantId: string, contact: ContactRef, via: unknown): Promise<string | null> {
  if (contact.telegram_chat_id === null) {
    if (via && via !== 'whatsapp') throw new ChannelError('Este contacto no tiene Telegram. Recargá la página.');
    return null;
  }
  const options = await contactChannels(tenantId, contact);
  const chosen = via ? options.find((o) => o.via === via) : options[0];
  if (!chosen) throw new ChannelError('Esta persona no habló con esa cuenta, así que no se le puede escribir desde ahí. Recargá la página.');
  return chosen.channel === 'whatsapp' ? null : chosen.via;
}
