import axios from 'axios';
import { supabaseAdmin } from '../db';
import { readWaSecret } from './wa-secrets';

const BASE_URL = 'https://graph.facebook.com/v21.0';

// Credenciales de WhatsApp de una línea, SIEMPRE las suyas (token + phone_id de la
// misma fila). No hay credenciales globales de respaldo: una línea sin token propio
// falla con un error claro en vez de salir con la identidad de otra cuenta.
//  1. numberId → el número de ESA conversación.
//  2. tenantId → número default activo del tenant (contacto sin línea, o la línea
//     se borró mientras tanto).
export async function resolveCreds(tenantId?: string, numberId?: string | null): Promise<{ token: string; phoneId: string }> {
  const COLS = 'id, label, phone_number_id, access_token_enc';

  if (numberId) {
    const { data, error } = await supabaseAdmin
      .from('whatsapp_numbers').select(COLS).eq('id', numberId).maybeSingle();
    if (error) throw new Error(`No se pudo leer la línea de WhatsApp: ${error.message}`);
    if (data?.phone_number_id) return credsOf(data);
  }

  if (tenantId) {
    const { data, error } = await supabaseAdmin
      .from('whatsapp_numbers').select(COLS)
      .eq('tenant_id', tenantId).eq('is_default', true).eq('active', true).maybeSingle();
    if (error) throw new Error(`No se pudo leer la línea de WhatsApp: ${error.message}`);
    if (data?.phone_number_id) return credsOf(data);
  }

  throw new Error('No hay una línea de WhatsApp activa para enviar. Cargala en Clientes → Números.');
}

// readWaSecret TIRA si el token está cifrado y no abre; null = nunca se cargó.
function credsOf(line: { id: string; label: string | null; phone_number_id: string; access_token_enc: string | null }) {
  const token = readWaSecret(line.access_token_enc, 'access_token', line.id);
  if (!token) throw new Error(`La línea "${line.label ?? line.phone_number_id}" no tiene token propio. Cargalo en Clientes → Números.`);
  return { token, phoneId: line.phone_number_id };
}

// ── Límite diario de mensajería (messaging limit tier) ───────────────────────
// El límite de Meta es por PORTFOLIO de negocio, compartido por todas las líneas,
// y se cuenta como destinatarios ÚNICOS en una ventana móvil de 24h. Leerlo desde
// UNA línea cualquiera ya devuelve el techo compartido (no se suman líneas).
//
// Meta DEPRECÓ `messaging_limit_tier` a favor de `whatsapp_business_manager_messaging_limit`;
// pedimos el nuevo y, si falla (deploys/versiones viejas), caemos al viejo.
// Devuelve el string del tier (p.ej. "TIER_1K") y su equivalente numérico (o null
// si es ilimitado o no se pudo leer).

// Mapea el tier de Meta a su número de destinatarios/día. null = ilimitado.
export function tierToNumber(tier: string | null | undefined): number | null {
  if (!tier) return null;
  const t = String(tier).toUpperCase();
  if (t.includes('UNLIMITED')) return null;
  const known: Record<string, number> = {
    TIER_50: 50, TIER_250: 250, TIER_500: 500, TIER_1K: 1000,
    TIER_2K: 2000, TIER_10K: 10000, TIER_100K: 100000,
  };
  if (known[t] != null) return known[t];
  // Fallback: parsear TIER_<n>[K] para tiers que Meta agregue en el futuro.
  const m = t.match(/TIER_(\d+)(K)?/);
  if (m) return Number(m[1]) * (m[2] ? 1000 : 1);
  return null;
}

export async function getMessagingLimit(
  tenantId?: string,
  numberId?: string | null,
): Promise<{ tier: string | null; limit: number | null }> {
  // Sin línea o sin token no hay techo que leer: null, como cuando Meta no responde.
  let creds: { token: string; phoneId: string };
  try {
    creds = await resolveCreds(tenantId, numberId);
  } catch (err) {
    console.warn('[getMessagingLimit]', (err as Error)?.message ?? err);
    return { tier: null, limit: null };
  }
  const { token, phoneId } = creds;
  const headers = { Authorization: `Bearer ${token}` };

  async function read(field: string): Promise<string | null> {
    const { data } = await axios.get(`${BASE_URL}/${phoneId}?fields=${field}`, { headers });
    return (data?.[field] as string | undefined) ?? null;
  }

  try {
    const tier = await read('whatsapp_business_manager_messaging_limit');
    return { tier, limit: tierToNumber(tier) };
  } catch (errNew) {
    // El campo nuevo puede no existir en cuentas/versiones viejas: probamos el viejo.
    try {
      const tier = await read('messaging_limit_tier');
      return { tier, limit: tierToNumber(tier) };
    } catch (errOld) {
      logApiError('getMessagingLimit', errOld);
      return { tier: null, limit: null };
    }
  }
}

