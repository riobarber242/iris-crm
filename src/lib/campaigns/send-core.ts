import { supabaseAdmin } from '@/lib/db';
import { sendWhatsAppText, sendWhatsAppTemplate } from '@/lib/meta/client';
import { insertMessage } from '@/lib/messages';
import { notifyActiveAgents } from '@/lib/push';
import { loadOptedOutPhones, phoneKey } from '@/lib/campaigns/optouts';
import { loadSuppressedPhones } from '@/lib/campaigns/suppressions';
import { campaignLineIds, missingLines } from '@/lib/campaigns/sender-lines';

// Núcleo del envío de campañas, extraído de la ruta /api/campaigns/send para que
// también lo pueda invocar el cron de auto-resume (que no tiene sesión). La ruta
// es un wrapper delgado: autentica y llama a runCampaignBatch con el tenant de la
// sesión; el cron lo llama con el tenant de la campaña pausada.

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Chunk para los `.in([...])`: supabase-js los manda como query string; con >~180
// UUIDs se excede el largo de URL (Cloudflare/PostgREST → 414) y la query fallaría
// EN SILENCIO. Lotes de 200 mantienen la URL chica.
const IN_CHUNK = 200;

// Presupuesto de tiempo del loop: cortamos antes de maxDuration (300s) para
// terminar limpio, dejar la campaña 'enviando' y que se reanude (auto-resume).
const TIME_BUDGET_MS = 270_000;

// Cada cuántos envíos re-consultamos el uso real del tenant (para atrapar envíos
// concurrentes de otras líneas/campañas contra el techo compartido de Meta). Entre
// re-consultas usamos el baseline + el contador local, así no pegamos a la DB por
// cada mensaje.
const USAGE_RECHECK_EVERY = 50;

// Ventana móvil de 24h: así cuenta Meta el límite (destinatarios únicos en las
// últimas 24h), no por día calendario. Es la opción segura (nunca sobrepasa).
const WINDOW_MS = 24 * 60 * 60 * 1000;

function chunk<T>(arr: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

// PostgREST corta CUALQUIER select en 1.000 filas (max-rows del proyecto) y lo hace
// en silencio: sin error, data trae 1.000. Así una campaña "nuevo" de Derki
// (20.069 contactos) quedó con target_total = 1.000. Toda lectura que arme el
// universo de una campaña tiene que paginar con esto.
// `page(from, to)` debe construir una query NUEVA en cada llamada (un builder de
// supabase-js no se re-await-ea) con un orden ESTABLE (terminar en .order('id')),
// si no las páginas pueden repetir o saltear filas. Un error en cualquier página
// se devuelve: un universo parcial es peor que no enviar.
const PAGE_SIZE = 1000;

// Ante un fallo leyendo el universo/progreso: 'pausada' + 'auto_resume' para que
// el cron la reintente (nunca queda huérfana en 'enviando').
async function pauseForRetry(campaignId: string, tenantId: string): Promise<void> {
  await supabaseAdmin.from('campaigns')
    .update({ status: 'pausada', paused_reason: 'auto_resume', paused_at: new Date().toISOString() })
    .eq('id', campaignId).eq('tenant_id', tenantId);
}
async function fetchAllPages<T>(
  page: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: { message: string } | null }>,
): Promise<{ rows: T[] } | { error: string }> {
  const rows: T[] = [];
  for (let from = 0; ; from += PAGE_SIZE) {
    const { data, error } = await page(from, from + PAGE_SIZE - 1);
    if (error) return { error: error.message };
    rows.push(...(data ?? []));
    if (!data || data.length < PAGE_SIZE) break;
  }
  return { rows };
}

// Renderiza el cuerpo de una plantilla reemplazando {{1}}, {{2}}… por los valores ya
// resueltos por contacto. Se usa SOLO para persistir el texto real del mensaje en la
// conversación (lo que muestra el panel); el envío a Meta lo arma sendWhatsAppTemplate.
// Un índice sin valor deja su placeholder ({{3}} si no hay tercera variable).
function renderTemplateBody(body: string, vars: string[]): string {
  return body.replace(/\{\{\s*(\d+)\s*\}\}/g, (_, n) => vars[Number(n) - 1] ?? `{{${n}}}`);
}

// ── Ventana horaria (hora Argentina) ─────────────────────────────────────────
// AR = UTC−3 todo el año (sin DST desde 2009; el resto del sistema ya asume
// "medianoche AR = 03:00 UTC"). Trabajamos en minutos desde medianoche AR.
const AR_OFFSET_MIN = 180; // UTC−3

// Minutos desde medianoche en hora AR para un instante dado (default: ahora).
export function argMinutesOfDay(date: Date = new Date()): number {
  const utcMin = date.getUTCHours() * 60 + date.getUTCMinutes();
  return ((utcMin - AR_OFFSET_MIN) % 1440 + 1440) % 1440;
}

// ¿`nowMin` está dentro de [startMin, endMin)? Solo ventanas del mismo día
// (start < end, validado en el wizard). Si la ventana es null/ inválida devolvemos
// true (sin restricción → fail-open: nunca bloqueamos un envío por config rota).
export function withinWindow(
  startMin: number | null | undefined,
  endMin: number | null | undefined,
  nowMin: number = argMinutesOfDay(),
): boolean {
  if (startMin == null || endMin == null || startMin >= endMin) return true;
  return nowMin >= startMin && nowMin < endMin;
}

// ── Cronograma escalonado (ramp-up) — utilidades de calendario AR ─────────────
// El ramp cuenta por DÍA CALENDARIO AR (no ventana móvil) y por SEMANA calendario
// (lunes a domingo). Medianoche AR = 03:00 UTC (AR = UTC−3 fijo, sin DST).

// Inicio (ISO) del día calendario AR que contiene `now`. Borde para contar los
// envíos de la campaña "de hoy".
export function startOfArDayISO(now: Date = new Date()): string {
  const ar = new Date(now.getTime() - AR_OFFSET_MIN * 60_000);           // reloj de pared AR
  const midnightUtc = Date.UTC(ar.getUTCFullYear(), ar.getUTCMonth(), ar.getUTCDate(), AR_OFFSET_MIN / 60);
  return new Date(midnightUtc).toISOString();
}

