// Renglón de identidad de un contacto de Telegram, donde en WhatsApp va el teléfono.
// Archivo aparte, sin dependencias del servidor: lo usan componentes del navegador.
export function telegramLabel(name: string | null | undefined, username: string | null | undefined): string {
  const handle = username ? `@${username}` : null;
  return [name !== handle ? name : null, handle].filter(Boolean).join(' · ') || 'Telegram';
}
