'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ChannelBadge } from '@/components/ui/ChannelBadge';
import { fetchWithTimeout } from '@/lib/fetchWithTimeout';
import { getSupabaseBrowser } from '@/lib/supabase-browser';
import { arLabel, arParts, arToISO, buttonLink, MAX_BUTTON_TEXT, MAX_TEXT, MAX_TEXT_WITH_PHOTO, photoProblem, postProblem, scheduleProblem, STEP_MINUTES, type PostStatus } from '@/lib/telegram/channel-post';
import { safePad } from '@/lib/safe-area';

type Channel = { id: string; title: string; username: string | null };
type Post = {
  id: string; text: string; button_text: string | null; button_url: string | null; has_photo: boolean; photo_url: string | null;
  status: PostStatus; error: string | null; at: string; by: string | null; edited_by: string | null; channel: string; channel_removed: boolean; link: string | null;
  scheduled_at: string | null; version: string; editable: boolean; deletable: boolean; in_channel: boolean;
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

const two = (n: number) => String(n).padStart(2, '0');
const HOURS = Array.from({ length: 24 }, (_, h) => two(h));
const MINUTES = Array.from({ length: 60 / STEP_MINUTES }, (_, i) => two(i * STEP_MINUTES));
// Propuesta al tocar "Programar": dentro de una hora, en punto o y media.
const inAnHour = () => arParts(Math.ceil((Date.now() + 60 * 60_000) / (30 * 60_000)) * 30 * 60_000);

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
  const [photo,      setPhoto]      = useState<{ file: File | null; url: string | null } | null>(null); // file null = la que ya tenía
  const [buttonText, setButtonText] = useState('');
  const [buttonUrl,  setButtonUrl]  = useState('');
  const [slot,       setSlot]       = useState<{ date: string; time: string } | null>(null); // null = publicar ahora
  const [editing,    setEditing]    = useState<Post | null>(null);
  const [scheduled,  setScheduled]  = useState<Post[]>([]);
  const [cursor,     setCursor]     = useState<string | null>(null);
  const [cancelling, setCancelling] = useState<string | null>(null);
  // refused: Telegram no la borró; se ofrece sacarla solo del historial.
  const [deleting,   setDeleting]   = useState<{ post: Post; error?: string; refused?: boolean } | null>(null);
  const [refresh,    setRefresh]    = useState<'' | 'loading' | 'done'>('');
  const [historyNote, setHistoryNote] = useState('');
  const formRef = useRef<HTMLDivElement>(null);
  // Se mira en la lista recién leída: el canal pudo cambiar con la edición abierta.
  const moving = !!editing && (scheduled.find((p) => p.id === editing.id) ?? editing).channel_removed;
  const [confirming, setConfirming] = useState(false);
  const [sending,    setSending]    = useState(false);
  const [note,       setNote]       = useState<{ ok: boolean; text: string } | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  // Identifica ESTE contenido. Se renueva solo al cambiarlo o al saber cómo salió: si se
  // corta la conexión y se vuelve a tocar Publicar, el servidor reconoce que es la misma.
  const attempt = useRef<{ id: string; photoPath: string | null } | null>(null);
  const busy = useRef(false);

  const load = useCallback(async (before?: string): Promise<boolean> => {
    try {
      const res = await fetchWithTimeout(`/api/canal${before ? `?before=${encodeURIComponent(before)}` : ''}`, { cache: 'no-store' });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data) { setLoadError(data?.error ?? 'No se pudo leer el canal.'); return false; }
      setLoadError('');
      setChannel(data.channel);
      setMore(data.more);
      setCursor(data.cursor);
      if (!before) setScheduled(data.scheduled);
      setPosts((prev) => (before ? [...(prev ?? []), ...data.posts] : data.posts));
      return true;
    } catch {
      setLoadError('Error de red. Probá de nuevo.');
      return false;
    }
  }, []);
  useEffect(() => { load(); }, [load]);
  useEffect(() => () => { if (photo?.file && photo.url) URL.revokeObjectURL(photo.url); }, [photo]);

  useEffect(() => {
    if (refresh !== 'done') return;
    const timer = setTimeout(() => setRefresh(''), 2500);
    return () => clearTimeout(timer);
  }, [refresh]);

  async function reload() {
    setRefresh('loading'); setHistoryNote('');
    setRefresh(await load() ? 'done' : ''); // si falló, se ve el motivo
  }

  async function deletePost() {
    if (!deleting || busy.current) return;
    busy.current = true; setSending(true);
    const { post, refused } = deleting;
    const res = await fetchWithTimeout(`/api/canal/${post.id}/eliminar`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ onlyHistory: !!refused }),
    }, 30_000).catch(() => null);
    const data = await res?.json().catch(() => null);
    if (data?.result) {
      setPosts((prev) => prev?.filter((p) => p.id !== post.id) ?? null);
      setScheduled((prev) => prev.filter((p) => p.id !== post.id));
      if (editing?.id === post.id) clear();
      setDeleting(null);
      setHistoryNote(data.result === 'telegram' ? `Eliminada de "${post.channel}" y del historial.`
        : data.result === 'ya_no_estaba' ? 'Ya no estaba en Telegram. Se sacó del historial.' : 'Se sacó del historial.');
    } else {
      setDeleting({ post, refused: refused || !!data?.onlyHistory, error: data?.error ?? 'Se cortó la conexión. Probá de nuevo: no pasa nada si ya se había borrado.' });
    }
    setSending(false); busy.current = false;
  }

  function edit(change: () => void) {
    attempt.current = null; setNote(null); change();
  }

  function clear() {
    attempt.current = null; setEditing(null); setSlot(null);
    setText(''); setPhoto(null); setButtonText(''); setButtonUrl('');
  }

  function startEdit(p: Post) {
    attempt.current = null; setNote(null); setCancelling(null); setEditing(p);
    setText(p.text); setButtonText(p.button_text ?? ''); setButtonUrl(p.button_url ?? '');
    setPhoto(p.has_photo ? { file: null, url: p.photo_url } : null);
    setSlot(scheduleProblem(p.scheduled_at!) ? inAnHour() : arParts(p.scheduled_at!)); // la hora vieja ya pasó
    formRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  async function cancelPost(p: Post) {
    if (busy.current) return;
    busy.current = true; setSending(true); setNote(null);
    const res = await fetchWithTimeout(`/api/canal/${p.id}`, { method: 'DELETE' }).catch(() => null);
    const data = await res?.json().catch(() => null);
    setNote(data?.ok ? { ok: true, text: 'Cancelada: no va a salir.' } : { ok: false, text: data?.error ?? 'Error de red. Fijate si sigue en Programadas.' });
    if (data?.ok && editing?.id === p.id) clear();
    setCancelling(null); setSending(false); busy.current = false;
    load();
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
    const at = slot && arToISO(slot.date, slot.time);
    const current = attempt.current ??= { id: crypto.randomUUID(), photoPath: null };
    try {
      if (photo?.file && !current.photoPath) current.photoPath = await uploadPhoto(photo.file);
      const res = await fetchWithTimeout(editing ? `/api/canal/${editing.id}` : '/api/canal', {
        method: editing ? 'PATCH' : 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          channelId: channel.id, text, buttonText, buttonUrl,
          // Sin photoPath, el servidor deja la foto que ya tenía.
          ...(editing && photo && !photo.file ? {} : { photoPath: current.photoPath }),
          ...(at ? { scheduledAt: at } : {}),
          ...(editing ? { version: editing.version, changeChannel: moving } : { requestId: current.id }),
        }),
      }, 70_000).catch(() => null);
      const data = await res?.json().catch(() => null);
      if (!data && at) throw new Error('Se cortó la conexión y no se sabe si se guardó. Fijate en Programadas antes de probar de nuevo.');
      if (!data) throw new Error('Se cortó la conexión y no se sabe si salió. Mirá el historial: si no figura, volvé a tocar Publicar, que no se duplica.');
      if (!data.post) throw new Error(data.error ?? 'No se pudo publicar.');

      const post: Post = data.post;
      if (post.status === 'programada') {
        clear();
        setNote({ ok: true, text: `${editing ? 'Cambio guardado' : 'Programada'}: sale el ${arLabel(post.scheduled_at!)} en "${post.channel}".` });
      } else if (post.status === 'enviando') setNote({ ok: false, text: 'Todavía se está publicando. Mirá el historial en un momento.' });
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
  const timeProblem = slot && scheduleProblem(arToISO(slot.date, slot.time));
  const blocked = problem ?? timeProblem;
  const empty = !text.trim() && !photo && !buttonText.trim() && !buttonUrl.trim();
  const max = photo ? MAX_TEXT_WITH_PHOTO : MAX_TEXT;
  const length = text.trim().length;
  // Lo mismo que quedó a revisar: puede estar ya en el canal.
  const maybeSent = posts?.find((p) => p.status === 'a_revisar' && !p.editable && p.text === text.trim() && p.has_photo === !!photo);
  const pendingIds = new Set(scheduled.map((p) => p.id));
  const history = posts?.filter((p) => !pendingIds.has(p.id)) ?? [];
  const missed = scheduled.filter((p) => p.status !== 'programada').length;
  const elsewhere = scheduled.filter((p) => p.status === 'programada' && p.channel_removed).length;
  const preview = <Preview text={text.trim()} photo={photo?.url ?? null} button={buttonText.trim()} url={buttonLink(buttonUrl)} />;

  if (!posts) return <p style={{ color: loadError ? '#c0392b' : '#999', fontSize: '14px' }}>{loadError || 'Cargando…'}</p>;

  const card = (p: Post) => {
    const s = STATUS[p.status];
    const upcoming = p.status === 'programada';
    return (
      <article key={p.id} data-testid={pendingIds.has(p.id) ? 'scheduled' : 'post'} style={{ border: `1px solid ${pendingIds.has(p.id) && (!upcoming || p.channel_removed) ? '#e6a09b' : '#eee'}`, borderRadius: '14px', padding: '13px 14px', display: 'flex', gap: '12px' }}>
        {/* eslint-disable-next-line @next/next/no-img-element */}
        {p.photo_url && <img src={p.photo_url} alt="Foto de la publicación" loading="lazy" style={{ width: '64px', height: '64px', objectFit: 'cover', borderRadius: '10px', flexShrink: 0 }} />}
        <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: '5px' }}>
          <div style={{ display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap', fontSize: '12px', color: '#777' }}>
            <span style={{ background: s.bg, color: s.color, borderRadius: '999px', padding: '3px 10px', fontWeight: 800 }}>{s.label}</span>
            {p.scheduled_at && pendingIds.has(p.id) && <b style={{ fontSize: '13.5px', color: '#111' }}>{when(p.scheduled_at)}</b>}
            <span>{!pendingIds.has(p.id) && `${when(p.at)} · `}{p.by ?? 'Sin nombre'}{p.edited_by && ` · editada por ${p.edited_by}`} · {p.channel}</span>
          </div>
          <p style={{ margin: 0, fontSize: '13.5px', color: '#222', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', display: '-webkit-box', WebkitLineClamp: 4, WebkitBoxOrient: 'vertical', overflow: 'hidden' }}>{p.text || (p.has_photo ? '📷 Foto sin texto' : '')}</p>
          {p.button_text && <span style={{ fontSize: '12.5px', color: '#555', overflowWrap: 'anywhere' }}>Botón: <b>{p.button_text}</b> → {p.button_url}</span>}
          {p.error && <span style={{ fontSize: '12.5px', fontWeight: 700, color: s.color }}>{p.error}</span>}
          {upcoming && p.channel_removed && <span style={{ fontSize: '12.5px', fontWeight: 700, color: '#b3261e' }}>No va a salir: &quot;{p.channel}&quot; ya no está conectado.{channel && ` Para mandarla a "${channel.title}", editala y confirmá.`}</span>}
          {p.link && <a href={p.link} target="_blank" rel="noopener noreferrer" style={{ fontSize: '12.5px', fontWeight: 700, color: '#1d6fa5' }}>Ver en Telegram</a>}
          {p.editable && pendingIds.has(p.id) && (
            <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', marginTop: '3px' }}>
              {cancelling === p.id ? (
                <>
                  <button type="button" onClick={() => cancelPost(p)} disabled={sending} style={{ ...plain, padding: '7px 12px', fontSize: '12px', background: '#b3261e', color: '#fff', border: '1px solid #b3261e' }}>{upcoming ? 'Sí, cancelarla' : 'Sí, descartarla'}</button>
                  <button type="button" onClick={() => setCancelling(null)} disabled={sending} style={{ ...plain, padding: '7px 12px', fontSize: '12px' }}>No</button>
                </>
              ) : (
                <>
                  {channel && <button type="button" onClick={() => startEdit(p)} disabled={sending} style={{ ...plain, padding: '7px 12px', fontSize: '12px' }}>{upcoming ? 'Editar' : 'Volver a programar'}</button>}
                  <button type="button" onClick={() => setCancelling(p.id)} disabled={sending} style={{ ...plain, padding: '7px 12px', fontSize: '12px', color: '#b3261e' }}>{upcoming ? 'Cancelar publicación' : 'Descartar'}</button>
                </>
              )}
            </div>
          )}
          {p.deletable && !(p.editable && pendingIds.has(p.id)) && (
            <button type="button" onClick={() => { setHistoryNote(''); setDeleting({ post: p }); }} disabled={sending} style={{ ...plain, alignSelf: 'flex-start', padding: '7px 12px', fontSize: '12px', color: '#b3261e', marginTop: '3px' }}>Eliminar</button>
          )}
        </div>
      </article>
    );
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '22px' }}>
      {(missed > 0 || elsewhere > 0) && (
        <p role="alert" style={{ margin: 0, background: '#fde7e6', border: '1px solid #e6a09b', borderRadius: '12px', padding: '13px 14px', fontSize: '14px', fontWeight: 700, color: '#8f1d17' }}>
          {missed > 0 && `${missed === 1 ? 'Hay 1 programada que no salió o hay que revisar' : `Hay ${missed} programadas que no salieron o hay que revisar`}. `}
          {elsewhere > 0 && `${elsewhere === 1 ? 'Hay 1 programada para un canal que ya no está conectado: no va' : `Hay ${elsewhere} programadas para un canal que ya no está conectado: no van`} a salir. `}
          Están abajo, en Programadas.
        </p>
      )}
      {!channel ? (
        <p style={{ margin: 0, background: '#fff5da', border: '1px solid #e6c15a', borderRadius: '12px', padding: '14px', fontSize: '14px', color: '#6b4e00' }}>
          Todavía no hay un canal conectado. Lo conecta el administrador de IRIS.
        </p>
      ) : (
        <div ref={formRef} style={{ display: 'flex', flexWrap: 'wrap', gap: '22px' }}>
          {editing && (
            <div style={{ flex: '1 1 100%', display: 'flex', gap: '10px', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', background: '#e3eefb', borderRadius: '12px', padding: '10px 14px', fontSize: '13.5px', fontWeight: 700, color: '#1d4e89' }}>
              <span>Editando la programada del {arLabel(editing.scheduled_at!)}</span>
              <button type="button" onClick={() => { clear(); setNote(null); }} disabled={sending} style={{ ...plain, padding: '7px 12px', fontSize: '12px' }}>Salir sin guardar</button>
            </div>
          )}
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
            <div style={{ display: 'flex', flexDirection: 'column', gap: '7px' }}>
              <span style={label}>Cuándo</span>
              {!editing && (
                <div style={{ display: 'flex', gap: '8px' }}>
                  <button type="button" aria-pressed={!slot} onClick={() => edit(() => setSlot(null))} disabled={sending} style={slot ? plain : main(false)}>Ahora</button>
                  <button type="button" aria-pressed={!!slot} onClick={() => edit(() => setSlot((s) => s ?? inAnHour()))} disabled={sending} style={slot ? main(false) : plain}>Programar</button>
                </div>
              )}
              {slot && (
                <div style={{ display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }}>
                  <input type="date" aria-label="Fecha" value={slot.date} min={arParts(Date.now()).date} onChange={(e) => edit(() => setSlot({ ...slot, date: e.target.value }))} disabled={sending} style={{ ...input, width: 'auto' }} />
                  <select aria-label="Hora" value={slot.time.slice(0, 2)} onChange={(e) => edit(() => setSlot({ ...slot, time: `${e.target.value}:${slot.time.slice(3)}` }))} disabled={sending} style={{ ...input, width: 'auto' }}>{HOURS.map((h) => <option key={h}>{h}</option>)}</select>
                  <b>:</b>
                  <select aria-label="Minutos" value={slot.time.slice(3)} onChange={(e) => edit(() => setSlot({ ...slot, time: `${slot.time.slice(0, 2)}:${e.target.value}` }))} disabled={sending} style={{ ...input, width: 'auto' }}>{MINUTES.map((m) => <option key={m}>{m}</option>)}</select>
                  <span style={{ fontSize: '12.5px', color: '#777' }}>hora argentina</span>
                </div>
              )}
            </div>
          </div>
          <div style={{ flex: '1 1 300px', minWidth: 0, display: 'flex', flexDirection: 'column', gap: '12px' }}>
            <span style={label}>Vista previa</span>
            {empty ? <p style={{ margin: 0, fontSize: '13.5px', color: '#999' }}>Acá vas a ver cómo queda.</p> : preview}
            {!empty && blocked && <p style={{ margin: 0, fontSize: '13px', fontWeight: 700, color: '#b45309' }}>{blocked}</p>}
            <button type="button" disabled={!!blocked || sending} onClick={() => { setNote(null); setConfirming(true); }} style={{ ...main(!!blocked || sending), alignSelf: 'flex-start' }}>{editing ? 'Revisar y guardar' : slot ? 'Revisar y programar' : 'Revisar y publicar'}</button>
          </div>
        </div>
      )}

      {note && <p role="status" style={{ margin: 0, fontSize: '14px', fontWeight: 700, color: note.ok ? '#1a7a3a' : '#c0392b' }}>{note.text}</p>}

      {scheduled.length > 0 && (
        <section style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
          <h2 style={{ margin: 0, fontSize: '16px', fontWeight: 900, color: '#111' }}>Programadas</h2>
          {scheduled.map(card)}
        </section>
      )}

      <section style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <h2 style={{ margin: 0, fontSize: '16px', fontWeight: 900, color: '#111' }}>Historial</h2>
          <button type="button" aria-live="polite" onClick={reload} disabled={refresh === 'loading'} style={{ ...plain, padding: '7px 12px', fontSize: '12px', minWidth: '112px', ...(refresh === 'done' ? { color: '#1a7a3a' } : {}) }}>
            {refresh === 'loading' ? 'Actualizando…' : refresh === 'done' ? 'Actualizado ✓' : 'Actualizar'}
          </button>
        </div>
        {historyNote && <p role="status" style={{ margin: 0, fontSize: '13.5px', fontWeight: 700, color: '#1a7a3a' }}>{historyNote}</p>}
        {loadError && <p style={{ margin: 0, fontSize: '13px', color: '#c0392b' }}>{loadError}</p>}
        {history.length === 0 && <p style={{ margin: 0, fontSize: '13.5px', color: '#999' }}>Todavía no se publicó nada.</p>}
        {history.map(card)}
        {more && <button type="button" onClick={() => load(cursor ?? undefined)} style={{ ...plain, alignSelf: 'center' }}>Ver más</button>}
      </section>

      {deleting && (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.45)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 1000, padding: safePad(16) }}>
          <div role="dialog" aria-modal="true" aria-labelledby="canal-eliminar" style={{ background: '#fff', borderRadius: '18px', padding: '20px', width: '100%', maxWidth: '420px', maxHeight: 'min(90vh, 100%)', overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: '12px', boxSizing: 'border-box' }}>
            <h3 id="canal-eliminar" style={{ margin: 0, fontSize: '17px', fontWeight: 900, color: '#111' }}>{deleting.refused ? '¿Sacarla solo del historial?' : '¿Eliminar esta publicación?'}</h3>
            <p style={{ margin: 0, background: '#f5f5f5', borderRadius: '10px', padding: '10px 12px', fontSize: '13.5px', color: '#222', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', maxHeight: '90px', overflowY: 'auto' }}>{deleting.post.text || '📷 Foto sin texto'}</p>
            {deleting.error && <p role="alert" style={{ margin: 0, fontSize: '13.5px', fontWeight: 700, color: '#b3261e' }}>{deleting.error}</p>}
            <p style={{ margin: 0, fontSize: '13.5px', color: '#555' }}>
              {deleting.refused ? <>En Telegram, la publicación en &quot;{deleting.post.channel}&quot; va a <b>seguir visible</b>.</>
                : deleting.post.in_channel ? <>Se borra del canal <b>&quot;{deleting.post.channel}&quot;</b> para todos y sale del historial. No se puede deshacer.</>
                : deleting.post.status === 'a_revisar' ? <>Sale solo del historial. No se sabe si llegó a &quot;{deleting.post.channel}&quot;: fijate y, si está, borrala ahí.</>
                : 'No está en el canal: sale solo del historial.'}
            </p>
            <div style={{ display: 'flex', gap: '8px', justifyContent: 'flex-end', flexWrap: 'wrap' }}>
              <button type="button" onClick={() => setDeleting(null)} disabled={sending} style={plain}>Cancelar</button>
              <button type="button" onClick={deletePost} disabled={sending} style={{ ...plain, border: '1px solid #b3261e', background: sending ? '#e0a5a1' : '#b3261e', color: '#fff' }}>{sending ? 'Eliminando…' : deleting.refused ? 'Sacar del historial' : 'Sí, eliminar'}</button>
            </div>
          </div>
        </div>
      )}

      {confirming && channel && (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.45)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 1000, padding: safePad(16) }}>
          <div role="dialog" aria-modal="true" aria-labelledby="canal-confirmar" style={{ background: '#fff', borderRadius: '18px', padding: '20px', width: '100%', maxWidth: '460px', maxHeight: 'min(90vh, 100%)', overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: '12px', boxSizing: 'border-box' }}>
            <h3 id="canal-confirmar" style={{ margin: 0, fontSize: '17px', fontWeight: 900, color: '#111', overflowWrap: 'anywhere' }}>{slot ? `¿Programar para el ${arLabel(arToISO(slot.date, slot.time))} en "${channel.title}"?` : `¿Publicar ahora en "${channel.title}"?`}</h3>
            <p style={{ margin: 0, fontSize: '13px', color: '#666' }}>{channel.username ? `Canal público @${channel.username}.` : 'Canal privado.'} {slot && 'Hora argentina. '}Lo van a ver todos los suscriptores.</p>
            {moving && <p style={{ margin: 0, fontSize: '13px', fontWeight: 700, color: '#b3261e' }}>Ojo: estaba programada para &quot;{editing.channel}&quot;. Ahora va a salir en &quot;{channel.title}&quot;.</p>}
            {preview}
            {maybeSent && <p style={{ margin: 0, fontSize: '13px', fontWeight: 700, color: '#b3261e' }}>Ojo: ya hay una igual "a revisar" ({when(maybeSent.at)}). Fijate en el canal antes, para no repetirla.</p>}
            <div style={{ display: 'flex', gap: '8px', justifyContent: 'flex-end' }}>
              <button type="button" onClick={() => setConfirming(false)} disabled={sending} style={plain}>Cancelar</button>
              <button type="button" onClick={publish} disabled={sending} style={main(sending)}>{slot ? (sending ? 'Guardando…' : editing ? 'Guardar' : 'Programar') : sending ? 'Publicando…' : 'Publicar'}</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