function logApiError(context: string, err: any) {
  const status = err?.response?.status;
  const data   = err?.response?.data;
  const msg    = err?.message;
  console.error(
    `[${context}] Error API Facebook: status=${status}`,
    data ? JSON.stringify(data) : msg,
  );
}

// ── Retry ante errores transitorios de Meta ───────────────────────────────────
// Meta a veces responde 500 OAuthException con code 1/2 e is_transient:true
// ("Please retry your request later"): el mismo envío suele funcionar segundos
// después. Errores permanentes (token inválido, ventana de 24h, número
// bloqueado) cortan al primer intento.

const RETRY_DELAYS_MS = [2000, 5000];

function isTransientMetaError(err: any): boolean {
  const status = err?.response?.status;
  const e      = err?.response?.data?.error;
  return e?.is_transient === true || e?.code === 1 || e?.code === 2 || status === 500;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Hasta 3 intentos en total (esperas de 2s y 5s). Corre dentro del webhook en
// Vercel: el peor caso suma ~7s de espera, dentro del tiempo de ejecución de
// la función — NO alargar estas esperas sin revisar ese límite.
export async function withTransientRetry<T>(context: string, fn: () => Promise<T>): Promise<T> {
  const attempts = RETRY_DELAYS_MS.length + 1;
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (err: any) {
      if (!isTransientMetaError(err) || i >= RETRY_DELAYS_MS.length) throw err;
      const delay = RETRY_DELAYS_MS[i];
      const meta  = err?.response?.data?.error;
      console.warn(
        `[retry] ${context}: error transitorio de Meta (status=${err?.response?.status ?? '?'} code=${meta?.code ?? '?'}) — intento ${i + 2}/${attempts} en ${delay / 1000}s`,
      );
      await sleep(delay);
    }
  }
}

// Texto con un botón que abre un link (interactive cta_url). Solo con la ventana de 24 h
// abierta. Límites de Meta: 1.024 caracteres de texto y 20 el botón. Devuelve el wamid.
export async function sendWhatsAppLinkButton(
  to: string, msg: { text: string; button: string; url: string }, tenantId?: string, numberId?: string | null,
): Promise<string | null> {
  const { token, phoneId } = await resolveCreds(tenantId, numberId);
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json; charset=utf-8' };
  const interactive = {
    type: 'cta_url', body: { text: msg.text },
    action: { name: 'cta_url', parameters: { display_text: msg.button, url: msg.url } },
  };

  try {
    const res = await withTransientRetry(`sendWhatsAppLinkButton → ${to}`, () =>
      axios.post(`${BASE_URL}/${phoneId}/messages`,
        { messaging_product: 'whatsapp', recipient_type: 'individual', to, type: 'interactive', interactive }, { headers, timeout: 15000 }),
    );
    return res.data?.messages?.[0]?.id ?? null;
  } catch (err: any) {
    logApiError('sendWhatsAppLinkButton', err);
    throw err;
  }
}

// Devuelve el wamid (id del mensaje en WhatsApp) para poder matchear luego los
// webhooks de status (ticks) y reacciones. null si no vino en la respuesta.
export async function sendWhatsAppText(to: string, text: string, tenantId?: string, numberId?: string | null): Promise<string | null> {
  const { token, phoneId } = await resolveCreds(tenantId, numberId);
  const headers     = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json; charset=utf-8' };

  console.log(`[sendWhatsAppText] → ${to}: "${text.slice(0, 60)}"`);

  try {
    const res = await withTransientRetry(`sendWhatsAppText → ${to}`, () =>
      axios.post(
        `${BASE_URL}/${phoneId}/messages`,
        { messaging_product: 'whatsapp', to, type: 'text', text: { body: text } },
        { headers },
      ),
    );
    const wamid = res.data?.messages?.[0]?.id ?? null;
    console.log(`[sendWhatsAppText] ✓ Enviado a ${to} wamid=${wamid}`);
    return wamid;
  } catch (err: any) {
    logApiError('sendWhatsAppText', err);
    throw err;
  }
}

// Devuelve el wamid, igual que sendWhatsAppText: sin él, el webhook de status no
// puede matchear la fila (matchea por whatsapp_message_id) y la imagen se queda
// en un solo tilde para siempre aunque Meta confirme la entrega.
export async function sendWhatsAppImage(to: string, imageUrl: string, caption: string, tenantId?: string, numberId?: string | null): Promise<string | null> {
  const { token, phoneId } = await resolveCreds(tenantId, numberId);
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json; charset=utf-8' };

  try {
    const res = await withTransientRetry(`sendWhatsAppImage → ${to}`, () =>
      axios.post(
        `${BASE_URL}/${phoneId}/messages`,
        { messaging_product: 'whatsapp', to, type: 'image', image: { link: imageUrl, caption } },
        { headers },
      ),
    );
    const wamid = res.data?.messages?.[0]?.id ?? null;
    console.log(`[sendWhatsAppImage] ✓ Enviado a ${to} wamid=${wamid}`);
    return wamid;
  } catch (err: any) {
    logApiError('sendWhatsAppImage', err);
    throw err;
  }
}

