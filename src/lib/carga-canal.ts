import { supabaseAdmin } from '@/lib/db';

// Por dónde entró una carga: canal y cuenta o línea del mensaje con el comprobante. Se
// copia a la carga al crearla (columnas canal, canal_cuenta_id y canal_cuenta_nombre de
// comprobantes) y después no cambia. Null = sin dato.

export type CargaCanal = {
  canal: 'whatsapp' | 'telegram';
  canal_cuenta_id: string | null;
  canal_cuenta_nombre: string | null;
};

const TIMEOUT_MS = 2000;

// Nunca tira y no espera más que TIMEOUT_MS: este dato no puede frenar una carga. Lo que
// no se sabe con certeza queda sin dato, y una cuenta que no es del cliente no se guarda.
export async function cargaCanal(
  tenantId: string,
  msg: { channel?: string | null; whatsapp_number_id?: string | null; telegram_account_id?: string | null },
): Promise<CargaCanal | null> {
  const canal = msg.channel;
  if (canal !== 'whatsapp' && canal !== 'telegram') return null;
  const sinCuenta: CargaCanal = { canal, canal_cuenta_id: null, canal_cuenta_nombre: null };

  const cuentaId = canal === 'whatsapp' ? msg.whatsapp_number_id : msg.telegram_account_id;
  if (!cuentaId) return sinCuenta;
  try {
    const { data, error } = await supabaseAdmin
      .from(canal === 'whatsapp' ? 'whatsapp_numbers' : 'telegram_accounts')
      .select('id, label').eq('id', cuentaId).eq('tenant_id', tenantId)
      .abortSignal(AbortSignal.timeout(TIMEOUT_MS)).maybeSingle();
    if (error) throw new Error(error.message);
    return data ? { canal, canal_cuenta_id: data.id, canal_cuenta_nombre: data.label ?? null } : sinCuenta;
  } catch (err) {
    console.warn('[carga-canal] No se pudo leer la cuenta:', (err as Error)?.message);
    return sinCuenta;
  }
}
