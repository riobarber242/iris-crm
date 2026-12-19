// Texto corto del último mensaje para la lista: media → etiqueta con emoji (no el
// JSON crudo). Refleja pending ("procesando…") y failed ("no disponible"), y cubre
// los literales viejos ('image', etc.). Alineado con previewOf/classifyBody.
export function previewText(content: string | null | undefined): string {
  const c = (content ?? '').trim();
  if (!c) return '';
  const state = (p: any) => (p.pending ? ' · procesando…' : p.failed ? ' no disponible' : '');
  try {
    const p = JSON.parse(c);
    if (p?._type === 'image')    return `📷 Imagen${state(p)}`;
    if (p?._type === 'sticker')  return `🌟 Sticker${state(p)}`;
    if (p?._type === 'audio')    return `🎤 Audio${state(p)}`;
    if (p?._type === 'video')    return `🎬 Video${state(p)}`;
    if (p?._type === 'document') return p.pending || p.failed ? `📄 Documento${state(p)}` : `📄 ${p.filename || 'Documento'}`;
    if (p?._type === 'location') return '📍 Ubicación';
    if (p?._type === 'contacts') return '👤 Contacto';
    if (p?._type === 'link_button') return p.text;
    if (p?._type === 'system_note') return `⚠️ ${p.text}`;
    if (p?._type === 'campaign_event') return p.text || 'Interacción de campaña';
  } catch { /* texto plano o literal viejo */ }
  if (c === 'image')                  return '📷 Imagen';
  if (c === 'document')               return '📄 Documento';
  if (c === 'audio' || c === 'voice') return '🎤 Audio';
  if (c === 'sticker')                return '🌟 Sticker';
  if (c === 'video')                  return '🎬 Video';
  if (c === 'unsupported')            return '⚠️ Mensaje no compatible';
  return c;
}
