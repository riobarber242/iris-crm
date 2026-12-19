'use client';

import React, { useEffect, useState } from 'react';
import { ChannelBadge } from '@/components/ui/ChannelBadge';
import { telegramLabel } from '@/lib/telegram/label';
import { previewText } from '@/lib/message-preview';
import { formatRelativeTime } from '@/lib/formatRelativeTime';
import { safePad } from '@/lib/safe-area';

type Card = {
  id: string; phone: string | null; name: string | null; casino_username: string | null; blocked: boolean;
  telegram_name: string | null; telegram_username: string | null;
  channels: { channel: 'whatsapp' | 'telegram'; label: string }[];
  last_message: { content: string; created_at: string } | null;
  cargas: number;
};

const button: React.CSSProperties = { fontWeight: 800, border: 'none', borderRadius: '10px', padding: '10px 18px', fontSize: '13px', cursor: 'pointer' };

// Junta un contacto de WhatsApp con uno de Telegram cuando son la misma persona. El otro
// contacto lo busca el operador y lo confirma viéndolos lado a lado: IRIS no sugiere a
// nadie, porque dos personas se pueden llamar igual.
export default function MergeContactModal({ contactId, targetIsTelegram, onClose }: {
  contactId: string; targetIsTelegram: boolean; onClose: () => void;
}) {
  const [search,  setSearch]  = useState('');
  const [self,    setSelf]    = useState<Card | null>(null);
  const [results, setResults] = useState<Card[] | null>(null); // null = todavía no buscó
  const [chosen,  setChosen]  = useState<Card | null>(null);
  const [busy,    setBusy]    = useState(false);
  const [error,   setError]   = useState('');
  const target = targetIsTelegram ? 'Telegram' : 'WhatsApp';

  useEffect(() => {
    const q = search.trim();
    setError('');
    setResults(null);
    if (q.length < 2) return;
    let cancelled = false;
    const timer = setTimeout(async () => {
      try {
        const res = await fetch(`/api/contacts/merge?contactId=${contactId}&q=${encodeURIComponent(q)}`, { cache: 'no-store' });
        const data = await res.json().catch(() => null);
        if (cancelled) return;
        if (!res.ok) { setError(data?.error ?? 'No se pudo buscar'); return; }
        setSelf(data.self);
        setResults(data.results);
      } catch {
        if (!cancelled) setError('Error de red');
      }
    }, 350);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [search, contactId]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape' && !busy) onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [busy, onClose]);

  async function merge() {
    if (!chosen) return;
    setBusy(true);
    setError('');
    try {
      const res = await fetch('/api/contacts/merge', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ contactId, otherId: chosen.id }),
      });
      const data = await res.json().catch(() => null);
      if (res.ok) { window.location.assign(`/conversaciones/${data.contact_id}`); return; }
      setError(data?.error ?? 'No se pudo unir');
    } catch {
      setError('Error de red. Recargá la página para ver si se unieron.');
    }
    setBusy(false);
  }

  return (
    <div
      onClick={() => { if (!busy) onClose(); }}
      style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.45)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 1000, padding: safePad(16) }}
    >
      <div
        role="dialog" aria-modal="true" aria-labelledby="merge-title"
        onClick={(e) => e.stopPropagation()}
        style={{ background: '#fff', borderRadius: '18px', padding: '22px', width: '100%', maxWidth: '520px', maxHeight: 'min(90vh, 100%)', overflowY: 'auto', boxShadow: '0 12px 40px rgba(0,0,0,0.25)', display: 'flex', flexDirection: 'column', gap: '14px' }}
      >
        <h3 id="merge-title" style={{ margin: 0, fontSize: '17px', fontWeight: 900, color: '#111' }}>
          {chosen ? '¿Son la misma persona?' : `Unir con su ${target}`}
        </h3>

        {!chosen ? (
          <>
            <input
              value={search} onChange={(e) => setSearch(e.target.value)} autoFocus aria-label={`Buscar contacto de ${target}`}
              placeholder={targetIsTelegram ? 'Nombre, @usuario o usuario de casino' : 'Teléfono o usuario de casino'}
              style={{ background: '#F5F5F5', border: 'none', borderRadius: '10px', padding: '11px 14px', fontSize: '15px', color: '#000', outline: 'none' }}
            />
            {results?.length === 0 && (
              <p style={{ margin: 0, fontSize: '13px', color: '#666' }}>
                No hay contactos de {target} con esos datos{targetIsTelegram ? '' : ' sin un Telegram unido'}.
              </p>
            )}
            {results?.map((c) => (
              <button key={c.id} type="button" onClick={() => setChosen(c)} style={{ textAlign: 'left', background: '#fff', border: '1px solid #e3e3e3', borderRadius: '12px', padding: '12px', cursor: 'pointer', font: 'inherit', color: 'inherit' }}>
                <ContactCard card={c} />
              </button>
            ))}
          </>
        ) : (
          <>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: '10px' }}>
              {[self, chosen].filter((c): c is Card => !!c).sort((a, b) => Number(a.phone === null) - Number(b.phone === null)).map((c) => (
                <div key={c.id} style={{ border: '1px solid #e3e3e3', borderRadius: '12px', padding: '12px', minWidth: 0 }}><ContactCard card={c} /></div>
              ))}
            </div>
            <p style={{ margin: 0, fontSize: '13px', color: '#555', lineHeight: 1.5 }}>
              Queda un solo contacto, con el teléfono y los mensajes y cargas de los dos. Después podés elegir por dónde responderle. Un agente o un admin lo puede deshacer.
            </p>
          </>
        )}

        {error && <p role="alert" style={{ margin: 0, fontSize: '13px', color: '#c0392b', fontWeight: 600 }}>{error}</p>}

        <div style={{ display: 'flex', gap: '8px', justifyContent: 'flex-end', flexWrap: 'wrap' }}>
          <button type="button" disabled={busy} onClick={() => { if (chosen) { setChosen(null); setError(''); } else onClose(); }} style={{ ...button, background: '#F0F0F0', color: '#666' }}>
            {chosen ? 'Volver' : 'Cancelar'}
          </button>
          {chosen && (
            <button type="button" disabled={busy} onClick={merge} style={{ ...button, background: '#1a1a1a', color: '#C8FF00', opacity: busy ? 0.6 : 1 }}>
              {busy ? 'Uniendo…' : 'Sí, unir'}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

function ContactCard({ card }: { card: Card }) {
  const ident = card.phone ?? telegramLabel(card.telegram_name, card.telegram_username);
  const line: React.CSSProperties = { margin: 0, fontSize: '12px', color: '#666', overflowWrap: 'anywhere' };
  return (
    <span style={{ display: 'flex', flexDirection: 'column', gap: '5px', minWidth: 0 }}>
      <b style={{ fontSize: '14px', color: '#111', overflowWrap: 'anywhere' }}>{ident}</b>
      <span style={{ display: 'flex', flexWrap: 'wrap', gap: '4px 10px', fontSize: '12px', color: '#444', fontWeight: 600 }}>
        {card.channels.map((c) => <ChannelBadge key={c.channel + c.label} telegram={c.channel === 'telegram'} label={c.label} />)}
      </span>
      <span style={line}>{card.casino_username ? `🎰 ${card.casino_username}` : 'Sin usuario de casino'} · {card.cargas} {card.cargas === 1 ? 'carga verificada' : 'cargas verificadas'}</span>
      {card.last_message && (
        <span style={{ ...line, color: '#333', display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden' }}>
          “{previewText(card.last_message.content)}” · {formatRelativeTime(card.last_message.created_at)}
        </span>
      )}
      {card.blocked && <span style={{ ...line, color: '#c0392b', fontWeight: 700 }}>Bloqueado</span>}
    </span>
  );
}
