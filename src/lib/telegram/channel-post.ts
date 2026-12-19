// Reglas de una publicación del canal. Las usan la pantalla (para avisar antes) y el
// servidor (que es el que decide).

export const MAX_TEXT = 4096;
export const MAX_TEXT_WITH_PHOTO = 1024;
export const MAX_BUTTON_TEXT = 64;
export const MAX_PHOTO_BYTES = 10 * 1024 * 1024;
export const PHOTO_TYPES: Record<string, string> = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };

export type PostStatus = 'programada' | 'enviando' | 'publicada' | 'fallida' | 'a_revisar' | 'cancelada';

// El link tal como va a salir, o null si no sirve. Lo que se ve en la vista previa es
// exactamente esto. No se aceptan usuario@sitio ni espacios: esconden a dónde lleva.
export function buttonLink(raw: string): string | null {
  const value = raw.trim();
  if (!/^https:\/\//i.test(value) || /[\s\\]/.test(value) || value.length > 2048) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password || !url.hostname.includes('.')) return null;
    return url.href;
  } catch {
    return null;
  }
}

export function photoProblem(type: string, size: number): string | null {
  if (!PHOTO_TYPES[type]) return 'La foto tiene que ser JPG, PNG o WEBP.';
  if (!(size > 0)) return 'La foto está vacía.';
  if (size > MAX_PHOTO_BYTES) return 'La foto pesa más de 10 MB, el máximo de Telegram.';
  return null;
}

// Por qué no se puede publicar, o null si está bien.
export function postProblem(p: { text: string; hasPhoto: boolean; buttonText: string; buttonUrl: string }): string | null {
  const text = p.text.trim();
  if (!text && !p.hasPhoto) return 'Escribí un texto o elegí una foto.';
  const max = p.hasPhoto ? MAX_TEXT_WITH_PHOTO : MAX_TEXT;
  if (text.length > max) {
    return `El texto tiene ${text.length} caracteres y Telegram acepta hasta ${max}${p.hasPhoto ? ' cuando lleva foto' : ''}.`;
  }
  const label = p.buttonText.trim();
  if (!label && !p.buttonUrl.trim()) return null;
  if (!label) return 'Falta el texto del botón.';
  if (label.length > MAX_BUTTON_TEXT) return `El texto del botón puede tener hasta ${MAX_BUTTON_TEXT} caracteres.`;
  if (!p.buttonUrl.trim()) return 'Falta el link del botón.';
  if (!buttonLink(p.buttonUrl)) return 'El link del botón no sirve: tiene que empezar con https:// y estar completo.';
  return null;
}

// ── Programar ────────────────────────────────────────────────────────────────
export const STEP_MINUTES = 5;
export const MAX_LATE_MS = 30 * 60_000;
const AR_OFFSET_MS = 3 * 60 * 60_000; // Argentina: UTC-3 todo el año

// Fecha y hora argentinas ("2026-12-24", "18:30") ↔ instante.
export const arToISO = (date: string, time: string) => `${date}T${time}:00-03:00`;
export function arParts(at: string | number): { date: string; time: string } {
  const iso = new Date(new Date(at).getTime() - AR_OFFSET_MS).toISOString();
  return { date: iso.slice(0, 10), time: iso.slice(11, 16) };
}
export function arLabel(at: string): string {
  const { date, time } = arParts(at);
  return `${date.slice(8)}/${date.slice(5, 7)} a las ${time}`;
}

export function scheduleProblem(at: string, now = Date.now()): string | null {
  // Con zona obligatoria: sin ella, la hora dependería de dónde corre el servidor.
  const ms = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/.test(at) ? Date.parse(at) : NaN;
  if (Number.isNaN(ms)) return 'Elegí la fecha y la hora.';
  if (ms % (STEP_MINUTES * 60_000) !== 0) return 'La hora va de a 5 minutos.';
  if (ms <= now) return 'Esa hora ya pasó. Elegí una más adelante.';
  if (ms > now + 366 * 24 * 60 * 60_000) return 'La fecha no puede ser a más de un año.';
  return null;
}

// Se puede editar o cancelar solo si es SEGURO que no salió: programada, rechazada por
// Telegram, o frenada antes de intentar (a revisar sin started_at).
export const canReschedule = (p: { status: PostStatus; scheduled_at: string | null; started_at: string | null }) =>
  !!p.scheduled_at && (p.status === 'programada' || p.status === 'fallida' || (p.status === 'a_revisar' && !p.started_at));
