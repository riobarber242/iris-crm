'use client';

import React, { useEffect, useState } from 'react';
import { TelegramIcon } from '@/components/ui/TelegramIcon';

// Sección "Telegram" del modal de un cliente (Admin → Clientes): las cuentas del cliente,
// cada una con su bot. El token se manda una vez y no vuelve.

type Account = {
  id: string;
  label: string | null;
  bot_username: string | null;
  connected: boolean;
  can_reply: boolean;
  account_name: string | null;
  account_username: string | null;
};
type View = { max: number; accounts: Account[]; saved_id?: string };
type Open = { id: string; what: 'token' | 'label' | 'remove' } | 'add' | null;

const btn: React.CSSProperties = {
  border: '1px solid #e0e0e0', background: '#fff', color: '#555', borderRadius: '8px',
  padding: '8px 12px', fontSize: '12px', fontWeight: 700, cursor: 'pointer', whiteSpace: 'nowrap',
};
const input: React.CSSProperties = {
  flex: 1, minWidth: '150px', background: '#F5F5F5', border: '1px solid #eee', borderRadius: '9px',
  padding: '9px 11px', fontSize: '13.5px', color: '#000', outline: 'none', boxSizing: 'border-box',
};
const submit = (off: boolean): React.CSSProperties => ({ ...btn, border: 'none', fontWeight: 800, color: '#000', background: off ? '#e0e0e0' : '#C8FF00' });

function statusText(a: Account): string {
  if (a.connected) {
    return `Conectado a ${a.account_name ?? 'la cuenta'}${a.account_username ? ` (@${a.account_username})` : ''}${a.can_reply ? '' : ' · sin permiso para responder'}`;
  }
  return a.account_name
    ? `Desconectado de ${a.account_name}. Volvé a conectarlo desde esa cuenta.`
    : 'Falta conectarlo a la cuenta: Telegram → Ajustes → Telegram Business → Chatbots.';
}

