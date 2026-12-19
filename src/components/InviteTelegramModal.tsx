'use client';

import React, { useEffect, useRef, useState } from 'react';
import { ChannelBadge } from '@/components/ui/ChannelBadge';
import { safePad } from '@/lib/safe-area';

type Account = { id: string; label: string; username: string | null; problem: string | null };

// "Invitar a Telegram": muestra el mensaje tal como le llega al cliente, y lo manda por
// WhatsApp a la cuenta elegida (con una sola, ya viene elegida).
export default function InviteTelegramModal({ contactId, onSent, onClose }: {
  contactId: string; onSent: () => void; onClose: () => void;
}) {
  const [accounts, setAccounts] = useState<Account[] | null>(null);
  const [preview,  setPreview]  = useState<{ text: string; button: string } | null>(null);
  const [chosen,   setChosen]   = useState<string | null>(null);
  const [busy,     setBusy]     = useState(false);
  const [error,    setError]    = useState('');
  const started = useRef(false);

  async function send() {
    if (!chosen || busy) return;
    setBusy(true);
    setError('');
    try {
      const res = await fetch('/api/contacts/link-code', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ contactId, accountId: chosen, send: true }),
      });
      if (res.ok) { onSent(); return; }
      setError((await res.json().catch(() => null))?.error ?? 'No se pudo confirmar el envío. Fijate en el chat antes de mandarla de nuevo.');
    } catch {
      setError('Se cortó la conexión. Fijate en el chat si salió antes de mandarla de nuevo.');
    }
    setBusy(false);
  }

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    (async () => {
      try {
        const res = await fetch('/api/contacts/link-code', { cache: 'no-store' });
        const data = await res.json().catch(() => null);
        if (!res.ok) { setError(data?.error ?? 'No se pudieron leer las cuentas.'); return; }
        const list: Account[] = data?.accounts ?? [];
        setAccounts(list);
        setPreview({ text: data.text, button: data.button });
        if (list.length === 1 && !list[0].problem) setChosen(list[0].id);
      } catch {
        setError('Error de red. Probá de nuevo.');
      }
    })();
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape' && !busy) onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [busy, onClose]);

  return (
    <div
      onClick={() => { if (!busy) onClose(); }}
      style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.45)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 1000, padding: safePad(16) }}
    >
      <div
        role="dialog" aria-modal="true" aria-labelledby="invite-title" onClick={(e) => e.stopPropagation()}
        style={{ background: '#fff', borderRadius: '18px', padding: '22px', width: '100%', maxWidth: '420px', maxHeight: 'min(90vh, 100%)', overflowY: 'auto', boxShadow: '0 12px 40px rgba(0,0,0,0.25)', display: 'flex', flexDirection: 'column', gap: '12px' }}
      >
        <h3 id="invite-title" style={{ margin: 0, fontSize: '17px', fontWeight: 900, color: '#111' }}>Invitar a Telegram</h3>
        {!error && !accounts && <p style={{ margin: 0, fontSize: '13px', color: '#666' }}>Cargando…</p>}
        {accounts?.length === 0 && <p style={{ margin: 0, fontSize: '13px', color: '#666' }}>No hay cuentas de Telegram cargadas.</p>}
        {accounts && accounts.length > 0 && (
          <>
            <p style={{ margin: 0, fontSize: '13px', color: '#555', lineHeight: 1.5 }}>¿A qué cuenta lo invitás?</p>
            {accounts.map((a) => (
              <button
                key={a.id} type="button" aria-pressed={chosen === a.id} disabled={busy || !!a.problem} onClick={() => setChosen(a.id)}
                style={{ textAlign: 'left', background: a.problem ? '#f7f7f7' : '#fff', border: chosen === a.id ? '2px solid #111' : '2px solid #e3e3e3', borderRadius: '12px', padding: '12px', cursor: busy || a.problem ? 'not-allowed' : 'pointer', font: 'inherit', color: '#111', display: 'flex', flexDirection: 'column', gap: '4px' }}
              >
                <span style={{ fontSize: '14px', fontWeight: 800 }}><ChannelBadge telegram label={a.label} /></span>
                <span style={{ fontSize: '12px', color: a.problem ? '#b45309' : '#666' }}>{a.problem ?? `@${a.username}`}</span>
              </button>
            ))}
            {preview && (
              <div style={{ background: '#F0F0F0', borderRadius: '12px', padding: '12px', fontSize: '13px', color: '#333', lineHeight: 1.5 }}>
                {preview.text}
                <div style={{ marginTop: '8px', borderTop: '1px solid rgba(0,0,0,0.15)', paddingTop: '8px', textAlign: 'center', fontWeight: 800 }}>↗ {preview.button}</div>
              </div>
            )}
          </>
        )}
        {error && <p role="alert" style={{ margin: 0, fontSize: '13px', color: '#c0392b', fontWeight: 600 }}>{error}</p>}
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px' }}>
          <button type="button" disabled={busy} onClick={onClose} style={{ background: '#F0F0F0', color: '#666', fontWeight: 800, border: 'none', borderRadius: '10px', padding: '10px 18px', fontSize: '13px', cursor: 'pointer' }}>Cancelar</button>
          <button type="button" disabled={busy || !chosen} onClick={send} style={{ background: '#C8FF00', color: '#000', fontWeight: 800, border: 'none', borderRadius: '10px', padding: '10px 18px', fontSize: '13px', cursor: busy || !chosen ? 'not-allowed' : 'pointer', opacity: busy || !chosen ? 0.5 : 1 }}>{busy ? 'Enviando…' : 'Enviar por WhatsApp'}</button>
        </div>
      </div>
    </div>
  );
}
