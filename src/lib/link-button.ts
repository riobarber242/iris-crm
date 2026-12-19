// Mensaje de WhatsApp con un botón que abre un link. En `messages.content` va como JSON
// { _type:'link_button', text, button, url }: el chat muestra el texto y el botón.
export type LinkButton = { text: string; button: string; url: string };

export const linkButtonContent = (m: LinkButton) => JSON.stringify({ _type: 'link_button', ...m });

export function parseLinkButton(content: string | null | undefined): LinkButton | null {
  if (!content?.startsWith('{')) return null;
  try {
    const p = JSON.parse(content);
    return p?._type === 'link_button' && typeof p.text === 'string' ? p : null;
  } catch {
    return null;
  }
}
