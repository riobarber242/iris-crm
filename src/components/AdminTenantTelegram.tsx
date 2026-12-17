'use client';

import React, { useEffect, useState } from 'react';
import { TelegramIcon } from '@/components/ui/TelegramIcon';

// Sección "Telegram" del modal de un cliente (Admin → Clientes): cargar el bot, ver
// qué cuenta lo conectó, verificarlo y quitarlo. El token se manda una vez y no vuelve.

type Status = {
  configured: boolean;
  bot_username?: string | null;
  connected?: boolean;
  can_reply?: boolean;
  account_name?: string | null;
  account_username?: string | null;
};

const btn: React.CSSProperties = {
  border: '1px solid #e0e0e0', background: '#fff', color: '#555', borderRadius: '8px',
  padding: '8px 12px', fontSize: '12px', fontWeight: 700, cursor: 'pointer', whiteSpace: 'nowrap',
};

export default function AdminTenantTelegram({ tenantId }: { tenantId: string }) {
  const base = `/api/tenants/${tenantId}/telegram`;
  const [status, setStatus]   = useState<Status | null>(null);
  const [token, setToken]     = useState('');
  const [editing, setEditing] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy]       = useState(false);
  const [note, setNote]       = useState<{ ok: boolean; text: string } | null>(null);

  // Una llamada a la API con su estado de carga y su error. null = falló.
  async function call(url: string, init?: RequestInit): Promise<any | null> {
    setBusy(true); setNote(null);
    try {
      const res = await fetch(url, { cache: 'no-store', ...init });
      const data = await res.json().catch(() => null);
      if (res.ok) return data;
      setNote({ ok: false, text: data?.error ?? 'No se pudo completar. Reintentá.' });
    } catch {
      setNote({ ok: false, text: 'Error de red.' });
    } finally {
      setBusy(false);
    }
    return null;
  }

  useEffect(() => {
    call(base).then((d) => { if (d) setStatus(d); });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tenantId]);

  async function save() {
    const d = await call(base, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ bot_token: token.trim() }),
    });
    if (!d) return;
    setStatus(d); setToken(''); setEditing(false);
    setNote({ ok: true, text: d.connected ? 'Token actualizado.' : `Bot @${d.bot_username} guardado. Ahora conectalo a la cuenta en Telegram → Chatbots.` });
  }

  async function verify() {
    const d = await call(`${base}/verify`, { method: 'POST' });
    if (!d) return;
    const fresh = await call(base); // la conexión pudo haber cambiado con el modal abierto
    if (fresh) setStatus(fresh);
    setNote({ ok: !!d.ok, text: d.ok ? d.summary : d.error });
  }

  async function remove() {
    const d = await call(base, { method: 'DELETE' });
    setConfirming(false);
    if (d) { setStatus(d); setNote({ ok: true, text: 'Bot quitado. Las conversaciones quedan guardadas.' }); }
  }

  const showForm = status && (!status.configured || editing);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '10px', borderTop: '1px solid #f0f0f0', paddingTop: '14px' }}>
      <h3 style={{ margin: 0, fontSize: '11px', fontWeight: 800, letterSpacing: '0.08em', textTransform: 'uppercase', color: '#999', display: 'flex', alignItems: 'center', gap: '7px' }}>
        <TelegramIcon size={15} /> Telegram
      </h3>

      {!status && !note && <p style={{ color: '#999', fontSize: '13px', margin: 0 }}>Cargando…</p>}

      {status?.configured && (
        <div style={{ background: '#F8F8F8', border: '1px solid #eee', borderRadius: '14px', padding: '13px 14px', display: 'flex', flexDirection: 'column', gap: '8px' }}>
          <b style={{ fontSize: '15px', color: '#000' }}>@{status.bot_username}</b>
          <span style={{ fontSize: '12.5px', fontWeight: 600, color: status.connected ? '#1a7a3a' : '#9a6b00' }}>
            {status.connected
              ? `Conectado a ${status.account_name ?? 'la cuenta'}${status.account_username ? ` (@${status.account_username})` : ''}${status.can_reply ? '' : ' · sin permiso para responder'}`
              : status.account_name
                ? `Desconectado de ${status.account_name}. Volvé a conectarlo desde esa cuenta.`
                : 'Falta conectarlo a la cuenta: Telegram → Ajustes → Telegram Business → Chatbots.'}
          </span>
          <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
            <button onClick={verify} disabled={busy} style={btn}>Verificar</button>
            <button onClick={() => { setEditing((v) => !v); setToken(''); setNote(null); }} disabled={busy} style={btn}>{editing ? 'Cancelar' : 'Cambiar token'}</button>
            {confirming ? (
              <>
                <button onClick={remove} disabled={busy} style={{ ...btn, background: '#E53935', color: '#fff', borderColor: '#E53935' }}>Sí, quitar</button>
                <button onClick={() => setConfirming(false)} disabled={busy} style={btn}>No</button>
              </>
            ) : (
              <button onClick={() => setConfirming(true)} disabled={busy} style={{ ...btn, color: '#d33', borderColor: '#f0b0b0' }}>Quitar bot</button>
            )}
          </div>
        </div>
      )}

      {showForm && (
        <form onSubmit={(e) => { e.preventDefault(); save(); }} style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
          <input
            type="password" autoComplete="off" aria-label="Token del bot de Telegram"
            value={token} onChange={(e) => setToken(e.target.value)} placeholder="Token de @BotFather"
            style={{ flex: 1, minWidth: '180px', background: '#F5F5F5', border: '1px solid #eee', borderRadius: '9px', padding: '9px 11px', fontSize: '13.5px', color: '#000', outline: 'none', boxSizing: 'border-box' }}
          />
          <button type="submit" disabled={busy || !token.trim()} style={{ ...btn, border: 'none', fontWeight: 800, color: '#000', background: busy || !token.trim() ? '#e0e0e0' : '#C8FF00' }}>
            {busy ? 'Validando…' : 'Guardar y conectar'}
          </button>
        </form>
      )}

      {note && <p role="status" style={{ fontSize: '12.5px', fontWeight: 700, margin: 0, color: note.ok ? '#1a7a3a' : '#E53935' }}>{note.text}</p>}
    </div>
  );
}
