'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ChannelBadge } from '@/components/ui/ChannelBadge';
import { fetchWithTimeout } from '@/lib/fetchWithTimeout';
import { getSupabaseBrowser } from '@/lib/supabase-browser';
import { buttonLink, MAX_BUTTON_TEXT, MAX_TEXT, MAX_TEXT_WITH_PHOTO, photoProblem, postProblem, type PostStatus } from '@/lib/telegram/channel-post';

type Channel = { id: string; title: string; username: string | null };
type Post = {
  id: string; text: string; button_text: string | null; button_url: string | null; has_photo: boolean; photo_url: string | null;
  status: PostStatus; error: string | null; created_at: string; by: string | null; channel: string; link: string | null;
};

const STATUS: Record<PostStatus, { label: string; color: string; bg: string }> = {
  publicada:  { label: 'Publicada',  color: '#1a7a3a', bg: '#e3f6e8' },
  fallida:    { label: 'Falló',      color: '#b3261e', bg: '#fde7e6' },
  a_revisar:  { label: 'A revisar',  color: '#8a5a00', bg: '#fff1cf' },
  enviando:   { label: 'Enviando…',  color: '#555',    bg: '#eee' },
  programada: { label: 'Programada', color: '#1d4e89', bg: '#e3eefb' },
  cancelada:  { label: 'Cancelada',  color: '#777',    bg: '#eee' },
};

const label: React.CSSProperties = { fontSize: '11px', fontWeight: 800, letterSpacing: '0.07em', textTransform: 'uppercase', color: '#999' };
const input: React.CSSProperties = { width: '100%', background: '#F5F5F5', border: '1px solid #eee', borderRadius: '10px', padding: '11px 12px', fontSize: '14px', color: '#000', outline: 'none', boxSizing: 'border-box', font: 'inherit' };
const plain: React.CSSProperties = { border: '1px solid #e0e0e0', background: '#fff', color: '#555', borderRadius: '10px', padding: '10px 16px', fontSize: '13px', fontWeight: 800, cursor: 'pointer' };
const main = (off: boolean): React.CSSProperties => ({ ...plain, border: 'none', background: off ? '#e0e0e0' : '#1a1a1a', color: off ? '#888' : '#C8FF00', cursor: off ? 'not-allowed' : 'pointer' });

const when = (iso: string) => new Date(iso).toLocaleString('es-AR', {
  timeZone: 'America/Argentina/Buenos_Aires', day: '2-digit', month: '2-digit', year: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
});

