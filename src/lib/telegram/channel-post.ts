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
