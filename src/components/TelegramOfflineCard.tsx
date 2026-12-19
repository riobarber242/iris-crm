"use client";

import React, { useEffect, useState } from 'react';
import { SectionCard } from '@/components/ui/SectionCard';

type Config = { hasTelegram: boolean; enabled: boolean; msg: string; fallback: string };

const MAX_LEN = 300;

// Aviso offline por Telegram. Solo se ve si el cliente tiene una cuenta de Telegram.
export default function TelegramOfflineCard() {
  const [cfg, setCfg]     = useState<Config | null>(null);
  const [draft, setDraft] = useState('');
  const [busy, setBusy]   = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    fetch('/api/settings/telegram-offline', { cache: 'no-store' })
      .then(async (r) => { if (r.ok) { const d: Config = await r.json(); setCfg(d); setDraft(d.msg); } })
      .catch(() => {});
  }, []);

  async function save(change: { enabled?: boolean; msg?: string }) {
    setBusy(true); setSaved(false); setError('');
    try {
      const res = await fetch('/api/settings/telegram-offline', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(change),
      });
      const data = await res.json().catch(() => null);
      if (res.ok) { setCfg((c) => c && { ...c, ...change }); setSaved(change.msg !== undefined); }
      else setError(data?.error ?? 'No se pudo guardar.');
    } catch {
      setError('No hay conexión. Probá de nuevo.');
    }
    setBusy(false);
  }

  if (!cfg?.hasTelegram) return null;
  const canSave = !busy && draft.trim() !== cfg.msg.trim() && draft.trim().length <= MAX_LEN;

  return (
    <SectionCard title="Aviso offline por Telegram" description="Con el modo offline activado, responde también a quienes escriben por Telegram.">
      <div style={{ background: '#fff', borderRadius: '16px', padding: '20px 24px', boxShadow: '0 2px 10px rgba(0,0,0,0.07)', display: 'flex', flexDirection: 'column', gap: '14px' }}>
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '14px' }}>
          <p style={{ margin: 0, flex: '1 1 200px', fontSize: '13px', color: '#666', lineHeight: 1.5 }}>
            Sale con cada mensaje, igual que en WhatsApp. Aunque esté desactivado, quien se une con su código recibe el aviso una vez, después del “¡Listo!”.
          </p>
          <button
            role="switch" aria-checked={cfg.enabled} aria-label="Aviso offline por Telegram" disabled={busy}
            onClick={() => save({ enabled: !cfg.enabled })}
            style={{ background: cfg.enabled ? '#C8FF00' : '#1a1a1a', color: cfg.enabled ? '#000' : '#fff', fontWeight: 800, fontSize: '14px', border: 'none', borderRadius: '999px', padding: '10px 20px', minWidth: '130px', cursor: busy ? 'not-allowed' : 'pointer', opacity: busy ? 0.5 : 1 }}
          >
            {cfg.enabled ? 'Activado' : 'Desactivado'}
          </button>
        </div>
        <label style={{ display: 'flex', flexDirection: 'column', gap: '6px', fontSize: '13px', fontWeight: 700, color: '#333' }}>
          Mensaje para Telegram
          <textarea
            value={draft} rows={6} disabled={busy} onChange={(e) => { setDraft(e.target.value); setSaved(false); setError(''); }}
            placeholder={`Vacío: se usa el aviso offline de siempre.\n\n${cfg.fallback}`}
            style={{ padding: '11px 13px', border: '2px solid #e0e0e0', borderRadius: '10px', fontSize: '14px', fontWeight: 400, background: '#fff', color: '#111', resize: 'vertical', fontFamily: 'inherit', lineHeight: 1.5, width: '100%', boxSizing: 'border-box' }}
          />
        </label>
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '12px' }}>
          <button
            onClick={() => save({ msg: draft.trim() })} disabled={!canSave}
            style={{ background: '#1a1a1a', color: '#fff', fontWeight: 800, fontSize: '13px', border: 'none', borderRadius: '10px', padding: '10px 18px', cursor: canSave ? 'pointer' : 'not-allowed', opacity: canSave ? 1 : 0.5 }}
          >
            Guardar mensaje
          </button>
          <span style={{ fontSize: '12px', color: draft.trim().length > MAX_LEN ? '#CC3333' : '#999' }}>{draft.trim().length} / {MAX_LEN}</span>
          {saved && <span style={{ fontSize: '13px', fontWeight: 700, color: '#1a7a3a' }}>✓ Guardado.</span>}
          {error && <span role="alert" style={{ fontSize: '13px', color: '#CC3333' }}>{error}</span>}
        </div>
      </div>
    </SectionCard>
  );
}
