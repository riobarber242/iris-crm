"use client";

import React, { useEffect, useState } from 'react';
import { SectionCard } from '@/components/ui/SectionCard';

type Config = { enabled: boolean; accountId: string | null; accounts: { id: string; label: string; problem: string | null }[] };

// Respuesta automática a "TELEGRAM". Solo se ve si el cliente tiene una cuenta de Telegram.
export default function TelegramAutoInviteCard() {
  const [cfg, setCfg]     = useState<Config | null>(null);
  const [busy, setBusy]   = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    fetch('/api/settings/telegram-auto-invite', { cache: 'no-store' })
      .then(async (r) => { if (r.ok) setCfg(await r.json()); })
      .catch(() => {});
  }, []);

  async function save(change: Partial<Pick<Config, 'enabled' | 'accountId'>>) {
    setBusy(true);
    setError('');
    try {
      const res = await fetch('/api/settings/telegram-auto-invite', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(change),
      });
      const data = await res.json().catch(() => null);
      if (res.ok) setCfg((c) => c && { ...c, ...change });
      else setError(data?.error ?? 'No se pudo guardar.');
    } catch {
      setError('No hay conexión. Probá de nuevo.');
    }
    setBusy(false);
  }

  if (!cfg?.accounts.length) return null;
  const account = cfg.accounts.find((a) => a.id === cfg.accountId);
  const canToggle = !busy && (cfg.enabled || !!account);

  return (
    <SectionCard title="Invitación automática a Telegram" description="Si un cliente de WhatsApp responde solo TELEGRAM, IRIS le manda la invitación con su código personal.">
      <div style={{ background: '#fff', borderRadius: '16px', padding: '20px 24px', boxShadow: '0 2px 10px rgba(0,0,0,0.07)', display: 'flex', flexDirection: 'column', gap: '14px' }}>
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'flex-end', justifyContent: 'space-between', gap: '14px' }}>
          <label style={{ display: 'flex', flexDirection: 'column', gap: '6px', fontSize: '13px', fontWeight: 700, color: '#333', flex: '1 1 200px', minWidth: 0 }}>
            Invitar a
            <select
              value={cfg.accountId ?? ''} disabled={busy}
              onChange={(e) => save({ accountId: e.target.value })}
              style={{ padding: '10px 12px', border: '2px solid #e0e0e0', borderRadius: '10px', fontSize: '14px', background: '#fff', color: '#111', maxWidth: '320px', width: '100%' }}
            >
              <option value="" disabled>Elegí la cuenta</option>
              {cfg.accounts.map((a) => <option key={a.id} value={a.id}>{a.label}</option>)}
            </select>
          </label>
          <button
            role="switch" aria-checked={cfg.enabled} disabled={!canToggle}
            onClick={() => save({ enabled: !cfg.enabled })}
            style={{ background: cfg.enabled ? '#C8FF00' : '#1a1a1a', color: cfg.enabled ? '#000' : '#fff', fontWeight: 800, fontSize: '14px', border: 'none', borderRadius: '999px', padding: '10px 20px', minWidth: '130px', cursor: canToggle ? 'pointer' : 'not-allowed', opacity: canToggle ? 1 : 0.5 }}
          >
            {cfg.enabled ? 'Activada' : 'Desactivada'}
          </button>
        </div>
        {account?.problem && <p style={{ margin: 0, fontSize: '13px', color: '#7a5a00' }}>{account.label}: {account.problem}</p>}
        {error && <p role="alert" style={{ margin: 0, fontSize: '13px', color: '#CC3333' }}>{error}</p>}
        <p style={{ margin: 0, fontSize: '13px', color: '#666', lineHeight: 1.5 }}>
          No se repite si ya recibió una en la última hora, ni se manda a quien ya está unido a Telegram. Con el modo
          offline activado, recibe la invitación en lugar del aviso. Si falla, queda una nota en el chat.
        </p>
      </div>
    </SectionCard>
  );
}