// Lunes (fecha AR 'YYYY-MM-DD') de la semana calendario que contiene `now`. El
// create route lo usa para fijar ramp_anchor con esta misma lógica AR.
export function arMondayOf(now: Date = new Date()): string {
  const ar = new Date(now.getTime() - AR_OFFSET_MIN * 60_000);
  const isoDow = ar.getUTCDay() === 0 ? 7 : ar.getUTCDay();             // 1=lun..7=dom
  const monday = new Date(Date.UTC(ar.getUTCFullYear(), ar.getUTCMonth(), ar.getUTCDate()));
  monday.setUTCDate(monday.getUTCDate() - (isoDow - 1));
  return monday.toISOString().slice(0, 10);
}

// Índice de semana del cronograma (0 = semana de lanzamiento). anchor = lunes AR
// guardado al crear. El clamp al último escalón lo hace rampLimitToday, no acá.
function rampWeekIndex(anchor: string, now: Date = new Date()): number {
  const a = Date.parse(anchor.slice(0, 10) + 'T00:00:00Z');
  const m = Date.parse(arMondayOf(now) + 'T00:00:00Z');
  if (!Number.isFinite(a) || !Number.isFinite(m)) return 0;
  return Math.max(0, Math.floor((m - a) / (7 * 24 * 3600 * 1000)));
}

// Límite diario de mensajes para HOY según el cronograma. Clampea al último escalón:
// pasada la última semana definida, sigue a ese ritmo hasta terminar (Q2). Un bloque
// parcial de arranque (ej. jueves) cae en índice 0 = Semana 1 (Q1). null = sin ramp.
export function rampLimitToday(
  schedule: number[] | null | undefined,
  anchor: string | null | undefined,
  now: Date = new Date(),
): number | null {
  if (!Array.isArray(schedule) || schedule.length === 0 || !anchor) return null;
  const idx = Math.min(rampWeekIndex(anchor, now), schedule.length - 1);
  const lim = Number(schedule[idx]);
  return Number.isFinite(lim) && lim >= 0 ? lim : null;
}

// Destinatarios únicos (todas las líneas) contactados por el tenant desde `sinceISO`.
// count(distinct contact_id) = la unidad que consume el límite de Meta. Prefiere el
// RPC (conteo en SQL); si no está migrado, cae a traer las filas y contar en JS.
export async function tenantUsageSince(tenantId: string, sinceISO: string): Promise<number> {
  try {
    const { data, error } = await supabaseAdmin.rpc('count_tenant_recipients_since', {
      tenant: tenantId,
      since: sinceISO,
    });
    if (!error && typeof data === 'number') return data;
  } catch {
    /* RPC no migrado: fallback abajo */
  }
  const { data: camps } = await supabaseAdmin.from('campaigns').select('id').eq('tenant_id', tenantId);
  const ids = (camps ?? []).map((c: any) => c.id);
  if (ids.length === 0) return 0;
  const set = new Set<string>();
  for (const slice of chunk(ids, IN_CHUNK)) {
    // Paginado: con >1.000 envíos en 24h contaba de menos y dejaba pasar el techo.
    const res = await fetchAllPages<{ contact_id: string }>((from, to) => supabaseAdmin
      .from('campaign_recipients')
      .select('contact_id')
      .in('campaign_id', slice)
      .gte('sent_at', sinceISO)
      .order('id', { ascending: true })
      .range(from, to));
    if ('error' in res) {
      console.warn('[campaign send] Fallback de uso diario falló:', res.error);
      continue;
    }
    for (const r of res.rows) set.add(r.contact_id);
  }
  return set.size;
}

// Cantidad de envíos de UNA campaña desde `sinceISO` (para el ritmo por-día del
// ramp-up: sinceISO = inicio del día calendario AR). Cuenta filas (cada intento),
// NO distinct: el ramp limita mensajes/día de esta campaña. head+count = barato.
export async function campaignSentSince(campaignId: string, sinceISO: string): Promise<number> {
  const { count, error } = await supabaseAdmin
    .from('campaign_recipients')
    .select('id', { count: 'exact', head: true })
    .eq('campaign_id', campaignId)
    .gte('sent_at', sinceISO);
  if (error) {
    console.warn('[campaign send] No se pudo contar envíos del día (ramp):', error.message);
    return 0;
  }
  return count ?? 0;
}

// Alcance por LÍNEA de los destinatarios. Es una dimensión APARTE de la
// categoría (target_filter): cualquier alcance se combina con cualquier
// categoría, así que "toda la base" + "inactivo" da todos los inactivos.
//   'lineas' (default) → contactos de las líneas emisoras MÁS los sueltos.
//   'suelto'           → SOLO los que no tienen línea asignada.
//   'libre'            → todos los del tenant, sin mirar líneas.
//   'solo_lineas'      → ÚNICAMENTE los asignados a las líneas emisoras: ni
//                        sueltos ni contactos de otras líneas.
//
// Por qué en 'lineas' los sueltos se suman siempre: una base importada (ej.
// Derki, 54.432 de 54.460 contactos sin línea) nunca habló con ninguna línea,
// así que exigir coincidencia dejaría la campaña en 28 destinatarios.
//
// `senderIds` = líneas EMISORAS (campañas nuevas). `legacyIds` = filtro de línea
// de las campañas anteriores a este cambio, que se aplica ESTRICTO como siempre:
// meterlas en la unión les agregaría de golpe toda la base de sueltos, en
// campañas que nadie editó y que el cron puede reanudar solo.
export type TargetScope = 'lineas' | 'suelto' | 'libre' | 'solo_lineas';

// Alcances válidos (fuente única para validar lo que llega del asistente).
export const TARGET_SCOPES: readonly TargetScope[] = ['lineas', 'suelto', 'libre', 'solo_lineas'];
export function isTargetScope(x: unknown): x is TargetScope {
  return typeof x === 'string' && (TARGET_SCOPES as readonly string[]).includes(x);
}

// uuid que no es de ninguna línea: fuerza "cero filas" sin depender de cómo
// interprete PostgREST un `in.()` vacío.
const NINGUNA_LINEA = '00000000-0000-0000-0000-000000000000';

function applyScope(query: any, scope: TargetScope, senderIds: string[], legacyIds: string[]) {
  if (scope === 'libre')  return query;                              // sin recorte
  if (scope === 'suelto') return query.is('whatsapp_number_id', null);
  // Estricto: sin emisoras (o con la línea ya borrada) da CERO contactos. Nunca
  // puede caer al "sin recorte" de abajo: abriría la campaña a toda la base.
  if (scope === 'solo_lineas') {
    return query.in('whatsapp_number_id', senderIds.length > 0 ? senderIds : [NINGUNA_LINEA]);
  }

  if (senderIds.length > 0) {
    return query.or(`whatsapp_number_id.in.(${senderIds.join(',')}),whatsapp_number_id.is.null`);
  }

  // Camino legacy: exactamente el .eq/.in de antes de este cambio.
  if (legacyIds.length === 1) return query.eq('whatsapp_number_id', legacyIds[0]);
  if (legacyIds.length > 1)   return query.in('whatsapp_number_id', legacyIds);
  return query;
}

