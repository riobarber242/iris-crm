'use client';

import React, { useEffect, useState } from 'react';
import { TelegramIcon } from '@/components/ui/TelegramIcon';

// Sección "Canal de promos" del modal de un cliente (Admin → Clientes). Solo aparece en los
// clientes habilitados. El token se manda una vez y no vuelve.

type Connected = { chat_id: number; title: string; username: string | null };
type Found = Connected & { members: number | null; added_by: string | null };
type View = { enabled: boolean; bot_username?: string | null; channel?: Connected | null; scheduled?: number };
type Open = 'token' | 'remove' | 'find' | null;

const btn: React.CSSProperties = {
  border: '1px solid #e0e0e0', background: '#fff', color: '#555', borderRadius: '8px',
  padding: '8px 12px', fontSize: '12px', fontWeight: 700, cursor: 'pointer', whiteSpace: 'nowrap',
};
const input: React.CSSProperties = {
  flex: 1, minWidth: '150px', background: '#F5F5F5', border: '1px solid #eee', borderRadius: '9px',
  padding: '9px 11px', fontSize: '13.5px', color: '#000', outline: 'none', boxSizing: 'border-box',
};
const main = (off: boolean): React.CSSProperties => ({ ...btn, border: 'none', fontWeight: 800, color: '#000', background: off ? '#e0e0e0' : '#C8FF00' });
const small: React.CSSProperties = { fontSize: '12px', color: '#77796c', margin: 0, lineHeight: 1.5 };
const kind = (c: Connected) => (c.username ? `público · @${c.username}` : 'privado');