export async function sendWhatsAppTemplate(
  to: string,
  templateName: string,
  languageCode: string,
  variables: string[],
  phoneNumberId?: string,
  tenantId?: string,
  numberId?: string | null,
  buttons?: string[],
): Promise<string | null> {
  const creds   = await resolveCreds(tenantId, numberId);
  const token   = creds.token;
  // Un phoneNumberId explícito (ej. plantilla con número dedicado) tiene prioridad
  // sobre el del tenant.
  const phoneId = phoneNumberId ?? creds.phoneId;
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json; charset=utf-8' };

  const body: any = {
    messaging_product: 'whatsapp',
    to,
    type: 'template',
    template: { name: templateName, language: { code: languageCode } },
  };

  const components: any[] = [];

  if (variables.length > 0) {
    components.push({
      type: 'body',
      parameters: variables.map((text) => ({ type: 'text', text })),
    });
  }

  // Botones de respuesta rápida: un componente por botón. El texto no se envía
  // (Meta usa el de la plantilla aprobada); solo importa la cantidad/índice, que
  // debe coincidir con los botones de la plantilla aprobada en Meta.
  if (buttons && buttons.length > 0) {
    buttons.forEach((_text, index) => {
      components.push({
        type: 'button',
        sub_type: 'quick_reply',
        index,
        parameters: [{ type: 'payload', payload: `btn_${index}` }],
      });
    });
  }

  if (components.length > 0) body.template.components = components;

  try {
    // Devolvemos el wamid (como sendWhatsAppText) para poder trackear ticks y
    // respuestas de botón de las campañas. null si no vino en la respuesta.
    const res = await withTransientRetry(`sendWhatsAppTemplate → ${to}`, () =>
      axios.post(`${BASE_URL}/${phoneId}/messages`, body, { headers }),
    );
    return res.data?.messages?.[0]?.id ?? null;
  } catch (err: any) {
    logApiError('sendWhatsAppTemplate', err);
    throw err;
  }
}

// Reacción a un mensaje del cliente (WhatsApp Reactions API).
// emoji = '' quita la reacción. messageId = wamid del mensaje a reaccionar.
export async function sendWhatsAppReaction(to: string, messageId: string, emoji: string, tenantId?: string, numberId?: string | null) {
  const { token, phoneId } = await resolveCreds(tenantId, numberId);
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json; charset=utf-8' };

  try {
    await withTransientRetry(`sendWhatsAppReaction → ${to}`, () =>
      axios.post(
        `${BASE_URL}/${phoneId}/messages`,
        { messaging_product: 'whatsapp', to, type: 'reaction', reaction: { message_id: messageId, emoji } },
        { headers },
      ),
    );
  } catch (err: any) {
    logApiError('sendWhatsAppReaction', err);
    throw err;
  }
}

// Devuelve el wamid por el mismo motivo que sendWhatsAppImage (ticks del CRM).
export async function sendWhatsAppAudio(to: string, audioUrl: string, tenantId?: string, numberId?: string | null): Promise<string | null> {
  const { token, phoneId } = await resolveCreds(tenantId, numberId);
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json; charset=utf-8' };

  const payload = { messaging_product: 'whatsapp', to, type: 'audio', audio: { link: audioUrl } };

  try {
    const res = await withTransientRetry(`sendWhatsAppAudio → ${to}`, () =>
      axios.post(`${BASE_URL}/${phoneId}/messages`, payload, { headers }),
    );
    const wamid = res.data?.messages?.[0]?.id ?? null;
    console.log(`[sendWhatsAppAudio] ✓ Enviado a ${to} wamid=${wamid}`);
    return wamid;
  } catch (err: any) {
    console.error(`[sendWhatsAppAudio] ✗ status=${err?.response?.status} body=${JSON.stringify(err?.response?.data ?? err?.message)}`);
    logApiError('sendWhatsAppAudio', err);
    throw err;
  }
}

// Documento (PDF, Word, Excel…). Devuelve el wamid, como los demás.
export async function sendWhatsAppDocument(
  to: string, doc: { url: string; filename: string; caption: string }, tenantId?: string, numberId?: string | null,
): Promise<string | null> {
  const { token, phoneId } = await resolveCreds(tenantId, numberId);
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json; charset=utf-8' };
  const document = { link: doc.url, filename: doc.filename, ...(doc.caption ? { caption: doc.caption } : {}) };

  try {
    const res = await withTransientRetry(`sendWhatsAppDocument → ${to}`, () =>
      axios.post(`${BASE_URL}/${phoneId}/messages`, { messaging_product: 'whatsapp', to, type: 'document', document }, { headers }),
    );
    return res.data?.messages?.[0]?.id ?? null;
  } catch (err: any) {
    logApiError('sendWhatsAppDocument', err);
    throw err;
  }
}