// Normaliza el alcance guardado. null/desconocido = 'lineas' (el default y el
// comportamiento de las campañas anteriores a la columna target_scope).
// COMPAT: en la versión previa el alcance vivía DENTRO de target_filter, así que
// una campaña creada en esa ventana se sigue interpretando bien.
export function normalizeScope(scope: unknown, filter: string): TargetScope {
  const s = String(scope ?? '').trim();
  if (isTargetScope(s)) return s;
  if (filter === 'suelto' || filter === 'libre') return filter;
  return 'lineas';
}

// Categorías que NO se traducen a un .eq('status', ...). 'suelto'/'libre' están
// solo por las campañas del modelo viejo (ver normalizeScope): ahí el alcance
// ocupaba el lugar de la categoría, así que no hay estado que filtrar.
const SIN_FILTRO_DE_ESTADO = new Set(['todos', 'suelto', 'libre']);

// Universo de una campaña por categoría × alcance (exportada para el script de
// verificación de solo lectura). Paginado (ver fetchAllPages):
// antes un `await base` a secas devolvía como mucho 1.000 contactos. Devuelve
// { error } en vez de [] ante un fallo, para no dar la campaña por terminada con
// 0 envíos en silencio.
export async function resolveContacts(
  filter: string, tenantId: string, scope: TargetScope, senderIds: string[], legacyIds: string[],
): Promise<{ rows: any[] } | { error: string }> {
  // Factory: cada página necesita su propio builder. Orden created_at + id
  // (estable: created_at sola puede empatar en un import masivo).
  const base = () => applyScope(
    supabaseAdmin
      .from('contacts').select('id, phone, name, whatsapp_number_id').eq('tenant_id', tenantId).neq('blocked', true)
      .not('phone', 'is', null) // sin teléfono = contacto de Telegram: nunca entra en una campaña
      .order('created_at', { ascending: true }).order('id', { ascending: true }),
    scope, senderIds, legacyIds,
  );

  if (filter.startsWith('phone:')) {
    const phone = filter.slice('phone:'.length).trim();
    return fetchAllPages((from, to) => base().eq('phone', phone).range(from, to));
  }

  // Inactivos sin recargar en los últimos X días (X dinámico: inactivo_Xd).
  const inactiveMatch = filter.match(/^inactivo_(\d+)d$/);
  if (inactiveMatch) {
    const days   = Math.min(365, Math.max(1, Number(inactiveMatch[1])));
    const cutoff = new Date(Date.now() - days * 86_400_000).toISOString();

    // Las recargas recientes también se paginan: con más de 1.000 en la ventana,
    // las que quedaban afuera hacían que a ese cliente se le mandara igual.
    const [inactivos, recentRecargas] = await Promise.all([
      fetchAllPages<any>((from, to) => base().eq('status', 'inactivo').range(from, to)),
      fetchAllPages<{ contact_id: string }>((from, to) => supabaseAdmin
        .from('comprobantes')
        .select('contact_id')
        .eq('tenant_id', tenantId)
        .eq('estado', 'verificado')
        .gte('created_at', cutoff)
        .order('created_at', { ascending: true }).order('id', { ascending: true })
        .range(from, to)),
    ]);
    if ('error' in inactivos) return inactivos;
    if ('error' in recentRecargas) return recentRecargas;

    const recentIds = new Set(recentRecargas.rows.map((r) => r.contact_id));
    return { rows: inactivos.rows.filter((c: any) => !recentIds.has(c.id)) };
  }

  if (filter && !SIN_FILTRO_DE_ESTADO.has(filter)) {
    return fetchAllPages((from, to) => base().eq('status', filter).range(from, to));
  }

  return fetchAllPages((from, to) => base().range(from, to));
}

export type SendResult = {
  ok: true;
  done: boolean;          // true = campaña terminada; false = hay que reanudar (tiempo o pausa)
  paused: boolean;        // true = se pausó por techo de Meta, horario o cupo diario (NO reintentar ya)
  reason: 'daily_limit' | 'fuera_de_horario' | 'cupo_diario' | 'linea_eliminada' | null; // 'linea_eliminada' = detenida, hay que elegir otra línea
  sent: number;           // éxitos de ESTA tanda
  sentTotal: number;      // éxitos acumulados
  attemptedTotal: number; // intentos acumulados (para el progreso)
  total: number;          // universo objetivo
  remaining: number;
  usedToday: number | null; // destinatarios ya usados en la ventana de 24h (si hay techo)
  cap: number | null;       // techo diario aplicado (daily_cap)
  rampLimit: number | null;     // límite del cronograma para hoy (si hay ramp)
  rampUsedToday: number | null; // envíos de esta campaña en el día calendario AR (si hay ramp)
  cancelled: boolean;           // true = se detuvo (status 'cancelada') durante la tanda; el loop corta
  handedOff: boolean;           // true = se cortó por tiempo → queda 'pausada'/'auto_resume' y la sigue el cron; el navegador deja de manejarla
};

export type SendError = { error: string; status: number };

// Lo que define a quién le llega una campaña (subconjunto de la fila de campaigns).
export type AudienceSpec = {
  recipient_ids?: unknown;
  sender_number_ids?: unknown;
  target_number_ids?: unknown;
  target_number_id?: string | null;
  target_filter?: string | null;
  target_scope?: unknown;
  exclude_campaign_ids?: unknown;
  send_limit?: number | string | null;
};

export type Audience = {
  contacts: any[];            // a quién le llega (sin descontar los ya intentados)
  matched: any[];             // categoría × alcance, antes de las exclusiones
  senderNumberIds: string[];
  excluded: {
    optedOut: number;         // "no molestar"
    yaContactados: number;    // los de las campañas anteriores a excluir
    porLimite: number;        // los que corta send_limit
    fueraDeLinea: number;     // elegidos a mano que no son de la línea (solo_lineas)
  };
};

