import React from 'react';

// Marca de que una conversación es de Telegram (las de WhatsApp no llevan ícono).
export function TelegramIcon({ size = 16 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" role="img" aria-label="Telegram" style={{ flexShrink: 0 }}>
      <title>Telegram</title>
      <circle cx="12" cy="12" r="12" fill="#229ED9" />
      <path d="M5.4 11.7 17.6 7c.6-.2 1.1.1.9 1l-2.1 9.7c-.1.7-.6.9-1.1.5l-3.1-2.3-1.5 1.5c-.2.2-.3.3-.6.3l.2-3.2 5.8-5.2c.3-.2-.1-.4-.4-.1l-7.2 4.5-3.1-1c-.7-.2-.7-.7 0-1Z" fill="#fff" />
    </svg>
  );
}