// Crea (registra) una plantilla de mensaje en Meta. Queda en revisión hasta que
// Meta la aprueba. El `example` se genera con un valor de muestra por cada
// placeholder {{n}} del cuerpo (requerido por Meta para plantillas con variables).
export async function createMessageTemplate(def: {
  name: string;
  language: string;
  category: string;
  bodyText: string;
  buttons?: string[];
}, creds: { token: string; wabaId: string }): Promise<any> {
  const { token, wabaId } = creds;
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json; charset=utf-8' };

  // Cantidad de placeholders distintos {{n}} en el cuerpo.
  const placeholders = new Set((def.bodyText.match(/\{\{(\d+)\}\}/g) ?? []));
  const sample = ['Juan', 'valor2', 'valor3', 'valor4'].slice(0, placeholders.size);

  const components: any[] = [
    {
      type: 'BODY',
      text: def.bodyText,
      ...(placeholders.size > 0 ? { example: { body_text: [sample] } } : {}),
    },
  ];

  // Botones de respuesta rápida (Meta: hasta 3 QUICK_REPLY por plantilla).
  if (def.buttons && def.buttons.length > 0) {
    components.push({
      type: 'BUTTONS',
      buttons: def.buttons.slice(0, 3).map((text) => ({ type: 'QUICK_REPLY', text })),
    });
  }

  const body: any = {
    name:     def.name,
    language: def.language,
    category: def.category,
    components,
  };

  try {
    const res = await axios.post(`${BASE_URL}/${wabaId}/message_templates`, body, { headers });
    console.log(`[createMessageTemplate] ✓ "${def.name}" enviada a revisión:`, JSON.stringify(res.data));
    return res.data;
  } catch (err: any) {
    logApiError('createMessageTemplate', err);
    throw err;
  }
}

// Estado de una plantilla tal como lo reporta Meta. `status` es el approval_status:
// APPROVED / PENDING / IN_APPEAL / REJECTED / PAUSED / DISABLED.
export type MetaTemplateInfo = { id: string; name: string; language: string; status: string; category: string | null };

// Lista las plantillas registradas en UNA WABA. Es la fuente de verdad del estado
// de aprobación: Iris guarda una copia local (whatsapp_templates.approval_status)
// para no pegarle a la Graph API en cada render.
export async function listMessageTemplates(wabaId: string, token: string): Promise<MetaTemplateInfo[]> {
  const headers = { Authorization: `Bearer ${token}` };
  const out: MetaTemplateInfo[] = [];

  // Paginado: la primera llamada lleva params; las siguientes usan la URL `next`
  // que ya viene con la query completa (por eso params queda undefined). El tope
  // de páginas es un backstop ante un cursor que no termine nunca.
  let url: string | null = `${BASE_URL}/${wabaId}/message_templates`;
  let params: Record<string, unknown> | undefined = { fields: 'id,name,language,status,category', limit: 200 };

  try {
    for (let page = 0; page < 10 && url; page++) {
      const res: any = await axios.get(url, { headers, params });
      for (const t of res.data?.data ?? []) {
        if (!t?.name) continue;
        out.push({
          id:       String(t.id ?? ''),
          name:     String(t.name),
          language: String(t.language ?? ''),
          status:   String(t.status ?? '').toUpperCase(),
          category: t.category ? String(t.category) : null,
        });
      }
      url = res.data?.paging?.next ?? null;
      params = undefined;
    }
  } catch (err: any) {
    logApiError('listMessageTemplates', err);
    throw err;
  }

  return out;
}

// El media de un mensaje entrante solo se puede leer con el token del número
// que lo recibió — por eso acepta tenantId/numberId como los senders.
export async function fetchWhatsAppMediaUrl(mediaId: string, tenantId?: string, numberId?: string | null): Promise<string> {
  const { token } = await resolveCreds(tenantId, numberId);
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json; charset=utf-8' };

  console.log(`[fetchWhatsAppMediaUrl] mediaId=${mediaId}`);

  try {
    const res = await axios.get(`${BASE_URL}/${mediaId}`, {
      headers,
      params: { fields: 'url' },
    });
    const url = res.data?.url as string;
    console.log(`[fetchWhatsAppMediaUrl] URL: ${url?.slice(0, 80)}`);
    return url;
  } catch (err: any) {
    logApiError('fetchWhatsAppMediaUrl', err);
    throw err;
  }
}
