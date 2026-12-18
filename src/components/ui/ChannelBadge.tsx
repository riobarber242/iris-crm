import React from 'react';
import { TelegramIcon } from './TelegramIcon';

function WhatsAppIcon({ size }: { size: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" role="img" aria-label="WhatsApp" style={{ flexShrink: 0 }}>
      <title>WhatsApp</title>
      <circle cx="12" cy="12" r="12" fill="#25D366" />
      <path d="M12 4.6a7.4 7.4 0 0 0-6.4 11.1l-1 3.7 3.8-1A7.4 7.4 0 1 0 12 4.6Z" fill="#fff" />
      <path d="M9.4 8.2c-.2-.4-.4-.4-.6-.4-.5 0-1.2.5-1.2 1.6 0 1.5 1.6 4 4 5 2 .8 2.5.5 3 .4.6-.1 1.3-.6 1.4-1.2.1-.4.1-.6-.1-.7l-1.6-.8c-.2-.1-.4-.1-.5.1l-.6.8c-.1.2-.3.2-.5.1-.8-.3-1.9-1.1-2.5-2.2-.1-.2 0-.3.1-.4l.5-.6c.1-.2.1-.3 0-.5l-.7-1.2Z" fill="#25D366" />
    </svg>
  );
}

// Por dónde entró un chat o un mensaje: ícono del canal + número o cuenta. Sin `label`
// (WhatsApp viejos, que no guardaban el número) va solo el ícono.
export function ChannelBadge({ telegram, label, size = 14 }: { telegram: boolean; label?: string | null; size?: number }) {
  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: '4px', minWidth: 0 }}>
      {telegram ? <TelegramIcon size={size} /> : <WhatsAppIcon size={size} />}
      {label && <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{label}</span>}
    </span>
  );
}
