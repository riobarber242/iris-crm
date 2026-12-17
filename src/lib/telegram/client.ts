// Llamadas a la Bot API de Telegram. Todo pasa por callTelegram, que NUNCA deja
// salir el token: va en la URL, así que un error crudo de red en un log lo filtraría.

const API = 'https://api.telegram.org';
const TIMEOUT_MS = 10_000;

// Telegram no sigue redirecciones e irisonline.app redirige a www: va directo a www.
export function telegramWebhookUrl(accountId: string): string {
  const base = (process.env.TELEGRAM_WEBHOOK_BASE_URL || 'https://www.irisonline.app').replace(/\/+$/, '');
  return `${base}/api/webhook/telegram/${accountId}`;
}

// Solo lo que IRIS usa. `message` (hablarle directo al bot), ediciones, borrados,
// grupos y canales quedan afuera desde el origen.
export const ALLOWED_UPDATES = ['business_connection', 'business_message'];

export class TelegramApiError extends Error {
  readonly code: number | null;       // código de Telegram; null = no hubo respuesta
  readonly retryAfter: number | null; // segundos a esperar (429)

  constructor(method: string, code: number | null, description: string, retryAfter: number | null = null) {
    super(`Telegram ${method}: ${description}`);
    this.name = 'TelegramApiError';
    this.code = code;
    this.retryAfter = retryAfter;
  }
}

export async function callTelegram<T = any>(token: string, method: string, params: Record<string, unknown> = {}): Promise<T> {
  let status: number;
  let body: any;
  try {
    const res = await fetch(`${API}/bot${token}/${method}`, {
      method:  'POST',
      headers: { 'Content-Type': 'application/json' },
      body:    JSON.stringify(params),
      cache:   'no-store',
      signal:  AbortSignal.timeout(TIMEOUT_MS),
    });
    status = res.status;
    body = await res.json();
  } catch (err) {
    // Sin el error original: su mensaje puede traer la URL con el token.
    const timeout = (err as Error)?.name === 'TimeoutError';
    throw new TelegramApiError(method, null, timeout ? 'no respondió a tiempo' : 'no se pudo conectar');
  }
  if (!body?.ok) {
    const description = String(body?.description ?? `error ${status}`).split(token).join('***');
    throw new TelegramApiError(method, body?.error_code ?? status, description, body?.parameters?.retry_after ?? null);
  }
  return body.result as T;
}

export type TelegramUser = {
  id: number; is_bot?: boolean; first_name?: string; last_name?: string; username?: string;
  can_connect_to_business?: boolean; // solo en getMe
};

export type BusinessConnection = {
  id: string; user: TelegramUser; date: number; is_enabled: boolean;
  rights?: { can_reply?: boolean };
  can_reply?: boolean; // versiones viejas de la Bot API
};

export function telegramDisplayName(u: { first_name?: string; last_name?: string; username?: string } | null | undefined): string | null {
  const full = [u?.first_name, u?.last_name].map((s) => (s ?? '').trim()).filter(Boolean).join(' ');
  return full || (u?.username ? `@${u.username}` : null);
}
