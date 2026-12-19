'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ChannelBadge } from '@/components/ui/ChannelBadge';
import { safePad } from '@/lib/safe-area';

type Account = { id: string; label: string; username: string | null; problem: string | null };

// "Invitar a Telegram": elige la cuenta (con una sola, va directo) y devuelve el mensaje con
// el link para dejarlo escrito en el chat. No envía nada.
export default function InviteTelegramModal({ contactId, onMessage, onClose }: {
  contactId: string; onMessage: (message: string) => void; onClose: () => void;
}) {
  const [accounts, setAccounts] = useState<Account[] | null>(null);
  const [busy,     setBusy]     = useState(false);
  const [error,    setError]    = useState('');
  const started = useRef(false);

  const invite = useCallback(async (accountId: string) => {
    setBusy(true);
    setError('');
    try {
      const res = await fetch('/api/contacts/link-code', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ contactId, accountId }),
      });
      const data = await res.json().catch(() => null);
      if (res.ok && data?.message) { onMessage(data.message); return; }
      setError(data?.error ?? 'No se pudo armar la invitación.');
    } catch {
      setError('Error de red. Probá de nuevo.');
    }
    setBusy(false);
  }, [contactId, onMessage]);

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
        if (list.length === 1 && !list[0].problem) await invite(list[0].id);
      } catch {
        setError('Error de red. Probá de nuevo.');
      }
    })();
  }, [invite]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape' && !busy) onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [busy, onClose]);

  const working = busy && accounts?.length === 1;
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
        {!error && (!accounts || working) && <p style={{ margin: 0, fontSize: '13px', color: '#666' }}>Armando la invitación…</p>}
        {accounts?.length === 0 && <p style={{ margin: 0, fontSize: '13px', color: '#666' }}>No hay cuentas de Telegram cargadas.</p>}
        {accounts && accounts.length > 0 && !working && (
          <>
            <p style={{ margin: 0, fontSize: '13px', color: '#555', lineHeight: 1.5 }}>¿A qué cuenta lo invitás? El mensaje queda escrito en el chat para que lo revises y lo mandes vos.</p>
            {accounts.map((a) => (
              <button
                key={a.id} type="button" disabled={busy || !!a.problem} onClick={() => invite(a.id)}
                style={{ textAlign: 'left', background: a.problem ? '#f7f7f7' : '#fff', border: '1px solid #e3e3e3', borderRadius: '12px', padding: '12px', cursor: busy || a.problem ? 'not-allowed' : 'pointer', font: 'inherit', color: '#111', display: 'flex', flexDirection: 'column', gap: '4px' }}
              >
                <span style={{ fontSize: '14px', fontWeight: 800 }}><ChannelBadge telegram label={a.label} /></span>
                <span style={{ fontSize: '12px', color: a.problem ? '#b45309' : '#666' }}>{a.problem ?? `@${a.username}`}</span>
              </button>
            ))}
          </>
        )}
        {error && <p role="alert" style={{ margin: 0, fontSize: '13px', color: '#c0392b', fontWeight: 600 }}>{error}</p>}
        <button type="button" disabled={busy} onClick={onClose} style={{ alignSelf: 'flex-end', background: '#F0F0F0', color: '#666', fontWeight: 800, border: 'none', borderRadius: '10px', padding: '10px 18px', fontSize: '13px', cursor: 'pointer' }}>Cancelar</button>
      </div>
    </div>
  );
}