// Cómo se va a ver. El link del botón va escrito completo, aunque en Telegram no se vea.
function Preview({ text, photo, button, url }: { text: string; photo: string | null; button: string; url: string | null }) {
  return (
    <div data-testid="preview" style={{ background: '#d5e4ee', borderRadius: '16px', padding: '14px' }}>
      <div style={{ background: '#fff', borderRadius: '14px', overflow: 'hidden', maxWidth: '380px', boxShadow: '0 1px 2px rgba(0,0,0,0.12)' }}>
        {/* eslint-disable-next-line @next/next/no-img-element */}
        {photo && <img src={photo} alt="Foto de la publicación" style={{ display: 'block', width: '100%', maxHeight: '320px', objectFit: 'contain', background: '#f2f2f2' }} />}
        {text && <p style={{ margin: 0, padding: '10px 13px', fontSize: '14.5px', lineHeight: 1.45, color: '#111', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{text}</p>}
      </div>
      {button && <div style={{ maxWidth: '380px', marginTop: '5px', background: 'rgba(60,90,115,0.55)', color: '#fff', borderRadius: '10px', padding: '10px', textAlign: 'center', fontSize: '14px', fontWeight: 700, boxSizing: 'border-box', overflowWrap: 'anywhere' }}>{button} ↗</div>}
      {button && (
        <p data-testid="preview-link" style={{ margin: '8px 0 0', fontSize: '12.5px', color: '#2b3a45', overflowWrap: 'anywhere' }}>
          El botón abre: <b>{url ?? 'link no válido'}</b>
        </p>
      )}
    </div>
  );
}

export default function CanalClient() {
  const [channel, setChannel] = useState<Channel | null>(null);
  const [posts,   setPosts]   = useState<Post[] | null>(null);
  const [more,    setMore]    = useState(false);
  const [loadError, setLoadError] = useState('');

  const [text,       setText]       = useState('');
  const [photo,      setPhoto]      = useState<{ file: File; url: string } | null>(null);
  const [buttonText, setButtonText] = useState('');
  const [buttonUrl,  setButtonUrl]  = useState('');
  const [confirming, setConfirming] = useState(false);
  const [sending,    setSending]    = useState(false);
  const [note,       setNote]       = useState<{ ok: boolean; text: string } | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  // Identifica ESTE contenido. Se renueva solo al cambiarlo o al saber cómo salió: si se
  // corta la conexión y se vuelve a tocar Publicar, el servidor reconoce que es la misma.
  const attempt = useRef<{ id: string; photoPath: string | null } | null>(null);
  const busy = useRef(false);

  const load = useCallback(async (before?: string) => {
    try {
      const res = await fetchWithTimeout(`/api/canal${before ? `?before=${encodeURIComponent(before)}` : ''}`, { cache: 'no-store' });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data) { setLoadError(data?.error ?? 'No se pudo leer el canal.'); return; }
      setLoadError('');
      setChannel(data.channel);
      setMore(data.more);
      setPosts((prev) => (before ? [...(prev ?? []), ...data.posts] : data.posts));
    } catch {
      setLoadError('Error de red. Probá de nuevo.');
    }
  }, []);
  useEffect(() => { load(); }, [load]);
  useEffect(() => () => { if (photo) URL.revokeObjectURL(photo.url); }, [photo]);

  function edit(change: () => void) {
    attempt.current = null; setNote(null); change();
  }

  function pickPhoto(file: File | undefined) {
    if (fileRef.current) fileRef.current.value = '';
    if (!file) return;
    const problem = photoProblem(file.type, file.size);
    if (problem) { setNote({ ok: false, text: problem }); return; }
    edit(() => setPhoto({ file, url: URL.createObjectURL(file) }));
  }

  async function uploadPhoto(file: File): Promise<string> {
    const offline = 'No se pudo subir la foto y no se publicó nada. Revisá tu conexión y probá de nuevo.';
    const res = await fetchWithTimeout('/api/canal/photo', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ type: file.type, size: file.size }),
    }).catch(() => null);
    const data = await res?.json().catch(() => null);
    if (!res?.ok || !data?.path) throw new Error(data?.error ?? offline);
    const storage = getSupabaseBrowser()?.storage.from('canal-promos');
    const up = await storage?.uploadToSignedUrl(data.path, data.token, file, { contentType: file.type }).catch(() => null);
    if (!up || up.error) throw new Error(offline);
    return data.path;
  }

  async function publish() {
    if (busy.current || !channel) return;
    busy.current = true;
    setSending(true); setNote(null);
    const current = attempt.current ??= { id: crypto.randomUUID(), photoPath: null };
    try {
      if (photo && !current.photoPath) current.photoPath = await uploadPhoto(photo.file);
      const res = await fetchWithTimeout('/api/canal', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ requestId: current.id, channelId: channel.id, text, photoPath: current.photoPath, buttonText, buttonUrl }),
      }, 70_000).catch(() => null);
      const data = await res?.json().catch(() => null);
      if (!data) throw new Error('Se cortó la conexión y no se sabe si salió. Mirá el historial: si no figura, volvé a tocar Publicar, que no se duplica.');
      if (!data.post) throw new Error(data.error ?? 'No se pudo publicar.');

      const post: Post = data.post;
      if (post.status === 'enviando') setNote({ ok: false, text: 'Todavía se está publicando. Mirá el historial en un momento.' });
      else {
        attempt.current = null;
        setNote(post.status === 'publicada' ? { ok: true, text: `Publicado en "${post.channel}".` } : { ok: false, text: post.error ?? 'No se pudo publicar.' });
      }
      if (post.status === 'publicada') { setText(''); setPhoto(null); setButtonText(''); setButtonUrl(''); }
    } catch (err) {
      setNote({ ok: false, text: (err as Error).message });
    }
    setConfirming(false);
    setSending(false);
    busy.current = false;
    load();
  }

  const problem = postProblem({ text, hasPhoto: !!photo, buttonText, buttonUrl });
  const empty = !text.trim() && !photo && !buttonText.trim() && !buttonUrl.trim();
  const max = photo ? MAX_TEXT_WITH_PHOTO : MAX_TEXT;
  const length = text.trim().length;
  // Lo mismo que quedó a revisar: puede estar ya en el canal.
  const maybeSent = posts?.find((p) => p.status === 'a_revisar' && p.text === text.trim() && p.has_photo === !!photo);
  const preview = <Preview text={text.trim()} photo={photo?.url ?? null} button={buttonText.trim()} url={buttonLink(buttonUrl)} />;

  if (!posts) return <p style={{ color: loadError ? '#c0392b' : '#999', fontSize: '14px' }}>{loadError || 'Cargando…'}</p>;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '22px' }}>
      {!channel ? (
        <p style={{ margin: 0, background: '#fff5da', border: '1px solid #e6c15a', borderRadius: '12px', padding: '14px', fontSize: '14px', color: '#6b4e00' }}>
          Todavía no hay un canal conectado. Lo conecta el administrador de IRIS.
        </p>
      ) : (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '22px' }}>
          <div style={{ flex: '1 1 320px', minWidth: 0, display: 'flex', flexDirection: 'column', gap: '14px' }}>
            <div style={{ fontSize: '15px', fontWeight: 800, color: '#111' }}>
              <span style={{ ...label, display: 'block', marginBottom: '5px' }}>Se publica en</span>
              <ChannelBadge telegram label={channel.title} size={18} />
            </div>
            <div>
              <label htmlFor="canal-texto" style={label}>Texto</label>
              <textarea id="canal-texto" value={text} onChange={(e) => edit(() => setText(e.target.value))} rows={7} disabled={sending} style={{ ...input, resize: 'vertical', marginTop: '5px' }} />
              <div style={{ textAlign: 'right', fontSize: '12px', fontWeight: 700, color: length > max ? '#c0392b' : '#999' }}>{length} / {max}</div>
            </div>
            <div style={{ display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }}>
              <input ref={fileRef} type="file" accept="image/jpeg,image/png,image/webp" aria-label="Foto" onChange={(e) => pickPhoto(e.target.files?.[0])} style={{ display: 'none' }} />
              <button type="button" onClick={() => fileRef.current?.click()} disabled={sending} style={plain}>{photo ? 'Cambiar foto' : '📷 Agregar foto'}</button>
              {photo && <button type="button" onClick={() => edit(() => setPhoto(null))} disabled={sending} style={plain}>Quitar foto</button>}
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '7px' }}>
              <span style={label}>Botón con link (opcional)</span>
              <input aria-label="Texto del botón" value={buttonText} maxLength={MAX_BUTTON_TEXT} onChange={(e) => edit(() => setButtonText(e.target.value))} disabled={sending} placeholder="Texto del botón" style={input} />
              <input aria-label="Link del botón" type="url" inputMode="url" value={buttonUrl} onChange={(e) => edit(() => setButtonUrl(e.target.value))} disabled={sending} placeholder="https://…" style={input} />
            </div>
          </div>
          <div style={{ flex: '1 1 300px', minWidth: 0, display: 'flex', flexDirection: 'column', gap: '12px' }}>
            <span style={label}>Vista previa</span>
            {empty ? <p style={{ margin: 0, fontSize: '13.5px', color: '#999' }}>Acá vas a ver cómo queda.</p> : preview}
            {!empty && problem && <p style={{ margin: 0, fontSize: '13px', fontWeight: 700, color: '#b45309' }}>{problem}</p>}
            <button type="button" disabled={!!problem || sending} onClick={() => { setNote(null); setConfirming(true); }} style={{ ...main(!!problem || sending), alignSelf: 'flex-start' }}>Revisar y publicar</button>
          </div>
        </div>
      )}

      {note && <p role="status" style={{ margin: 0, fontSize: '14px', fontWeight: 700, color: note.ok ? '#1a7a3a' : '#c0392b' }}>{note.text}</p>}

      <section style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <h2 style={{ margin: 0, fontSize: '16px', fontWeight: 900, color: '#111' }}>Historial</h2>
          <button type="button" onClick={() => load()} style={{ ...plain, padding: '7px 12px', fontSize: '12px' }}>Actualizar</button>
        </div>
        {loadError && <p style={{ margin: 0, fontSize: '13px', color: '#c0392b' }}>{loadError}</p>}
        {posts.length === 0 && <p style={{ margin: 0, fontSize: '13.5px', color: '#999' }}>Todavía no se publicó nada.</p>}
        {posts.map((p) => {
          const s = STATUS[p.status];
          return (
            <article key={p.id} data-testid="post" style={{ border: '1px solid #eee', borderRadius: '14px', padding: '13px 14px', display: 'flex', gap: '12px' }}>
              {/* eslint-disable-next-line @next/next/no-img-element */}
              {p.photo_url && <img src={p.photo_url} alt="Foto publicada" loading="lazy" style={{ width: '64px', height: '64px', objectFit: 'cover', borderRadius: '10px', flexShrink: 0 }} />}
              <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: '5px' }}>
                <div style={{ display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap', fontSize: '12px', color: '#777' }}>
                  <span style={{ background: s.bg, color: s.color, borderRadius: '999px', padding: '3px 10px', fontWeight: 800 }}>{s.label}</span>
                  <span>{when(p.created_at)} · {p.by ?? 'Sin nombre'} · {p.channel}</span>
                </div>
                <p style={{ margin: 0, fontSize: '13.5px', color: '#222', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', display: '-webkit-box', WebkitLineClamp: 4, WebkitBoxOrient: 'vertical', overflow: 'hidden' }}>{p.text || (p.has_photo ? '📷 Foto sin texto' : '')}</p>
                {p.button_text && <span style={{ fontSize: '12.5px', color: '#555', overflowWrap: 'anywhere' }}>Botón: <b>{p.button_text}</b> → {p.button_url}</span>}
                {p.error && <span style={{ fontSize: '12.5px', fontWeight: 700, color: s.color }}>{p.error}</span>}
                {p.link && <a href={p.link} target="_blank" rel="noopener noreferrer" style={{ fontSize: '12.5px', fontWeight: 700, color: '#1d6fa5' }}>Ver en Telegram</a>}
              </div>
            </article>
          );
        })}
        {more && <button type="button" onClick={() => load(posts[posts.length - 1].created_at)} style={{ ...plain, alignSelf: 'center' }}>Ver más</button>}
      </section>

      {confirming && channel && (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.45)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 1000, padding: '16px' }}>
          <div role="dialog" aria-modal="true" aria-labelledby="canal-confirmar" style={{ background: '#fff', borderRadius: '18px', padding: '20px', width: '100%', maxWidth: '460px', maxHeight: '90vh', overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: '12px', boxSizing: 'border-box' }}>
            <h3 id="canal-confirmar" style={{ margin: 0, fontSize: '17px', fontWeight: 900, color: '#111', overflowWrap: 'anywhere' }}>¿Publicar ahora en &quot;{channel.title}&quot;?</h3>
            <p style={{ margin: 0, fontSize: '13px', color: '#666' }}>{channel.username ? `Canal público @${channel.username}.` : 'Canal privado.'} Lo van a ver todos los suscriptores.</p>
            {preview}
            {maybeSent && <p style={{ margin: 0, fontSize: '13px', fontWeight: 700, color: '#b3261e' }}>Ojo: ya hay una igual "a revisar" ({when(maybeSent.created_at)}). Fijate en el canal antes, para no repetirla.</p>}
            <div style={{ display: 'flex', gap: '8px', justifyContent: 'flex-end' }}>
              <button type="button" onClick={() => setConfirming(false)} disabled={sending} style={plain}>Cancelar</button>
              <button type="button" onClick={publish} disabled={sending} style={main(sending)}>{sending ? 'Publicando…' : 'Publicar'}</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
