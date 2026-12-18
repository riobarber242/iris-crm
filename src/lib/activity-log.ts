import { supabaseAdmin } from './db';
import type { SessionPayload } from './session';

// ─────────────────────────────────────────────────────────────────────────────
// Registro de actividad (audit log). Se llama "al costado" de cada acción real.
// Regla de oro: NUNCA hace fallar la acción principal. Si la tabla no existe o
// el insert falla, se traga el error y sigue. La etapa siguiente (IA) consulta
// sobre activity_log filtrando por actor / action / período, siempre por tenant.
// ─────────────────────────────────────────────────────────────────────────────

// Tipos de acción registrados. Mantener estable: la IA consulta sobre estos.
export const ACTIVITY = {
  COMPROBANTE_ENVIADO:    'comprobante_enviado',     // mandó una imagen del chat a verificar (Cargas/Pagos)
  COMPROBANTE_VERIFICADO: 'comprobante_verificado',
  COMPROBANTE_RECHAZADO:  'comprobante_rechazado',
  COMPROBANTE_EDITADO:    'editar_comprobante',     // editó monto/bono de un comprobante ya resuelto
  RECARGA_FICHAS:         'recarga_fichas',         // agente/admin recargó el pozo de fichas
  MOVIMIENTO_CAJA:        'movimiento_caja',        // movimiento de caja (carga/pago/descarga/sueldo/traspaso)
  CAJA_AJUSTE_MANUAL:     'caja_ajuste_manual',     // override del agente (set stock/billetera, borrar movimiento)
  CAJA_RESET:             'caja_reset',             // reset total de la caja (modo prueba)
  CASINO_DEPOSIT:         'casino_deposit',         // acreditó (o intentó) un depósito en el casino externo (DoDeposit)

  MESSAGE_SENT:           'message_sent',          // respondió una conversación
  CONVERSATION_ATTENDED:  'conversation_attended', // atendió (abrió chat con mensajes sin leer)
  SESSION_LOGIN:          'session_login',
  SESSION_LOGOUT:         'session_logout',        // details.reason: 'manual' | 'inactividad'
  CONTACT_EDITED:         'contact_edited',
  CONTACT_CREATED:        'contact_created',        // alta individual de un contacto desde la UI
  CONTACT_IMPORTED:       'contact_imported',
  CONTACT_OPTOUT:         'contact_optout',         // marcó "no molestar" (excluido de campañas). details: reason / campaign_cleanup
  CONTACT_OPTOUT_REMOVED: 'contact_optout_removed', // quitó la marca de "no molestar"
  CONTACT_MERGED:         'contact_merged',         // unió un WhatsApp con un Telegram. details: merge_id / telegram_contact_id
  CONTACT_UNMERGED:       'contact_unmerged',       // deshizo la unión
  CONTACT_MERGE_CONFIRMED:'contact_merge_confirmed',// confirmó que una unión con código es la misma persona. details: merge_id
  CONTACT_INVITED:        'contact_invited',        // armó un link "Invitar a Telegram". details: telegram_account_id
  CONTACT_LINK_REFUSED:   'contact_link_refused',   // llegó un código válido pero no se pudo unir. details: motivo / telegram_contact_id
  CHANNEL_CONFIGURED:     'channel_configured',     // cargó o quitó el bot del canal de promos, o conectó un canal. details: bot | canal
  CHANNEL_POST:           'channel_post',           // publicó en el canal de promos. details: estado / canal
  CONFIG_CHANGED:         'config_changed',         // details.key: system_prompt | bot_enabled | offline_mode | …
  BOT_CONFIG_UPDATED:     'bot_config_updated',     // via Iris AI; details guarda los valores ANTERIORES (respaldo)

  PUSH_ACTIVATED:         'push_activated',         // activó notificaciones OK en un dispositivo (details: userAgent, standalone)
  PUSH_ACTIVATION_FAILED: 'push_activation_failed', // falló la activación de push (details: code, errorName, stage, userAgent, …)
} as const;

export type ActivityAction = typeof ACTIVITY[keyof typeof ACTIVITY];

type Actor = { id?: string | null; name?: string | null; role?: string | null };

export type LogActivityParams = {
  // Forma habitual: pasar la sesión y de ahí salen actor + tenant.
  session?: SessionPayload | null;
  // Alternativa para casos sin sesión todavía armada (ej: login).
  tenantId?: string | null;
  actor?: Actor;
  action: ActivityAction | string;
  objectType?: string | null;
  objectId?: string | null;
  details?: Record<string, any> | null;
};

/**
 * Registra una acción en activity_log. NUNCA lanza: cualquier error (tabla
 * inexistente, fallo de red, etc.) se traga con un warning para no trabar la
 * operación real. Sin tenant resuelto, no registra (multi-tenant estricto).
 */
export async function logActivity(params: LogActivityParams): Promise<void> {
  try {
    const tenant_id = params.tenantId ?? params.session?.tenant_id ?? null;
    if (!tenant_id) return;

    const { error } = await supabaseAdmin.from('activity_log').insert({
      tenant_id,
      actor_id:    params.actor?.id   ?? params.session?.sub  ?? null,
      actor_name:  params.actor?.name ?? params.session?.name ?? null,
      actor_role:  params.actor?.role ?? params.session?.role ?? null,
      action:      params.action,
      object_type: params.objectType ?? null,
      object_id:   params.objectId ?? null,
      details:     params.details ?? null,
    });
    // Un error devuelto (no lanzado), p.ej. la tabla aún no existe, se ignora.
    if (error) console.warn('[activity-log] insert devolvió error (se ignora):', error.message);
  } catch (err: any) {
    console.warn('[activity-log] no se pudo registrar:', err?.message ?? err);
  }
}