// Destinatarios de una campaña. SOLO LEE: la usan el envío (runCampaignBatch) y la
// cantidad que muestra el asistente (/api/campaigns/audience), para que el número
// que ve el operador salga de la misma regla que lo que se manda. `onFail` le dice
// al envío cómo dejar la campaña si no se pudo resolver.
export async function resolveAudience(
  campaign: AudienceSpec, tenantId: string,
): Promise<Audience | { error: string; onFail: 'borrador' | 'pausa' }> {
  // ── Línea(s) EMISORA(s) de la campaña ───────────────────────────────────────
  // Vacío = modo legacy: cada contacto recibe por SU línea habitual, que es como
  // se comportaban todas las campañas antes de separar emisor y filtro.
  const senderNumberIds: string[] = Array.isArray(campaign.sender_number_ids)
    ? campaign.sender_number_ids.filter((x: unknown): x is string => typeof x === 'string')
    : [];

  // Selección individual (por id) tiene prioridad sobre el filtro por categoría.
  // Se re-valida contra el tenant y se respeta `blocked`.
  const explicitIds: string[] = Array.isArray(campaign.recipient_ids)
    ? campaign.recipient_ids.filter((x: unknown) => typeof x === 'string')
    : [];
  let contacts: any[];
  let optedOut = 0, yaContactados = 0, fueraDeLinea = 0;
  if (explicitIds.length > 0) {
    // Chunkeamos el `.in('id')` (URL-safety) y NO tragamos el error: antes
    // `const { data } = ...` devolvía [] ante un 414 → "0 enviados" en silencio.
    contacts = [];
    for (const slice of chunk(explicitIds, IN_CHUNK)) {
      const { data, error } = await supabaseAdmin
        .from('contacts')
        .select('id, phone, name, whatsapp_number_id')
        .eq('tenant_id', tenantId)
        .in('id', slice)
        .neq('blocked', true)
        .not('phone', 'is', null); // Telegram, ver resolveContacts
      if (error) {
        return { error: `Error resolviendo destinatarios: ${error.message}`, onFail: 'borrador' };
      }
      contacts.push(...(data ?? []));
    }
    // Con alcance estricto, lo elegido a mano también tiene que ser de la línea.
    if (campaign.target_scope === 'solo_lineas') {
      const before = contacts.length;
      contacts = contacts.filter((c: any) => c.whatsapp_number_id && senderNumberIds.includes(c.whatsapp_number_id));
      fueraDeLinea = before - contacts.length;
    }
  } else {
    // Filtro de línea LEGACY (campañas anteriores a separar emisor y filtro). Se
    // aplica estricto y solo cuando NO hay emisoras: así una campaña vieja que el
    // cron reanude resuelve exactamente el mismo universo que antes.
    const legacyIds: string[] = Array.isArray(campaign.target_number_ids) && campaign.target_number_ids.length > 0
      ? campaign.target_number_ids.filter((x: unknown): x is string => typeof x === 'string')
      : (campaign.target_number_id ? [campaign.target_number_id] : []);
    const filtro = campaign.target_filter ?? 'todos';
    const scope  = normalizeScope(campaign.target_scope, filtro);
    const resolved = await resolveContacts(filtro, tenantId, scope, senderNumberIds, legacyIds);
    if ('error' in resolved) {
      return { error: `Error resolviendo destinatarios: ${resolved.error}`, onFail: 'pausa' };
    }
    contacts = resolved.rows;
  }
  const matched = contacts;

  // "No molestar" (contact_optouts): se sacan de TODA campaña, por teléfono, en los
  // dos caminos (selección manual y filtro). Va antes del target_total para que el
  // universo persistido ya no los cuente. Un fallo real de la query corta la tanda:
  // seguir sin el filtro mandaría a gente que pidió que no la molesten.
  {
    const opt = await loadOptedOutPhones(tenantId);
    if ('error' in opt) {
      return { error: `Error leyendo la lista de "no molestar": ${opt.error}`, onFail: 'pausa' };
    }
    if (opt.phones.size > 0) contacts = contacts.filter((c: any) => !opt.phones.has(phoneKey(c.phone)));
    optedOut = matched.length - contacts.length;

    // Marca interna de números inválidos eliminados (no es "no molestar", no se
    // muestra en ningún lado): red de seguridad por si el número volvió a entrar.
    const sup = await loadSuppressedPhones(tenantId);
    if ('error' in sup) {
      return { error: `Error leyendo la marca interna de números inválidos: ${sup.error}`, onFail: 'pausa' };
    }
    if (sup.phones.size > 0) contacts = contacts.filter((c: any) => !sup.phones.has(phoneKey(c.phone)));
  }

  // Exclusión inteligente: no reenviar a contactos ya contactados por las
  // campañas seleccionadas. Se re-validan los ids contra el tenant.
  // Paginado: sin esto, de campañas anteriores con más de 1.000 envíos solo se
  // excluían los primeros 1.000 y al resto se le volvía a mandar. Un error ahora
  // pausa (antes se tragaba y se enviaba sin excluir).
  const excludeIds: string[] = Array.isArray(campaign.exclude_campaign_ids) ? campaign.exclude_campaign_ids : [];
  if (excludeIds.length > 0) {
    const { data: ownCampaigns, error: ownErr } = await supabaseAdmin
      .from('campaigns').select('id').eq('tenant_id', tenantId).in('id', excludeIds);
    const validIds = (ownCampaigns ?? []).map((c: any) => c.id);
    const prev = ownErr
      ? { error: ownErr.message }
      : validIds.length === 0
      ? { rows: [] }
      : await fetchAllPages<{ contact_id: string }>((from, to) => supabaseAdmin
          .from('campaign_recipients').select('contact_id').in('campaign_id', validIds)
          .order('id', { ascending: true }).range(from, to));
    if ('error' in prev) {
      return { error: `Error leyendo las campañas a excluir: ${prev.error}`, onFail: 'pausa' };
    }
    const alreadySent = new Set(prev.rows.map((r) => r.contact_id));
    const before = contacts.length;
    contacts = contacts.filter((c: any) => !alreadySent.has(c.id));
    yaContactados = before - contacts.length;
  }

  // Orden estable (por id) para que el slice de send_limit y la reanudación sean
  // deterministas entre llamadas: el `.in()` y los joins no garantizan orden.
  contacts.sort((a: any, b: any) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  // send_limit acota el universo TOTAL de la campaña (estable entre llamadas de resume).
  const sendLimit = campaign.send_limit ? Number(campaign.send_limit) : null;
  const sinLimite = contacts.length;
  if (sendLimit) contacts = contacts.slice(0, sendLimit);

  return {
    contacts, matched, senderNumberIds,
    excluded: { optedOut, yaContactados, porLimite: sinLimite - contacts.length, fueraDeLinea },
  };
}

// Contactos a los que YA se intentó en esta campaña (éxito o fallo).
export async function loadAttempted(campaignId: string): Promise<{ ids: Set<string> } | { error: string }> {
  const prevDone = await fetchAllPages<{ contact_id: string }>((from, to) => supabaseAdmin
    .from('campaign_recipients').select('contact_id').eq('campaign_id', campaignId)
    .order('id', { ascending: true }).range(from, to));
  return 'error' in prevDone ? prevDone : { ids: new Set(prevDone.rows.map((r) => r.contact_id)) };
}

export const REMOVED_LINE_PUSH = (name: string) => ({
  title: 'IRIS · Campaña detenida',
  body:  `"${name}" se detuvo porque se eliminó una de sus líneas. Editala y elegí otra para relanzarla.`,
  url:   '/campanas', kind: 'conversation' as const,
});

// No arrancó porque borraron una de sus líneas. Queda detenida: se relanza a mano.
async function stopForRemovedLine(campaign: any, tenantId: string): Promise<SendResult | SendError> {
  const { error } = await supabaseAdmin.from('campaigns')
    .update({ status: 'cancelada', paused_reason: 'linea_eliminada', paused_at: new Date().toISOString() })
    .eq('id', campaign.id).eq('tenant_id', tenantId);
  if (error) return { error: `No se pudo detener la campaña: ${error.message}`, status: 500 };
  await notifyActiveAgents(tenantId, REMOVED_LINE_PUSH(campaign.name))
    .catch((err) => console.warn('[campaign send] No se pudo avisar por push:', err));
  const total = Number(campaign.target_total) || 0, sentTotal = Number(campaign.sent_count) || 0;
  return {
    ok: true, done: false, paused: true, reason: 'linea_eliminada', sent: 0, sentTotal, attemptedTotal: sentTotal,
    total, remaining: Math.max(0, total - sentTotal), usedToday: null, cap: null, rampLimit: null, rampUsedToday: null,
    cancelled: true, handedOff: false,
  };
}

// Corre UNA tanda de envío de la campaña (acotada por tiempo o por el techo diario).
// opts.notifyOnPause: enviar push al pausar por el techo (true en el lanzamiento
//   interactivo; false desde el cron, para no re-notificar en cada reintento).
// El corte por TIEMPO (presupuesto de tanda) SIEMPRE deja la campaña 'pausada' con
// reason 'auto_resume', tanto en el camino interactivo como en el del cron: así el
// cron la retoma en la próxima corrida y NUNCA queda huérfana en 'enviando' (antes,
// el camino interactivo la dejaba 'enviando' esperando al navegador → si se cerraba
// la pestaña, no la retomaba nadie porque el cron solo levanta 'pausada'). El
// resultado marca handedOff=true para que el loop del navegador ceda el control al
// cron (y no maneje la misma campaña en paralelo → evita doble envío).
export async function runCampaignBatch(
  campaignId: string,
  tenantId: string,
  opts: { notifyOnPause?: boolean } = {},
): Promise<SendResult | SendError> {
  const { data: campaign, error: cErr } = await supabaseAdmin
    .from('campaigns').select('*').eq('id', campaignId).eq('tenant_id', tenantId).single();

  if (cErr || !campaign) return { error: 'Campaña no encontrada', status: 404 };
  if (campaign.status === 'completada') return { error: 'La campaña ya fue enviada', status: 409 };
  // Detenida por el operador: no arrancamos ni la revivimos a 'enviando'.
  if (campaign.status === 'cancelada') return { error: 'La campaña fue detenida', status: 409 };

  // Si borraron una de sus líneas no sale nada: resolveCreds caería a la principal.
  try {
    if ((await missingLines(tenantId, campaignLineIds(campaign))).length > 0) {
      return await stopForRemovedLine(campaign, tenantId);
    }
  } catch (err: any) {
    if (campaign.status !== 'borrador') await pauseForRetry(campaignId, tenantId);
    return { error: err?.message ?? 'No se pudieron leer las líneas', status: 500 };
  }

  await supabaseAdmin.from('campaigns')
    .update({ status: 'enviando', paused_reason: null, paused_at: null })
    .eq('id', campaignId).eq('tenant_id', tenantId);

  // Destinatarios: la MISMA función que usa el asistente para mostrar la cantidad.
  const audience = await resolveAudience(campaign, tenantId);
  if ('error' in audience) {
    if (audience.onFail === 'borrador') {
      // Revertimos a 'borrador' para poder reintentar y devolvemos el error real.
      await supabaseAdmin.from('campaigns').update({ status: 'borrador' }).eq('id', campaignId).eq('tenant_id', tenantId);
    } else {
      // Queda pausada y la retoma el cron.
      await pauseForRetry(campaignId, tenantId);
    }
    return { error: audience.error, status: 500 };
  }
  const { senderNumberIds } = audience;
  let contacts: any[] = audience.contacts;
  const totalTarget = contacts.length;

  // Universo objetivo persistido (supabase-campaign-target-total.sql): es el
  // denominador del progreso TOTAL en la tarjeta ("X de Y de toda la campaña").
  // Se calcula acá y en ningún otro lado, así que sin guardarlo la UI no tiene con
  // qué comparar. Se escribe en CADA tanda con el valor recalculado: si el filtro
  // sumó contactos nuevos entre días, el total se corrige solo. Va ANTES del loop
  // —no en el cierre de la tanda— para que sobreviva a un kill de Vercel a mitad de
  // camino. Best-effort: si la columna no está migrada, seguimos igual (la UI cae a
  // mostrar solo el acumulado).
  if (Number(campaign.target_total) !== totalTarget) {
    const { error: ttErr } = await supabaseAdmin
      .from('campaigns').update({ target_total: totalTarget })
      .eq('id', campaignId).eq('tenant_id', tenantId);
    if (ttErr) console.warn('[campaign send] No se pudo guardar target_total (¿columna migrada?):', ttErr.message);
  }

  // ── Reanudación: saltear a quienes YA se intentó en ESTA campaña ──────────────
  // campaign_recipients registra cada intento (éxito o fallo, ver más abajo). Tras un
  // corte por presupuesto de tiempo, filtramos esos: no reenviamos y el avance es
  // monótono (garantiza que el loop termine aunque un contacto falle siempre).
  // Paginado y estricto: con más de 1.000 intentados, leer solo 1.000 hacía que se
  // le REENVIARA al resto; y un error tragado (data = null) reenviaba a todos. Si
  // no se puede leer el progreso, se pausa y lo retoma el cron.
  let attemptedBefore = 0;
  {
    const prevDone = await loadAttempted(campaignId);
    if ('error' in prevDone) {
      await pauseForRetry(campaignId, tenantId);
      return { error: `Error leyendo el progreso de la campaña: ${prevDone.error}`, status: 500 };
    }
    const attempted = prevDone.ids;
    attemptedBefore = attempted.size;
    contacts = contacts.filter((c: any) => !attempted.has(c.id));
  }

  const isTemplate = campaign.type === 'template_meta';
  const vars: string[] = Array.isArray(campaign.template_variables) ? campaign.template_variables : [];

  // Botones de respuesta rápida + cuerpo de la plantilla (viven en whatsapp_templates).
  // El body se usa para persistir el texto renderizado del mensaje en la conversación.
  let buttons: string[] = [];
  let templateBody: string | null = null;
  if (isTemplate && campaign.template_name) {
    // El mismo nombre puede existir en varias cuentas (misma name, distinto waba_id)
    // por "Copiar a…". Keyeamos por idioma y tomamos UNA fila con limit(1): así la
    // query nunca rompe (maybeSingle tiraría con >1 fila). Los botones/preview salen
    // de esa fila; para una campaña de una sola WABA (lo normal) es la correcta.
    const { data: tplRows } = await supabaseAdmin
      .from('whatsapp_templates')
      .select('buttons, body')
      .eq('tenant_id', tenantId)
      .eq('name', campaign.template_name)
      .eq('language', campaign.template_language ?? 'es')
      .limit(1);
    const tpl = tplRows?.[0];
    if (Array.isArray(tpl?.buttons)) buttons = tpl!.buttons;
    if (typeof tpl?.body === 'string') templateBody = tpl!.body;
  }

  // ── Config de ritmo de envío (con defaults seguros si faltan columnas) ───────
  const intervalMin = Math.max(0, Number(campaign.interval_min_sec ?? 1) || 0);
  const intervalMax = Math.max(intervalMin, Number(campaign.interval_max_sec ?? 3) || 0);
  const pauseEvery  = Math.max(0, Number(campaign.pause_every ?? 0) || 0);
  const pauseSecs   = Math.max(0, Number(campaign.pause_seconds ?? 0) || 0);

  // ── Techo diario de Meta (pacing) ────────────────────────────────────────────
  // daily_cap = techo ABSOLUTO elegido en el wizard (margen % × límite real). null =
  // sin tope (feature off / ilimitado / ilegible): se envía como antes. La cuenta
  // "usado" es de destinatarios únicos del TENANT en la ventana móvil de 24h (todas
  // las líneas), porque el límite de Meta es compartido por el portfolio.
  const cap = campaign.daily_cap != null ? Number(campaign.daily_cap) : null;
  const sinceISO = () => new Date(Date.now() - WINDOW_MS).toISOString();
  let usedBaseline = cap != null ? await tenantUsageSince(tenantId, sinceISO()) : 0;

  // ── Ventana horaria (pacing por horario, hora AR) ────────────────────────────
  // Fuera de [window_start_min, window_end_min) se pausa con 'fuera_de_horario'.
  // null/ inválida = sin restricción. Se chequea en cada iteración (barato) para
  // atrapar el cruce del borde de la ventana a mitad de tanda.
  const winStart = campaign.window_start_min != null ? Number(campaign.window_start_min) : null;
  const winEnd   = campaign.window_end_min   != null ? Number(campaign.window_end_min)   : null;

  // ── Cronograma escalonado (ramp-up, pacing por-campaña-por-día calendario AR) ──
  // Capa que se COMBINA con el techo de Meta: el límite efectivo del día es
  // min(rampLimit, cap). ramp_schedule/ramp_anchor null → sin ramp (se ignora esta
  // compuerta). El conteo es por-campaña en el día calendario AR: baseline de la DB
  // + los intentos de esta tanda (que ocurren hoy). Se lee una vez al inicio: las
  // tandas corren dentro de la ventana horaria (lejos de medianoche), no cruzan el
  // borde del día. Al reabrir un día nuevo el baseline arranca en 0 y el cron retoma.
  const rampSchedule: number[] = Array.isArray(campaign.ramp_schedule)
    ? campaign.ramp_schedule.map((n: any) => Number(n)).filter((n: number) => Number.isFinite(n))
    : [];
  const rampAnchor: string | null = campaign.ramp_anchor ? String(campaign.ramp_anchor) : null;
  const rampLimit = rampLimitToday(rampSchedule, rampAnchor);
  const rampUsedBaseline = rampLimit != null ? await campaignSentSince(campaignId, startOfArDayISO()) : 0;

  // El intervalo lo fija el usuario, así que el tope real del lote es por TIEMPO,
  // no por cantidad. Cortamos antes de maxDuration y se reanuda.
  const startedAt = Date.now();
  let sent = 0;                        // éxitos de ESTA tanda
  const attemptedIds: string[] = [];   // intentados (éxito o fallo) de ESTA tanda
  let timedOut = false;
  let pauseReason: SendResult['reason'] = null;

  for (let i = 0; i < contacts.length; i++) {
    const contact = contacts[i];
    if (Date.now() - startedAt > TIME_BUDGET_MS) { timedOut = true; break; }

    // 1) Compuerta de HORARIO (primero: en el caso combinado, el banner
    //    'fuera_de_horario' con "retoma a las HH:MM" es el más accionable).
    if (!withinWindow(winStart, winEnd)) { pauseReason = 'fuera_de_horario'; break; }

    // 2) Compuerta del RAMP-UP (ritmo por-campaña en el día calendario AR). Se pausa
    //    con 'cupo_diario' y retoma sola a la medianoche AR siguiente (el cron
    //    recomputa el conteo del nuevo día). Va antes que el techo de Meta: el ramp
    //    (20–50/día) es mucho más bajo, así que es el que realmente frena, y su
    //    banner "retoma mañana" es el accionable. usado = baseline + intentos de
    //    esta tanda (todos de hoy; el baseline de la DB no los incluye aún).
    if (rampLimit != null && rampUsedBaseline + attemptedIds.length >= rampLimit) {
      pauseReason = 'cupo_diario'; break;
    }

    // 3) Compuerta del TECHO diario de Meta. usado = baseline + intentos de esta
    //    tanda. Los intentos de esta tanda se insertan en campaign_recipients recién
    //    al final, así que el baseline (que sale de la DB) NO los incluye: sumar
    //    attemptedIds.length es exacto. Cada USAGE_RECHECK_EVERY refrescamos el
    //    baseline para atrapar envíos concurrentes de OTRAS campañas/líneas contra
    //    el techo compartido de Meta (esos sí ya están commiteados en la DB).
    if (cap != null) {
      if (attemptedIds.length > 0 && attemptedIds.length % USAGE_RECHECK_EVERY === 0) {
        usedBaseline = await tenantUsageSince(tenantId, sinceISO());
      }
      if (usedBaseline + attemptedIds.length >= cap) { pauseReason = 'daily_limit'; break; }
    }

    // Número EMISOR de este mensaje:
    //   · sin emisoras elegidas (legacy) → la línea habitual del contacto; sin
    //     línea asignada, resolveCreds cae al default del tenant.
    //   · el contacto ya venía por una de las emisoras → esa misma, para no
    //     cambiarle el número que conoce.
    //   · si no (otra línea, o suelto) → la primera emisora elegida.
    const senderId = senderNumberIds.length === 0
      ? contact.whatsapp_number_id
      : (contact.whatsapp_number_id && senderNumberIds.includes(contact.whatsapp_number_id)
          ? contact.whatsapp_number_id
          : senderNumberIds[0]);

    // 4) ¿La línea sigue existiendo? Pueden borrarla con la tanda corriendo, y
    //    resolveCreds mandaría por la principal sin avisar.
    if (senderId) {
      try {
        if ((await missingLines(tenantId, [senderId])).length > 0) { pauseReason = 'linea_eliminada'; break; }
      } catch (err) {
        console.error('[campaign send]', (err as Error).message);
        timedOut = true; break; // no se pudo comprobar: la retoma el cron
      }
    }

    try {
      const resolvedVars = vars.map((v: string) =>
        v.trim().toLowerCase() === '{{nombre}}' ? (contact.name ?? contact.phone) : v
      );

      let wamid: string | null = null;
      if (isTemplate) {
        wamid = await sendWhatsAppTemplate(
          contact.phone,
          campaign.template_name,
          campaign.template_language ?? 'es',
          resolvedVars,
          undefined,
          tenantId,
          senderId,
          buttons,
        );
      } else {
        await sendWhatsAppText(contact.phone, campaign.message, tenantId, senderId);
      }

      // Persistimos el texto REAL renderizado (lo que ve el panel). Si no tenemos el
      // body de la plantilla (borrada / consulta falló), caemos al placeholder de antes
      // para no guardar un mensaje vacío. El texto libre va tal cual.
      const msgContent = isTemplate
        ? (templateBody
            ? renderTemplateBody(templateBody, resolvedVars)
            : `[Template: ${campaign.template_name}]${resolvedVars.length ? ` (${resolvedVars.join(', ')})` : ''}`)
        : campaign.message;

      await insertMessage({
        contact_id: contact.id,
        role:       'human',
        content:    msgContent,
        tenant_id:  tenantId,
        // Guardamos el wamid en la fila del mensaje (no solo en
        // campaign_message_status) para que las reacciones entrantes del cliente
        // matcheen esta burbuja: el handler de reacción hace
        // UPDATE messages SET reaction WHERE whatsapp_message_id = <wamid>.
        // Para envíos de texto wamid es null (igual que antes).
        whatsapp_message_id: wamid,
      });

      // Registrar el envío para trackear ticks y respuestas de botón por wamid.
      if (isTemplate && wamid) {
        const { error: cmsErr } = await supabaseAdmin.from('campaign_message_status').insert({
          campaign_id: campaignId,
          contact_id:  contact.id,
          // Teléfono al momento del envío: sobrevive al borrado del contacto
          // (contact_id pasa a NULL por la FK ON DELETE SET NULL) y es la clave del
          // "no molestar".
          phone:       contact.phone ?? null,
          tenant_id:   tenantId,
          wamid,
          status:      'sent',
        });
        if (cmsErr) console.warn('[campaign send] No se registró campaign_message_status (¿tabla?):', cmsErr.message);
      }

      sent++;
    } catch (err: any) {
      console.error(`[campaign send] Falló envío a ${contact.phone}`);

      // Fallo SINCRÓNICO: Meta rechazó la llamada al enviar (sin wamid), p.ej.
      // pago/elegibilidad de la cuenta (131042), token vencido (190) o parámetro
      // inválido (100). Antes esto quedaba SOLO en el log → invisible en las
      // estadísticas de la campaña (ni fila cms, ni failed_count). Ahora lo dejamos
      // registrado como un fallo más: fila campaign_message_status status='failed'
      // con el código/razón de Meta + failed_count++. Sin wamid, así que ningún
      // webhook de status lo va a pisar ni doble-contar. Solo para plantillas (las
      // campañas de texto no trackean cms). Best-effort: nunca corta el loop.
      if (isTemplate) {
        const me       = err?.response?.data?.error;
        const errCode  = me?.code != null ? Number(me.code) : null;
        const errTitle = (me?.type ?? null) as string | null;
        const errMsg   = (me?.error_data?.details ?? me?.message ?? err?.message ?? null) as string | null;
        const baseRow  = { campaign_id: campaignId, contact_id: contact.id, phone: contact.phone ?? null, tenant_id: tenantId, wamid: null, status: 'failed' as const };
        try {
          let registered = false;
          const { error: cmsErr } = await supabaseAdmin
            .from('campaign_message_status')
            .insert({ ...baseRow, error_code: errCode, error_title: errTitle, error_message: errMsg });
          if (!cmsErr) registered = true;
          else {
            // ¿columnas error_* sin migrar? reintento sin ellas: el fallo igual se cuenta.
            const { error: cmsErr2 } = await supabaseAdmin.from('campaign_message_status').insert(baseRow);
            if (!cmsErr2) registered = true;
            else console.warn('[campaign send] No se registró el fallo sincrónico en campaign_message_status:', cmsErr2.message);
          }
          if (registered) {
            const { error: incErr } = await supabaseAdmin.rpc('increment_campaign_counter', { cid: campaignId, col: 'failed_count' });
            if (incErr) console.warn('[campaign send] increment_campaign_counter failed_count (fallo sincrónico) falló:', incErr.message);
          }
        } catch (e2) {
          console.warn('[campaign send] Excepción registrando el fallo sincrónico (ignorada):', e2);
        }
      }
    }

    // Registramos el intento (éxito o fallo) para reanudar sin reenviar y garantizar
    // que el progreso avance aunque un contacto falle siempre.
    attemptedIds.push(contact.id);

    // Registrar el destinatario YA (no al final de la tanda): si la función muere a
    // mitad —p.ej. Vercel la mata al llegar a maxDuration—, los que ya se mandaron
    // quedan igual en campaign_recipients, así la reanudación NO se los reenvía (evita
    // doble envío). Antes se insertaban todos juntos al final: una tanda cortada por un
    // kill duro perdía ese registro y esos contactos recibían el mensaje dos veces.
    // Best-effort: si la tabla no existe, seguimos (el resto del flujo no depende de ella).
    {
      const { error: recErr } = await supabaseAdmin
        .from('campaign_recipients')
        .insert({ campaign_id: campaignId, contact_id: contact.id });
      if (recErr) console.warn('[campaign send] No se registró destinatario (¿tabla campaign_recipients?):', recErr.message);
    }

    // Pausa entre mensajes, SOLO si quedan más por mandar. Antes de dormir chequeamos
    // que la espera entre a tiempo dentro del presupuesto de la tanda: si el próximo
    // sleep cruzaría TIME_BUDGET_MS, cortamos acá sin dormir. Clave con intervalos
    // grandes (decenas de segundos): el chequeo de tiempo del tope del loop corre
    // ANTES del sleep, así que sin esto un sleep de 45–90s podía empujar la función más
    // allá de maxDuration (300s) y hacer que Vercel la matara DURANTE el sleep, dejando
    // la tanda huérfana en 'enviando' (nunca llegaba al cierre de estado de abajo).
    const moreToGo = i < contacts.length - 1;
    if (moreToGo) {
      const isPause = pauseEvery > 0 && pauseSecs > 0 && sent > 0 && sent % pauseEvery === 0;
      const sleepMs = isPause
        ? pauseSecs * 1000
        : (intervalMin + Math.random() * (intervalMax - intervalMin)) * 1000;
      if (Date.now() - startedAt + sleepMs > TIME_BUDGET_MS) { timedOut = true; break; }
      await sleep(sleepMs);
    }
  }

  const attemptedTotal = attemptedBefore + attemptedIds.length;   // intentos acumulados
  const sentTotal = (Number(campaign.sent_count) || 0) + sent;    // éxitos acumulados
  // done: sin cortes (ni tiempo ni pausa) Y sin más destinatarios pendientes.
  const done = !timedOut && !pauseReason;

  // Estado resultante:
  //  - pausada por techo de Meta u horario → 'pausada' con su reason (banner + push;
  //    el cron la retoma cuando se cumplan las compuertas: cupo y/o ventana horaria).
  //  - terminada                           → 'completada'.
  //  - cortada por TIEMPO (interactivo o cron) → 'pausada'/'auto_resume': continuación
  //    silenciosa que el cron retoma en la próxima corrida. NUNCA queda en 'enviando'
  //    (evita el estado huérfano si se cierra la pestaña).
  let newStatus: string;
  let newReason: string | null;
  if (pauseReason === 'linea_eliminada') { newStatus = 'cancelada'; newReason = pauseReason; }
  else if (pauseReason)  { newStatus = 'pausada';    newReason = pauseReason; }
  else if (done)    { newStatus = 'completada'; newReason = null; }
  else              { newStatus = 'pausada';    newReason = 'auto_resume'; }

  // Anti-carrera "Detener": el operador pudo tocar Detener MIENTRAS corría esta tanda.
  // Re-leemos el estado antes de escribir; si quedó 'cancelada', la respetamos —
  // solo persistimos el progreso (sent_count) y NO la revivimos a enviando/pausada.
  const { data: fresh } = await supabaseAdmin
    .from('campaigns').select('status').eq('id', campaignId).eq('tenant_id', tenantId).single();
  const wasCancelled = fresh?.status === 'cancelada';

  if (wasCancelled) {
    await supabaseAdmin.from('campaigns')
      .update({ sent_count: sentTotal })
      .eq('id', campaignId).eq('tenant_id', tenantId);
  } else {
    const isPaused = newStatus !== 'completada';
    await supabaseAdmin
      .from('campaigns')
      .update({
        status:        newStatus,
        sent_count:    sentTotal,
        paused_reason: newReason,
        paused_at:     isPaused ? new Date().toISOString() : null,
      })
      .eq('id', campaignId).eq('tenant_id', tenantId);
  }

  // La línea se borró en plena tanda: se avisa siempre, también desde el cron.
  if (pauseReason === 'linea_eliminada' && !wasCancelled) {
    await notifyActiveAgents(tenantId, REMOVED_LINE_PUSH(campaign.name))
      .catch((err) => console.warn('[campaign send] No se pudo avisar por push:', err));
  }

  // Aviso por push al pausar (banner lo maneja la pantalla por estado). Solo en el
  // lanzamiento interactivo; el cron no re-notifica en cada reintento. Si se detuvo
  // en el medio, no avisamos de una "pausa" que ya no aplica.
  if (pauseReason && pauseReason !== 'linea_eliminada' && opts.notifyOnPause && !wasCancelled) {
    const hhmm = (m: number) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
    const body =
      pauseReason === 'fuera_de_horario'
        ? `"${campaign.name}" quedó fuera del horario configurado${winStart != null ? ` — retoma a las ${hhmm(winStart)}` : ''}.`
        : pauseReason === 'cupo_diario'
          ? `"${campaign.name}" alcanzó su límite diario del cronograma${rampLimit != null ? ` (${rampLimit}/día)` : ''}. Retoma automáticamente mañana.`
          : `"${campaign.name}" alcanzó el límite diario de Meta. Retoma automáticamente cuando se libere cupo.`;
    try {
      await notifyActiveAgents(tenantId, { title: 'IRIS · Campaña pausada', body, url: '/campanas', kind: 'conversation' });
    } catch (err) {
      console.warn('[campaign send] No se pudo notificar la pausa por push:', err);
    }
  }

  const usedToday = cap != null ? usedBaseline + attemptedIds.length : null;
  return {
    ok: true,
    done,
    paused: !!pauseReason,
    reason: pauseReason,
    sent,
    sentTotal,
    attemptedTotal,
    total: totalTarget,
    remaining: Math.max(0, totalTarget - attemptedTotal),
    usedToday,
    cap,
    rampLimit,
    rampUsedToday: rampLimit != null ? rampUsedBaseline + attemptedIds.length : null,
    cancelled: wasCancelled || pauseReason === 'linea_eliminada',
    // Cortada por tiempo (no cancelada, no pausa por límite): quedó 'pausada'/'auto_resume'
    // y la sigue el cron → el navegador debe soltar el control (no manejarla en paralelo).
    handedOff: !wasCancelled && timedOut && !pauseReason,
  };
}