export default function AdminTenantChannel({ tenantId }: { tenantId: string }) {
  const base = `/api/tenants/${tenantId}/telegram-channel`;
  const [view, setView] = useState<View | null>(null);
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState<Open>(null);
  const [token, setToken] = useState('');
  const [name, setName] = useState('');
  const [found, setFound] = useState<{ channels: Found[]; problems: { title: string; error: string }[]; scheduled: number } | null>(null);
  const [chosen, setChosen] = useState<Found | null>(null);
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);

  // Una llamada a la API con su estado de carga y su error. null = falló.
  async function call(url: string, method = 'GET', body?: object): Promise<any | null> {
    setBusy(true); setNote(null);
    try {
      const res = await fetch(url, {
        cache: 'no-store', method,
        ...(body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
      });
      const data = await res.json().catch(() => null);
      if (res.ok && data) return data;
      setNote({ ok: false, text: data?.error ?? 'No se pudo completar. Reintentá.' });
    } catch {
      setNote({ ok: false, text: 'Error de red.' });
    } finally {
      setBusy(false);
    }
    return null;
  }

  useEffect(() => {
    call(base).then((d) => { if (d) setView(d); });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tenantId]);

  function toggle(next: Open) {
    setOpen(next); setToken(''); setName(''); setFound(null); setChosen(null); setNote(null);
  }

  async function saveToken() {
    const d: View | null = await call(base, 'POST', { bot_token: token.trim() });
    if (!d) return;
    setView(d); toggle(null);
    setNote({ ok: true, text: `Bot @${d.bot_username} guardado. Agregalo al canal como administrador, solo con "Publicar mensajes", y tocá "${d.channel ? 'Cambiar canal' : 'Conectar canal'}".` });
  }

  async function remove() {
    const d = await call(base, 'DELETE');
    if (!d) return;
    setView(d); toggle(null); setNote({ ok: true, text: 'Bot quitado y canal desconectado. El historial queda guardado.' });
  }

  async function find(username: string) {
    setChosen(null); setFound(null);
    const d = await call(`${base}/find`, 'POST', username ? { username } : {});
    if (d) setFound(d);
  }

  async function connect(c: Found) {
    const d = await call(`${base}/connect`, 'POST', { chat_id: c.chat_id, title: c.title });
    if (!d) return;
    setView((v) => v && { ...v, channel: d.channel });
    toggle(null); setNote({ ok: true, text: `Listo: las publicaciones salen en "${d.channel.title}".` });
  }

  // En los clientes sin la función no se muestra nada.
  if (!view?.enabled) {
    return view || !note ? null : <p role="status" style={{ fontSize: '12.5px', fontWeight: 700, margin: 0, color: '#E53935' }}>Canal de promos: {note.text}</p>;
  }

  const { bot_username: bot, channel } = view;
  const noToken = busy || !token.trim();

  return (
    <div data-testid="admin-channel" style={{ display: 'flex', flexDirection: 'column', gap: '10px', borderTop: '1px solid #f0f0f0', paddingTop: '14px' }}>
      <h3 style={{ margin: 0, fontSize: '11px', fontWeight: 800, letterSpacing: '0.08em', textTransform: 'uppercase', color: '#999', display: 'flex', alignItems: 'center', gap: '7px' }}>
        <TelegramIcon size={15} /> Canal de promos
      </h3>

      <div style={{ background: '#F8F8F8', border: '1px solid #eee', borderRadius: '14px', padding: '13px 14px', display: 'flex', flexDirection: 'column', gap: '8px' }}>
        {channel
          ? <div><b style={{ fontSize: '15px', color: '#000', overflowWrap: 'anywhere' }}>{channel.title}</b> <span style={{ fontSize: '12px', color: '#97998c' }}>{kind(channel)}</span></div>
          : <b style={{ fontSize: '13.5px', color: '#9a6b00' }}>{bot ? 'Falta conectar el canal.' : 'Falta cargar el bot.'}</b>}
        {bot && <span style={{ fontSize: '12px', color: '#97998c' }}>bot @{bot}</span>}
        {!bot && <p style={small}>Usá un bot nuevo de @BotFather, solo para el canal. No uses los de atención.</p>}

        <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
          {open ? (
            <button type="button" onClick={() => toggle(null)} disabled={busy} style={btn}>Cancelar</button>
          ) : (
            <>
              {bot && <button type="button" onClick={() => { toggle('find'); find(''); }} disabled={busy} style={btn}>{channel ? 'Cambiar canal' : 'Conectar canal'}</button>}
              <button type="button" onClick={() => toggle('token')} disabled={busy} style={btn}>{bot ? 'Cambiar token' : 'Cargar bot'}</button>
              {bot && <button type="button" onClick={() => toggle('remove')} disabled={busy} style={{ ...btn, color: '#d33', borderColor: '#f0b0b0' }}>Quitar</button>}
            </>
          )}
          {open === 'remove' && (
            <button type="button" onClick={remove} disabled={busy} style={{ ...btn, background: '#E53935', color: '#fff', borderColor: '#E53935' }}>Sí, quitar bot y canal</button>
          )}
        </div>

        {open === 'remove' && !!view.scheduled && (
          <p style={{ ...small, color: '#b45309', fontWeight: 700 }}>{view.scheduled === 1 ? 'Hay 1 publicación programada y no va' : `Hay ${view.scheduled} publicaciones programadas y no van`} a salir.</p>
        )}

        {open === 'token' && (
          <form onSubmit={(e) => { e.preventDefault(); saveToken(); }} style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
            <input
              type="password" autoComplete="off" aria-label="Token del bot del canal"
              value={token} onChange={(e) => setToken(e.target.value)} placeholder="Token de @BotFather" style={input}
            />
            <button type="submit" disabled={noToken} style={main(noToken)}>{busy ? 'Validando…' : 'Guardar token'}</button>
          </form>
        )}

        {open === 'find' && !chosen && (
          <>
            {busy && <p style={small}>Buscando canales…</p>}
            {found?.channels.map((c) => (
              <button
                key={c.chat_id} type="button" onClick={() => setChosen(c)} disabled={busy}
                style={{ textAlign: 'left', background: '#fff', border: '1px solid #e3e3e3', borderRadius: '12px', padding: '11px 12px', cursor: 'pointer', font: 'inherit', color: '#111' }}
              >
                <b style={{ fontSize: '14px', overflowWrap: 'anywhere' }}>{c.title}</b>
                <span style={{ ...small, display: 'block' }}>
                  {kind(c)}{c.members !== null && ` · ${c.members} suscriptores`}{c.added_by && ` · bot agregado por ${c.added_by}`}{c.chat_id === channel?.chat_id && ' · conectado ahora'}
                </span>
              </button>
            ))}
            {found?.problems.map((p, i) => <p key={i} style={{ ...small, color: '#b45309' }}><b>{p.title}:</b> {p.error}</p>)}
            {found && !found.channels.length && !found.problems.length && (
              <p style={small}>No encontré canales. Si @{bot} ya está en el canal, sacalo y volvé a agregarlo como administrador, aunque lo hayas agregado recién. Si no está, agregalo. Después tocá &quot;Buscar canales&quot;.</p>
            )}
            <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
              <button type="button" onClick={() => find('')} disabled={busy} style={btn}>Buscar canales</button>
              <form onSubmit={(e) => { e.preventDefault(); find(name.trim()); }} style={{ display: 'flex', gap: '8px', flex: 1, minWidth: '230px' }}>
                <input aria-label="Nombre del canal público" value={name} onChange={(e) => setName(e.target.value)} placeholder="o @nombre, si es público" style={input} />
                <button type="submit" disabled={busy || !name.trim()} style={btn}>Buscar</button>
              </form>
            </div>
          </>
        )}

        {chosen && (
          <div role="alertdialog" aria-label="Confirmar canal" style={{ background: '#fff', border: '2px solid #111', borderRadius: '12px', padding: '12px 14px', display: 'flex', flexDirection: 'column', gap: '8px' }}>
            <span style={small}>¿Conectar este canal?</span>
            <b style={{ fontSize: '17px', color: '#000', overflowWrap: 'anywhere' }}>{chosen.title}</b>
            <span style={small}>{kind(chosen)}{chosen.members !== null && ` · ${chosen.members} suscriptores`}</span>
            {channel && channel.chat_id !== chosen.chat_id && <p style={small}>Reemplaza a &quot;{channel.title}&quot;. Su historial queda guardado y podés volver cuando quieras.</p>}
            {channel && channel.chat_id !== chosen.chat_id && !!found?.scheduled && (
              <p style={{ ...small, color: '#b45309', fontWeight: 700 }}>
                {found.scheduled === 1 ? 'Hay 1 publicación programada: no va' : `Hay ${found.scheduled} publicaciones programadas: no van`} a salir en &quot;{chosen.title}&quot; sin confirmarlo en la sección Canal.
              </p>
            )}
            <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
              <button type="button" onClick={() => connect(chosen)} disabled={busy} style={main(busy)}>{busy ? 'Conectando…' : 'Sí, conectar'}</button>
              <button type="button" onClick={() => setChosen(null)} disabled={busy} style={btn}>Elegir otro</button>
            </div>
          </div>
        )}
      </div>

      {note && <p role="status" style={{ fontSize: '12.5px', fontWeight: 700, margin: 0, color: note.ok ? '#1a7a3a' : '#E53935' }}>{note.text}</p>}
    </div>
  );
}
