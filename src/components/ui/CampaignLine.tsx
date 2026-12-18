import React from 'react';
import { ChannelBadge } from './ChannelBadge';

export type SenderLine = { id: string; label: string | null; removed: boolean };

// Por qué línea sale una campaña. [] = cada contacto por su línea habitual; undefined =
// no se pudieron leer las líneas (no se muestra nada).
export function CampaignLine({ lines }: { lines?: SenderLine[] }) {
  if (!lines) return null;
  const deleted = lines.filter((l) => l.removed).length;
  const alive = lines.filter((l) => !l.removed);
  return (
    <span data-testid="campaign-line" style={{ display: 'inline-flex', flexWrap: 'wrap', gap: '2px 10px', fontSize: '12px', fontWeight: 700, color: '#444' }}>
      {lines.length === 0 && <ChannelBadge telegram={false} label="Línea habitual de cada contacto" />}
      {alive.map((l) => <ChannelBadge key={l.id} telegram={false} label={l.label ?? 'WhatsApp'} />)}
      {deleted > 0 && (
        <span style={{ color: '#a33a3a' }}>
          <ChannelBadge telegram={false} label={deleted > 1 ? `${deleted} líneas eliminadas` : 'Línea eliminada'} />
        </span>
      )}
    </span>
  );
}