export default function AdminTenantTelegram({ tenantId }: { tenantId: string }) {
  const base = `/api/tenants/${tenantId}/telegram`;
  const [view, setView] = useState<View | null>(null);
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState<Open>(null); // una sola cosa abierta a la vez
  const [token, setToken] = useState('');
  const [label, setLabel] = useState('');
  // Aviso de la última acción; id null = general.
  const [note, setNote] = useState<{ id: string | null; ok: boolean; text: string } | null>(null);

  // Una llamada a la API con su estado de carga y su error. null = falló.
  async function call(id: string | null, url: string, method = 'GET', body?: object): Promise<any | null> {
    setBusy(true); setNote(null);
    try {
      const res = await fetch(url, {
        cache: 'no-store', method,
        ...(body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
      });
      const data = await res.json().catch(() => null);
      if (res.ok) return data;
      setNote({ id, ok: false, text: data?.error ?? 'No se pudo completar. Reintentá.' });
    } catch {
      setNote({ id, ok: false, text: 'Error de red.' });
    } finally {
      setBusy(false);
    }
    return null;
  }

  useEffect(() => {
    call(null, base).then((d) => { if (d) setView(d); });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tenantId]);

  function toggle(next: Open, initialLabel = '') {
    setOpen(next); setToken(''); setLabel(initialLabel); setNote(null);
  }

  function done(d: View, id: string | null, text: string) {
    setView(d); toggle(null); setNote({ id, ok: true, text });
  }

  // id null = cuenta nueva.
  async function saveToken(id: string | null) {
    const d: View | null = await call(id, base, 'POST', { bot_token: token.trim(), ...(id ? { account_id: id } : { label: label.trim() }) });
    if (!d) return;
    const saved = d.accounts.find((a) => a.id === d.saved_id);
    done(d, d.saved_id ?? null, saved?.connected
      ? 'Token guardado. La cuenta está conectada.'
      : `Bot @${saved?.bot_username} guardado. Ahora conectalo a la cuenta en Telegram → Ajustes → Telegram Business → Chatbots.`);
  }

  async function rename(id: string) {
    const d = await call(id, base, 'PATCH', { account_id: id, label: label.trim() });
    if (d) done(d, id, 'Nombre guardado.');
  }

  async function remove(a: Account) {
    const d = await call(a.id, `${base}?account=${a.id}`, 'DELETE');
    if (d) done(d, null, `${a.label ?? 'Cuenta'} quitada. Las conversaciones quedan guardadas.`);
  }

  async function verify(id: string) {
    const d = await call(id, `${base}/verify`, 'POST', { account_id: id });
    if (!d) return;
    const fresh = await call(id, base); // la conexión pudo haber cambiado con el modal abierto
    if (fresh) setView(fresh);
    setNote({ id, ok: !!d.ok, text: d.ok ? d.summary : d.error });
  }

  const noteFor = (id: string | null) => note?.id === id && (
    <p role="status" style={{ fontSize: '12.5px', fontWeight: 700, margin: 0, color: note.ok ? '#1a7a3a' : '#E53935' }}>{note.text}</p>
  );
  const tokenInput = (
    <input
      type="password" autoComplete="off" aria-label="Token del bot de Telegram"
      value={token} onChange={(e) => setToken(e.target.value)} placeholder="Token de @BotFather" style={input}
    />
  );
  const labelInput = (
    <input
      aria-label="Nombre de la cuenta" maxLength={40}
      value={label} onChange={(e) => setLabel(e.target.value)} placeholder="Nombre (ej.: Iris Club 2)" style={input}
    />
  );
  const noToken = busy || !token.trim();
  const noLabel = busy || !label.trim();
  const full = !!view && view.accounts.length >= view.max;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '10px', borderTop: '1px solid #f0f0f0', paddingTop: '14px' }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '10px' }}>
        <h3 style={{ margin: 0, fontSize: '11px', fontWeight: 800, letterSpacing: '0.08em', textTransform: 'uppercase', color: '#999', display: 'flex', alignItems: 'center', gap: '7px' }}>
          <TelegramIcon size={15} /> Cuentas de Telegram
        </h3>
        {view && (
          <span style={{ fontSize: '12px', fontWeight: 800, color: full ? '#9a6b00' : '#555', background: full ? '#fff5da' : '#f5f5f5', border: `1px solid ${full ? '#e6c15a' : '#eaeaea'}`, borderRadius: '8px', padding: '4px 9px', fontVariantNumeric: 'tabular-nums' }}>
            {view.accounts.length} / {view.max}
          </span>
        )}
      </div>

      {!view && !note && <p style={{ color: '#999', fontSize: '13px', margin: 0 }}>Cargando…</p>}
      {view?.accounts.length === 0 && <p style={{ color: '#bbb', fontSize: '13px', margin: 0, fontStyle: 'italic' }}>Sin cuentas conectadas.</p>}

      {view?.accounts.map((a) => {
        const action = open && open !== 'add' && open.id === a.id ? open.what : null;
        return (
          <div key={a.id} style={{ background: '#F8F8F8', border: '1px solid #eee', borderRadius: '14px', padding: '13px 14px', display: 'flex', flexDirection: 'column', gap: '8px' }}>
            <div style={{ display: 'flex', alignItems: 'baseline', gap: '8px', flexWrap: 'wrap' }}>
              <b style={{ fontSize: '15px', color: '#000' }}>{a.label ?? '(sin nombre)'}</b>
              <span style={{ fontSize: '12px', color: '#97998c' }}>bot @{a.bot_username}</span>
            </div>
            <span style={{ fontSize: '12.5px', fontWeight: 600, color: a.connected && a.can_reply ? '#1a7a3a' : '#9a6b00' }}>{statusText(a)}</span>
            <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
              {action ? (
                <button type="button" onClick={() => toggle(null)} disabled={busy} style={btn}>Cancelar</button>
              ) : (
                <>
                  <button type="button" onClick={() => verify(a.id)} disabled={busy} style={btn}>Verificar</button>
                  <button type="button" onClick={() => toggle({ id: a.id, what: 'label' }, a.label ?? '')} disabled={busy} style={btn}>Cambiar nombre</button>
                  <button type="button" onClick={() => toggle({ id: a.id, what: 'token' })} disabled={busy} style={btn}>Cambiar token</button>
                  <button type="button" onClick={() => toggle({ id: a.id, what: 'remove' })} disabled={busy} style={{ ...btn, color: '#d33', borderColor: '#f0b0b0' }}>Quitar</button>
                </>
              )}
              {action === 'remove' && (
                <button type="button" onClick={() => remove(a)} disabled={busy} style={{ ...btn, background: '#E53935', color: '#fff', borderColor: '#E53935' }}>Sí, quitar {a.label}</button>
              )}
            </div>
            {action === 'label' && (
              <form onSubmit={(e) => { e.preventDefault(); rename(a.id); }} style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                {labelInput}
                <button type="submit" disabled={noLabel} style={submit(noLabel)}>{busy ? 'Guardando…' : 'Guardar'}</button>
              </form>
            )}
            {action === 'token' && (
              <form onSubmit={(e) => { e.preventDefault(); saveToken(a.id); }} style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                {tokenInput}
                <button type="submit" disabled={noToken} style={submit(noToken)}>{busy ? 'Validando…' : 'Guardar token'}</button>
              </form>
            )}
            {noteFor(a.id)}
          </div>
        );
      })}

      {open === 'add' ? (
        <form onSubmit={(e) => { e.preventDefault(); saveToken(null); }} style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', background: '#F8F8F8', border: '1px solid #eee', borderRadius: '14px', padding: '13px 14px' }}>
          {labelInput}
          {tokenInput}
          <button type="submit" disabled={noToken || noLabel} style={submit(noToken || noLabel)}>{busy ? 'Validando…' : 'Guardar y conectar'}</button>
          <button type="button" onClick={() => toggle(null)} disabled={busy} style={btn}>Cancelar</button>
        </form>
      ) : view && (
        <div>
          <button
            type="button" onClick={() => toggle('add')} disabled={full || busy}
            style={{ width: '100%', border: '1px dashed #d8d8d8', background: 'transparent', color: full ? '#bbb' : '#5a5c52', borderRadius: '12px', padding: '12px', fontSize: '13px', fontWeight: 800, cursor: full ? 'not-allowed' : 'pointer' }}
          >
            + Agregar cuenta de Telegram
          </button>
          {full && <p style={{ fontSize: '11.5px', color: '#97998c', textAlign: 'center', margin: '6px 0 0' }}>Cupo alcanzado ({view.max}). Subilo en Membresía.</p>}
        </div>
      )}

      {noteFor(null)}
    </div>
  );
}
