"use client";

import React, { useEffect, useLayoutEffect, useState, useRef, useCallback, useMemo, forwardRef, useImperativeHandle } from 'react';
import dynamic from 'next/dynamic';
import { formatRelativeTime } from '@/lib/formatRelativeTime';
import { linkify } from '@/lib/linkify';
import { parseLinkButton } from '@/lib/link-button';
import { motivoDeFallo } from '@/lib/meta-error';
import { reportAudioFailure, flushAudioFailures } from '@/lib/audio/reportFailure';
import { thumbUrl, fallbackToOriginal } from '@/lib/thumb';
import { SupabaseClient } from '@supabase/supabase-js';
import { getSupabaseBrowser } from '@/lib/supabase-browser';
import { fetchWithTimeout } from '@/lib/fetchWithTimeout';
import { fileProblem, fileType, goesAsPhoto, DOCUMENT_ACCEPT, documentName, shrinkPhoto } from '@/lib/chat-files';
import { useAuth } from '@/components/AuthProvider';
import { Avatar } from '@/components/ProfileCard';
import { searchEmojisEs } from '@/lib/emoji-es';
import PdfPreview from '@/components/PdfPreview';
import { renderWithName, type ChatTemplate } from '@/lib/chat-templates';
import CasinoCreateUserModal from '@/components/CasinoCreateUserModal';
import InviteTelegramModal from '@/components/InviteTelegramModal';
import { TelegramIcon } from '@/components/ui/TelegramIcon';
import { ChannelBadge } from '@/components/ui/ChannelBadge';
import type { ChannelOption, Line } from '@/lib/channels';
import { safePad } from '@/lib/safe-area';

// Detecta el error de "ventana de 24h" de Meta (texto o código 131047) para
// ofrecer el envío por plantilla.
function is24hWindowError(msg: string | null): boolean {
  return !!msg && /24\s*hours?|24\s*hs|131047|re-?engagement/i.test(msg);
}

const EmojiPicker = dynamic(() => import('emoji-picker-react'), { ssr: false });

type Message = {
  id?: string;
  contact_id?: string;
  role: string;
  content: string;
  created_at?: string;
  status?: string;
  // Motivo del rechazo de Meta cuando status='failed' (ver supabase-message-error.sql).
  // null en los fallos anteriores a esa migración.
  error_code?: number | null;
  error_title?: string | null;
  error_message?: string | null;
  agent_name?: string | null;
  agent_role?: string | null;
  agent_avatar?: string | null;
  whatsapp_message_id?: string | null;
  reaction?: string | null;
  reply_to_wamid?: string | null;
  reply_to_preview?: string | null;
  telegram_message_key?: string | null;
  // Por dónde pasó: canal + número o cuenta (null en los WhatsApp viejos).
  channel?: string | null;
  telegram_account_id?: string | null;
  whatsapp_number_id?: string | null;
};

const DAY_MS = 24 * 60 * 60 * 1000;

// Por dónde entró o salió un mensaje, como `via` de /api/channels.
function viaOf(m: Message): string | null {
  return m.channel === 'telegram' ? m.telegram_account_id ?? null : 'whatsapp';
}

// Etiqueta de rol para la firma de mensajes manuales (ej: "jessica · operador").
const ROLE_LABEL: Record<string, string> = {
  operator: 'operador',
  agent:    'agente',
  admin:    'admin',
};

// Categorías del emoji picker en español (la librería no tiene locale 'es').
const EMOJI_CATEGORIES = [
  { category: 'suggested',      name: 'Recientes' },
  { category: 'smileys_people', name: 'Caritas y personas' },
  { category: 'animals_nature', name: 'Animales y naturaleza' },
  { category: 'food_drink',     name: 'Comida y bebida' },
  { category: 'travel_places',  name: 'Viajes y lugares' },
  { category: 'activities',     name: 'Actividades' },
  { category: 'objects',        name: 'Objetos' },
  { category: 'symbols',        name: 'Símbolos' },
  { category: 'flags',          name: 'Banderas' },
] as any;

// Opciones de reacción rápida (WhatsApp Reactions API).
const REACTION_EMOJIS = ['👍', '✅', '👀', '❤️'];

// Editar/borrar mensajes: OCULTOS en la UI hasta que Meta soporte editar/borrar
// del lado del cliente (la Cloud API no tiene endpoint para eso). Los endpoints
// PATCH/DELETE /api/messages y toda la lógica (startEdit/saveEdit/handleDeleteMessage)
// quedan intactos: poner en true para reactivar los botones.
const SHOW_EDIT_DELETE_BUTTONS = false;

// Textarea estilo WhatsApp: crece de 1 línea hasta ~5, luego scroll interno.
const TA_MAX_H = 120; // ~5 líneas
function growTextarea(el: HTMLTextAreaElement | null) {
  if (!el) return;
  el.style.height = 'auto';
  el.style.height = Math.min(el.scrollHeight, TA_MAX_H) + 'px';
}

// ─── Composer aislado ────────────────────────────────────────────────────────
// El estado del texto vive ACÁ, no en ChatWindow. Antes `input` era estado del
// padre y cada tecla re-renderizaba ChatWindow entero —incluida la lista de
// mensajes (rows.map)—; en una conversación larga esa reconciliación tardaba y el
// ícono de micrófono demoraba 2-3 s en pasar a "enviar". Ahora tipear solo
// re-renderiza este subárbol chico. El padre lo maneja por ref (getText/clear/
// setText/insertEmoji/focus) para enviar, precargar respuestas rápidas / credenciales
// de casino e insertar emojis. El botón es type="submit": lo recoge el <form> del
// padre; Enter delega en onSend.
export interface ComposerHandle {
  getText: () => string;
  setText: (v: string) => void;
  clear: () => void;
  insertEmoji: (emoji: string) => void;
  focus: () => void;
}
interface ComposerProps {
  disabled: boolean;   // loading || cooldown → botón deshabilitado / con estado
  loading: boolean;
  cooldown: boolean;
  hasAttachment: boolean; // hay imagen o archivo adjunto → habilita enviar aunque el caption esté vacío
  onSend: () => void;  // Enter → delega en handleSend del padre (el submit lo hace el form)
  onPaste: (e: React.ClipboardEvent<HTMLTextAreaElement>) => void;
  onStartRecording: () => void;
}
const Composer = forwardRef<ComposerHandle, ComposerProps>(function Composer(
  { disabled, loading, cooldown, hasAttachment, onSend, onPaste, onStartRecording }, ref,
) {
  const [text, setText] = useState('');
  const taRef = useRef<HTMLTextAreaElement | null>(null);

  // Auto-crecimiento ante cualquier cambio de texto (tipeo, emoji, respuesta rápida
  // o reset al enviar).
  useEffect(() => { growTextarea(taRef.current); }, [text]);

  useImperativeHandle(ref, () => ({
    getText: () => text,
    setText: (v: string) => setText(v),
    clear:   () => setText(''),
    focus:   () => {
      const el = taRef.current;
      if (el) { el.focus(); const n = el.value.length; el.setSelectionRange(n, n); }
    },
    insertEmoji: (emoji: string) => {
      const el = taRef.current;
      if (!el) { setText((v) => v + emoji); return; }
      const start = el.selectionStart ?? el.value.length;
      const end   = el.selectionEnd   ?? el.value.length;
      const next  = el.value.slice(0, start) + emoji + el.value.slice(end);
      setText(next);
      requestAnimationFrame(() => {
        el.focus();
        // Avanzar el cursor en code units UTF-16 (emoji.length), NO en code points.
        // Usar [...emoji].length deja el cursor en medio del par surrogate y el
        // próximo insert parte el emoji → surrogate suelto → se guarda como "�".
        const pos = start + emoji.length;
        el.setSelectionRange(pos, pos);
      });
    },
  }), [text]);

  const canSend = !disabled && (!!text.trim() || hasAttachment);

  return (
    <>
      <textarea
        ref={taRef}
        rows={1}
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); onSend(); } }}
        onPaste={onPaste}
        onFocus={(e) => e.currentTarget.scrollIntoView({ behavior: 'smooth', block: 'end' })}
        placeholder={hasAttachment ? 'Agregar descripción (opcional)...' : 'Escribí un mensaje... (podés pegar una imagen)'}
        style={{
          flex: 1, minWidth: 0, resize: 'none', minHeight: '44px', maxHeight: `${TA_MAX_H}px`,
          background: '#F5F5F5', border: 'none', borderRadius: '22px', padding: '11px 16px',
          fontSize: '14px', lineHeight: '20px', color: '#1a1a1a', outline: 'none',
          overflowY: 'auto', fontFamily: 'inherit',
        }}
      />

      {canSend ? (
        <button type="submit" title="Enviar" aria-label="Enviar" className="wa-send-btn" style={{ background: '#C8FF00', color: '#000' }}>
          {loading ? '…' : cooldown ? '✓' : (
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" aria-hidden="true">
              <path d="M3 11.5 L21 3 L13.5 21 L11 13.5 Z" fill="#000" stroke="#000" strokeWidth="1.2" strokeLinejoin="round" />
            </svg>
          )}
        </button>
      ) : (
        <button type="button" onClick={onStartRecording} title="Grabar audio" aria-label="Grabar audio" className="wa-icon-btn">🎤</button>
      )}
    </>
  );
});

// Fila del menú "+" (acciones colapsadas).
const actionItem: React.CSSProperties = {
  display: 'flex', alignItems: 'center', gap: '10px', width: '100%',
  background: 'none', border: 'none', borderRadius: '10px', padding: '0 12px', height: '40px',
  textAlign: 'left', cursor: 'pointer', fontSize: '14px', color: '#333',
};
const actionIcon: React.CSSProperties = { display: 'inline-flex', width: '24px', justifyContent: 'center', flexShrink: 0, fontSize: '18px', lineHeight: 1 };

// Clasifica el contenido de un mensaje para renderizarlo. Cubre los mensajes
// viejos de imagen guardados como texto "image"/"document" o como URL pelada.
function classifyBody(content: string): { kind: 'text' | 'image' | 'image-missing' | 'doc-missing' | 'audio-missing' | 'sticker-missing' | 'unsupported'; url?: string } {
  const c = (content ?? '').trim();
  const isUrl = /^https?:\/\//i.test(c);
  // URL de imagen pelada (mensajes viejos) → imagen inline. Cualquier OTRA URL
  // pelada ya NO se trata como "archivo": cae a texto y linkify() la vuelve un
  // link clickeable (los documentos reales viajan como JSON _type:'document').
  if (isUrl && /\.(jpe?g|png|webp|gif)(\?|$)/i.test(c)) return { kind: 'image', url: c };
  if (c === 'image')                    return { kind: 'image-missing' };
  if (c === 'document')                 return { kind: 'doc-missing' };
  if (c === 'audio' || c === 'voice')   return { kind: 'audio-missing' };
  if (c === 'sticker')                  return { kind: 'sticker-missing' };
  // WhatsApp marca "unsupported" lo que la Cloud API no puede representar
  // (encuestas, mensajes efímeros, tipos nuevos). Guardamos ese literal; acá lo
  // mostramos como placeholder en vez del texto crudo "unsupported".
  if (c === 'unsupported')              return { kind: 'unsupported' };
  return { kind: 'text' };
}

// Ticks de estado para mensajes salientes (estilo WhatsApp).
function Ticks({ status, motivo }: { status?: string; motivo?: string | null }) {
  if (status === 'failed')  return <span title={motivo ?? 'Meta rechazó el envío — el mensaje NO llegó'} style={{ color: '#E53935', fontSize: '11px', fontWeight: 700 }}>⚠ No entregado</span>;
  if (status === 'sending') return <span title="Enviando"    style={{ fontSize: '11px', opacity: 0.6 }}>🕓</span>;
  if (status === 'read')      return <span title="Leído"      style={{ color: '#34B7F1', fontSize: '11px', fontWeight: 700 }}>✓✓</span>;
  if (status === 'delivered') return <span title="Entregado"  style={{ color: '#888',    fontSize: '11px', fontWeight: 700 }}>✓✓</span>;
  // 'sent' o sin status (mensajes viejos) → un tilde gris.
  return <span title="Enviado" style={{ color: '#888', fontSize: '11px' }}>✓</span>;
}

type QuickReply = { id: string; title: string; content: string };
type SharedContact = { name: string | null; phone: string | null };
type MediaContent = {
  _type: 'image' | 'audio' | 'sticker' | 'document' | 'video' | 'location' | 'contacts';
  url: string;                 // media (image/audio/sticker/document/video). location/contacts no lo usan.
  caption?: string;
  filename?: string | null;
  mime?: string | null;
  lat?: number; lng?: number; name?: string | null; address?: string | null; // location
  contacts?: SharedContact[];  // contacts
  pending?: boolean;           // media entrante que aún no se pudo descargar de Meta (se reintenta)
  failed?: boolean;            // media que ya no se pudo recuperar (Meta la purgó)
  error?: string;              // motivo para mostrar (solo Telegram)
  media_id?: string;           // id del media en Meta, para el reintento
};

// Etiqueta corta por tipo de media (para los estados procesando / no disponible).
const MEDIA_LABEL: Record<string, string> = {
  image: '🖼️ Imagen', document: '📄 Documento', audio: '🎤 Audio', sticker: '🌟 Sticker', video: '🎬 Video',
};

function parseMedia(raw: string): MediaContent | null {
  try {
    const p = JSON.parse(raw);
    const isMediaType = ['image', 'audio', 'sticker', 'document', 'video'].includes(p?._type);
    if (isMediaType && typeof p.url === 'string') return p;
    // Media pendiente/fallida (sin url todavía): la reconocemos para renderizar el
    // estado "procesando…/no disponible" en vez del JSON crudo o un placeholder muerto.
    if (isMediaType && (p?.pending === true || p?.failed === true)) return { ...p, url: '' };
    if (p?._type === 'location' && typeof p.lat === 'number' && typeof p.lng === 'number') return p;
    if (p?._type === 'contacts' && Array.isArray(p.contacts)) return p;
  } catch {}
  return null;
}

// Evento de sistema dentro del hilo (NO es una burbuja): p.ej. el click de un
// botón de plantilla de campaña. Se renderiza como chip centrado. content es
// JSON { _type:'campaign_event', text, payload }. También las notas para el equipo
// ({ _type:'system_note', text }), que el cliente no ve.
function parseCampaignEvent(raw: string): { text: string | null; payload?: string; note?: boolean } | null {
  try {
    const p = JSON.parse(raw);
    if (p?._type === 'campaign_event') return { text: p.text ?? null, payload: p.payload };
    if (p?._type === 'system_note') return { text: p.text ?? null, note: true };
  } catch {}
  return null;
}

// Cuántos mensajes trae el chat de entrada (y en cada poll de 8 s). Lo de más
// atrás se pide a demanda con "Ver mensajes anteriores".
const RECENT_WINDOW = 50;

function formatSize(bytes: number) {
  return bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

// Sube un archivo del chat a Storage y devuelve su ruta. Si falla, tira un Error con el
// motivo listo para mostrar.
async function uploadChatFile(file: File, contactId: string, via: string | null): Promise<string> {
  const offline = 'No se pudo subir el archivo y no se envió. Revisá tu conexión y reintentá.';
  const res = await fetchWithTimeout('/api/messages/file/upload', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ contactId, filename: file.name, size: file.size, via: via ?? undefined }),
  }).catch(() => { throw new Error(offline); });
  const data = await res.json().catch(() => null);
  if (!res.ok || !data?.path) throw new Error(data?.error || offline);

  const storage = getSupabaseBrowser()?.storage.from('comprobantes');
  if (!storage) throw new Error(offline);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('El archivo tardó demasiado en subir y no se envió. Probá con mejor conexión.')), 180_000);
  });
  try {
    const { error } = await Promise.race([
      storage.uploadToSignedUrl(data.path, data.token, new Blob([file], { type: data.mime })),
      timeout,
    ]);
    if (error) { console.warn('[chat] Falló la subida del archivo:', error.message); throw new Error(offline); }
  } finally {
    clearTimeout(timer);
  }
  return data.path;
}

function formatSeconds(s: number) {
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

// ─── Lista de burbujas (memoizada) ───────────────────────────────────────────
// Vive FUERA de ChatWindow y va envuelta en React.memo. Abrir o cerrar el panel ⚡
// de respuestas rápidas, el emoji picker o el menú "+" es estado del PADRE, y cada
// uno de esos toggles re-renderizaba las N burbujas del hilo: el useMemo de `rows`
// ahorra el parse/regex por fila, pero no la creación ni el diff de los elementos.
// En una conversación larga eso bloqueaba el hilo principal ~3s — elegías una
// respuesta rápida, el texto aparecía en el composer y el botón "Enviar" no
// respondía hasta que terminaba la reconciliación. Con el memo, un toggle de panel
// no toca la lista: ninguna de sus props cambió.
//
// Para que el memo NO se rompa, todo lo que baja acá tiene que ser estable entre
// renders: `rows` está memoizado por `messages`, los estados son primitivos (o
// Set/ref con identidad propia) y los handlers viajan en `h`, un objeto construido
// UNA sola vez (ver `listHandlers` en el padre). Si sumás una prop nueva, que sea
// de ese mismo tipo: un objeto o una función literal por render devuelve el bug.
type Row = {
  m: Message;
  i: number;
  media: MediaContent | null;
  event: { text: string | null; payload?: string; note?: boolean } | null;
  body: ReturnType<typeof classifyBody>;
  rel: string;
  fullDate?: string;
  text: React.ReactNode;
  button: string | null; // mensaje con botón (link_button): lo que dice el botón
};

// Acciones de la lista. El padre las pasa envueltas en wrappers de identidad fija
// (leen la versión fresca desde un ref), así agregar estado al padre nunca rompe
// el memo de acá.
type ListHandlers = {
  setEditingContent: (v: string) => void;
  startEdit:      (m: Message) => void;
  cancelEdit:     () => void;
  saveEdit:       () => void;
  deleteMessage:  (id: string) => void;
  retrySend:      (m: Message) => void;
  sendToVerify:   (m: Message) => void;
  sendReaction:   (m: Message, emoji: string) => void;
  openReactBar:   (id: string, el: HTMLElement | null) => void;
  setReactBarFor: (id: string | null) => void;
  startLongPress: (id: string, el: HTMLElement | null) => void;
  cancelLongPress: () => void;
  onMediaLoad:    () => void;
  openLightbox:   (url: string) => void;
  openTemplates:  () => void;
};

interface MessageListProps {
  rows: Row[];
  labels: Map<string, string>; // id de número o cuenta → etiqueta
  cajaEnabled: boolean;
  canEdit: boolean;
  canDelete: boolean;
  editingId: string | null;
  editingContent: string;
  savingEdit: boolean;
  deletingMessageId: string | null;
  verifSentIds: Set<string>;
  verifSendingId: string | null;
  reactBarFor: string | null;
  reactBarDir: 'up' | 'down';
  reactBarLeaveTimer: React.RefObject<ReturnType<typeof setTimeout> | null>;
  h: ListHandlers;
}

const MessageList = React.memo(function MessageList({
  rows, labels, cajaEnabled, canEdit, canDelete, editingId, editingContent, savingEdit,
  deletingMessageId, verifSentIds, verifSendingId, reactBarFor, reactBarDir,
  reactBarLeaveTimer, h,
}: MessageListProps) {
  return (
    <>
    {rows.map(({ m, i, media, body, rel, fullDate, text, button, event }) => {
      // Evento de sistema (p.ej. click de botón de campaña): chip centrado, no
      // burbuja. Cae en su lugar cronológico dentro del hilo (por created_at).
      if (event) {
        return (
          <div key={m.id ?? i} style={{ alignSelf: 'center', maxWidth: '85%', margin: '2px 0' }}>
            <div style={{
              background: event.note ? '#FFF3CD' : '#EDEDED', color: event.note ? '#7a5a00' : '#555', borderRadius: '12px',
              padding: '5px 12px', fontSize: '12px', fontWeight: 600, textAlign: 'center',
            }}>
              {event.note ? `⚠️ ${event.text} (Esta nota la ve solo el equipo.)` : `✅ Apretó: ${event.text || 'el botón'}`}
            </div>
          </div>
        );
      }
      const isTelegram = m.channel === 'telegram';
      const isBot   = m.role === 'assistant';
      const isHuman = m.role === 'human';
      // Etiqueta superior solo para bot y cliente; el humano lleva firma abajo.
      const roleLabel = isBot ? (m.telegram_message_key && !m.agent_name ? 'Automático de Telegram' : 'Iris 🤖') : 'Cliente';
      // Firma del operador/agente debajo del mensaje manual (ej: "jessica · operador").
      // Si el mensaje no tiene autor guardado (mensajes viejos), no se muestra
      // firma (nada de "null" ni un genérico raro).
      const humanSignature = isHuman && m.agent_name
        ? `${m.agent_name}${m.agent_role ? ` · ${ROLE_LABEL[m.agent_role] ?? m.agent_role}` : ''}`
        : '';
      // `media`, `body`, `rel`, `fullDate`, `text` vienen precomputados (useMemo).
      // Solo se puede reaccionar a mensajes del cliente (tienen wamid).
      const reactable = m.role === 'user' && !!m.id && !!m.whatsapp_message_id;
      // Motivo por el que Meta rechazó el envío. null en los fallos viejos
      // (anteriores a las columnas error_*) → se muestra el aviso genérico.
      const motivoFallo = m.status === 'failed'
        ? motivoDeFallo(m.error_code, m.error_title, m.error_message)
        : null;
      // "Enviar a verificar": solo en mensajes con imagen ya guardados (con id).
      //   entrante (cliente, role 'user')  → Cargas
      //   saliente del staff (role 'human', operador/agente) → Pagos
      // El bot (role 'assistant') y las promos sin imagen NO llevan botón:
      // un pago lo origina una imagen que mandó una persona del equipo.
      // pending/failed no tienen url: no aplican el estilo de burbuja de media.
      const hasImage   = (media?._type === 'image' && !!media.url) || body.kind === 'image';
      const isPdfDoc   = media?._type === 'document' && !!media.url && (String(media.mime ?? '').includes('pdf') || /\.pdf(\?|$)/i.test(media.url));
      const canVerify  = cajaEnabled && (hasImage || isPdfDoc) && !!m.id && (m.role === 'user' || m.role === 'human');
      const verifSent  = !!m.id && verifSentIds.has(m.id);
      const verifDest  = m.role === 'user' ? 'Cargas' : 'Pagos';
      return (
        <div
          key={m.id ?? i}
          className="chat-msg"
          onMouseEnter={(e) => {
            if (reactBarLeaveTimer.current) clearTimeout(reactBarLeaveTimer.current);
            if (reactable) h.openReactBar(m.id!, e.currentTarget);
          }}
          onMouseLeave={() => {
            if (reactBarLeaveTimer.current) clearTimeout(reactBarLeaveTimer.current);
            reactBarLeaveTimer.current = setTimeout(() => h.setReactBarFor(null), 300);
          }}
          onTouchStart={(e) => { if (reactable) h.startLongPress(m.id!, e.currentTarget); }}
          onTouchEnd={h.cancelLongPress}
          onTouchMove={h.cancelLongPress}
          style={{
            position: 'relative',
            maxWidth: '78%',
            // Chat invertido: cliente (user) a la izquierda; bot y operador
            // (human) a la derecha. La colita de la burbuja sigue al lado.
            alignSelf: isBot || isHuman ? 'flex-end' : 'flex-start',
            background: isBot ? '#F0F0F0' : isHuman ? '#C8FF00' : '#1a1a1a',
            color: isBot ? '#333' : isHuman ? '#000' : '#fff',
            borderRadius: isBot || isHuman ? '16px 4px 16px 16px' : '4px 16px 16px 16px',
            padding: '10px 14px',
            wordBreak: 'break-word',
          }}
        >
          {!isHuman && (
            <p style={{ fontSize: '11px', fontWeight: 600, opacity: 0.6, margin: '0 0 4px 0' }}>
              {roleLabel}
            </p>
          )}

          {/* Respuesta citada (reply-to): a qué mensaje está respondiendo el
              cliente. Solo aparece en entrantes (burbuja oscura), por eso el
              estilo claro-sobre-oscuro. */}
          {(m.reply_to_preview || m.reply_to_wamid) && (
            <div style={{
              borderLeft: '3px solid rgba(255,255,255,0.45)',
              background: 'rgba(255,255,255,0.1)',
              borderRadius: '6px', padding: '4px 8px', marginBottom: '6px',
              fontSize: '12px', maxWidth: '100%', overflow: 'hidden',
              textOverflow: 'ellipsis', whiteSpace: 'nowrap',
            }}>
              <span style={{ opacity: 0.7 }}>↩ Respondiendo a:</span> {m.reply_to_preview || 'un mensaje'}
            </div>
          )}

          {editingId === m.id ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', minWidth: '220px' }}>
              <textarea
                value={editingContent}
                onChange={(e) => h.setEditingContent(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') h.cancelEdit();
                  if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) h.saveEdit();
                }}
                autoFocus
                rows={3}
                style={{ width: '100%', resize: 'vertical', borderRadius: '8px', border: '1px solid rgba(0,0,0,0.25)', padding: '6px 8px', fontSize: '14px', fontFamily: 'inherit', lineHeight: 1.4, background: '#fff', color: '#111' }}
              />
              <div style={{ display: 'flex', gap: '8px', justifyContent: 'flex-end' }}>
                <button type="button" onClick={h.cancelEdit} disabled={savingEdit} style={{ background: 'rgba(0,0,0,0.12)', border: 'none', borderRadius: '8px', padding: '5px 12px', fontSize: '12px', fontWeight: 700, cursor: 'pointer', color: 'inherit' }}>Cancelar</button>
                <button type="button" onClick={h.saveEdit} disabled={savingEdit} style={{ background: '#1a1a1a', color: '#C8FF00', border: 'none', borderRadius: '8px', padding: '5px 12px', fontSize: '12px', fontWeight: 800, cursor: savingEdit ? 'wait' : 'pointer' }}>{savingEdit ? 'Guardando…' : 'Guardar'}</button>
              </div>
            </div>
          ) : media?.pending ? (
            <div>
              <span style={{ fontSize: '14px', opacity: 0.85 }}>
                {MEDIA_LABEL[media._type] ?? '📎 Archivo'} · procesando…
              </span>
              {isTelegram && media.caption && <p style={{ margin: '6px 0 0 0', fontSize: '14px', lineHeight: 1.5, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{media.caption}</p>}
            </div>
          ) : media?.failed ? (
            <div>
              <span style={{ fontSize: '14px', opacity: 0.7, fontStyle: 'italic' }}>
                {MEDIA_LABEL[media._type] ?? '📎 Archivo'} no disponible{media.error && `. ${media.error}`}
              </span>
              {isTelegram && media.caption && <p style={{ margin: '6px 0 0 0', fontSize: '14px', lineHeight: 1.5, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{media.caption}</p>}
            </div>
          ) : media?._type === 'image' ? (
            <div>
              <img
                // Miniatura estática (.thumb.webp); el full-res se ve al hacer
                // click (lightbox). onError cae al original si falta el thumb.
                src={thumbUrl(media.url, 480) ?? media.url}
                alt={media.caption || 'imagen'}
                loading="lazy"
                style={{
                  maxWidth: '280px', maxHeight: '320px', width: '100%',
                  objectFit: 'contain', borderRadius: '10px',
                  display: 'block', cursor: 'pointer', background: '#00000010',
                }}
                onLoad={h.onMediaLoad}
                onError={fallbackToOriginal(media.url)}
                onClick={() => h.openLightbox(media.url)}
              />
              {media.caption && <p style={{ margin: '6px 0 0 0', fontSize: '14px', lineHeight: 1.5, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{media.caption}</p>}
            </div>
          ) : media?._type === 'audio' ? (
            <div>
              <audio
                controls
                src={media.url}
                style={{ width: '100%', minWidth: '200px', marginTop: '2px' }}
              />
              {isTelegram && media.caption && <p style={{ margin: '6px 0 0 0', fontSize: '14px', lineHeight: 1.5, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{media.caption}</p>}
            </div>
          ) : media?._type === 'sticker' ? (
            <img
              src={media.url}
              alt="sticker"
              style={{
                maxWidth: '120px', width: '100%', objectFit: 'contain',
                display: 'block', background: 'transparent', cursor: 'pointer',
              }}
              onLoad={h.onMediaLoad}
              onClick={() => h.openLightbox(media.url)}
            />
          ) : media?._type === 'document' ? (
            (String(media.mime ?? '').includes('pdf') || /\.pdf(\?|$)/i.test(media.url)) ? (
              <div>
                <PdfPreview url={media.url} filename={media.filename} />
                {media.caption && <p style={{ margin: '6px 0 0 0', fontSize: '14px', lineHeight: 1.5, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{media.caption}</p>}
              </div>
            ) : (
              <div>
                <a href={media.url} target="_blank" rel="noreferrer" style={{ fontSize: '14px', textDecoration: 'underline', color: 'inherit' }}>📎 {media.filename || 'Ver archivo'}</a>
                {isTelegram && media.caption && <p style={{ margin: '6px 0 0 0', fontSize: '14px', lineHeight: 1.5, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{media.caption}</p>}
              </div>
            )
          ) : media?._type === 'video' ? (
            <div>
              <video
                controls
                src={media.url}
                style={{ maxWidth: '280px', maxHeight: '320px', width: '100%', borderRadius: '10px', display: 'block', background: '#000' }}
                onLoadedData={h.onMediaLoad}
              />
              {media.caption && <p style={{ margin: '6px 0 0 0', fontSize: '14px', lineHeight: 1.5, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{media.caption}</p>}
            </div>
          ) : media?._type === 'location' ? (
            <a
              href={`https://www.google.com/maps/search/?api=1&query=${media.lat},${media.lng}`}
              target="_blank" rel="noreferrer"
              style={{ display: 'flex', flexDirection: 'column', gap: '2px', textDecoration: 'none', color: 'inherit' }}
            >
              <span style={{ fontSize: '14px', fontWeight: 700 }}>📍 {media.name || 'Ubicación compartida'}</span>
              {media.address && <span style={{ fontSize: '12px', opacity: 0.75 }}>{media.address}</span>}
              <span style={{ fontSize: '12px', textDecoration: 'underline', opacity: 0.9, marginTop: '2px' }}>Ver en Google Maps ↗</span>
            </a>
          ) : media?._type === 'contacts' ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
              {(media.contacts ?? []).map((c, ci) => (
                <div key={ci} style={{ display: 'flex', flexDirection: 'column' }}>
                  <span style={{ fontSize: '14px', fontWeight: 700 }}>👤 {c.name || 'Contacto'}</span>
                  {c.phone && <a href={`tel:${c.phone}`} style={{ fontSize: '13px', textDecoration: 'underline', color: 'inherit', opacity: 0.9 }}>{c.phone}</a>}
                </div>
              ))}
            </div>
          ) : (() => {
            const b = body;
            if (b.kind === 'image' && b.url) {
              const url = b.url;
              return (
                <img
                  // Miniatura estática (.thumb.webp); el full-res se ve al hacer
                  // click. onError cae al original si falta el thumb.
                  src={thumbUrl(url, 480) ?? url}
                  alt="imagen"
                  loading="lazy"
                  style={{ maxWidth: '280px', maxHeight: '320px', width: '100%', objectFit: 'contain', borderRadius: '10px', display: 'block', cursor: 'pointer', background: '#00000010' }}
                  onLoad={h.onMediaLoad}
                  onError={fallbackToOriginal(url)}
                  onClick={() => h.openLightbox(url)}
                />
              );
            }
            if (b.kind === 'image-missing') return <span style={{ fontSize: '14px', opacity: 0.85 }}>🖼️ Imagen</span>;
            if (b.kind === 'doc-missing')   return <span style={{ fontSize: '14px', opacity: 0.85 }}>📄 Documento</span>;
            if (b.kind === 'audio-missing') return <span style={{ fontSize: '14px', opacity: 0.85 }}>🎤 Audio</span>;
            if (b.kind === 'sticker-missing') return <span style={{ fontSize: '14px', opacity: 0.85 }}>🌟 Sticker</span>;
            if (b.kind === 'unsupported') return <span style={{ fontSize: '14px', opacity: 0.85, fontStyle: 'italic' }}>⚠️ Mensaje no compatible (encuesta, mensaje efímero u otro tipo que WhatsApp no permite recibir por API)</span>;
            // pre-wrap: respeta los saltos de línea y renglones vacíos tal como
            // llegan a WhatsApp (avisos de recarga, credenciales del casino).
            return (
              <>
                <p style={{ margin: 0, fontSize: '14px', lineHeight: 1.5, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{text}</p>
                {button && (
                  <div title="El cliente lo recibió como un botón" style={{ marginTop: '8px', borderTop: '1px solid rgba(0,0,0,0.18)', paddingTop: '7px', textAlign: 'center', fontSize: '13px', fontWeight: 800 }}>
                    ↗ {button} <span style={{ fontWeight: 500, opacity: 0.65 }}>(botón)</span>
                  </div>
                )}
              </>
            );
          })()}

          {/* "Enviar a verificar": solo en mensajes con imagen. Entrante →
              Cargas; saliente → Pagos. Si ya se envió, queda marcado. */}
          {canVerify && (
            <div style={{ marginTop: '8px' }}>
              {verifSent ? (
                <span style={{
                  display: 'inline-flex', alignItems: 'center', gap: '5px',
                  fontSize: '12px', fontWeight: 700,
                  color: isBot || isHuman ? '#3a7a00' : '#C8FF00',
                  background: isBot || isHuman ? '#eaffd0' : '#2a2a2a',
                  borderRadius: '8px', padding: '5px 10px',
                }}>
                  ✓ En verificación · {verifDest}
                </span>
              ) : (
                <button
                  type="button"
                  onClick={() => h.sendToVerify(m)}
                  disabled={verifSendingId === m.id}
                  title={`Mandar este comprobante a la bandeja de ${verifDest}`}
                  style={{
                    display: 'inline-flex', alignItems: 'center', gap: '6px',
                    fontSize: '12px', fontWeight: 800, cursor: verifSendingId === m.id ? 'wait' : 'pointer',
                    color: '#000', background: '#C8FF00',
                    border: 'none', borderRadius: '8px', padding: '6px 12px',
                    boxShadow: '0 2px 0 #8ab000',
                  }}
                >
                  {verifSendingId === m.id ? 'Enviando…' : `📤 Enviar a verificar`}
                </button>
              )}
            </div>
          )}

          {/* Hora + ticks (ticks solo en salientes) */}
          <p style={{ margin: '6px 0 0 0', fontSize: '11px', opacity: 0.5, display: 'flex', alignItems: 'center', gap: '5px', justifyContent: isBot || isHuman ? 'flex-end' : 'flex-start' }}
             title={fullDate}>
            <ChannelBadge telegram={isTelegram} size={12} label={labels.get((isTelegram ? m.telegram_account_id : m.whatsapp_number_id) ?? '')} />
            {m.created_at && <span style={{ flexShrink: 0 }}>· {rel}</span>}
            {(isBot || isHuman) && <Ticks status={m.status} motivo={motivoFallo} />}
            {/* Acciones de mensaje fallido: reintentar texto libre o usar plantilla. */}
            {isHuman && m.status === 'failed' && (
              <>
                {!media && (
                  <button
                    type="button"
                    onClick={() => h.retrySend(m)}
                    style={{ background: 'none', border: 'none', cursor: 'pointer', color: '#E53935', fontSize: '11px', fontWeight: 700, textDecoration: 'underline', padding: 0 }}
                  >
                    Reintentar
                  </button>
                )}
                {!isTelegram && <button
                  type="button"
                  onClick={() => h.openTemplates()}
                  style={{ background: 'none', border: 'none', cursor: 'pointer', color: '#1a7a3a', fontSize: '11px', fontWeight: 700, textDecoration: 'underline', padding: 0 }}
                >
                  Usar plantilla
                </button>}
              </>
            )}
            {/* Editar mensaje (solo CRM): staff, mensajes del equipo y solo
                texto plano (no media). Oculto mientras se edita esta burbuja. */}
            {SHOW_EDIT_DELETE_BUTTONS && canEdit && (m.role === 'human' || m.role === 'internal') && m.id && editingId !== m.id && !media && !button && body.kind === 'text' && (
              <button
                type="button"
                onClick={() => h.startEdit(m)}
                title="Editar mensaje (solo en el CRM)"
                style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'inherit', fontSize: '12px', lineHeight: 1, padding: 0 }}
              >
                ✏️
              </button>
            )}
            {/* Eliminar mensaje: solo staff (admin/agent) y solo en mensajes
                del equipo (human/internal), no en los entrantes del cliente. */}
            {SHOW_EDIT_DELETE_BUTTONS && canDelete && (m.role === 'human' || m.role === 'internal') && m.id && (
              <button
                type="button"
                onClick={() => h.deleteMessage(m.id!)}
                disabled={deletingMessageId === m.id}
                title="Eliminar mensaje"
                style={{ background: 'none', border: 'none', cursor: deletingMessageId === m.id ? 'not-allowed' : 'pointer', color: '#c0392b', fontSize: '12px', lineHeight: 1, padding: 0 }}
              >
                🗑️
              </button>
            )}
          </p>

          {/* Motivo del rechazo de Meta, en texto. Antes el operador veía
              "⚠ No entregado" y no tenía forma de saber por qué (el detalle
              moría en los logs de Vercel). Solo en salientes fallidos y solo
              si Meta mandó un motivo. */}
          {(isBot || isHuman) && m.status === 'failed' && motivoFallo && (
            <span style={{
              display: 'block', margin: '4px 0 0 0', fontSize: '11px', lineHeight: 1.45,
              color: '#C62828', background: '#FDECEA', border: '1px solid #F5C6C2',
              borderRadius: '8px', padding: '6px 9px', maxWidth: '340px',
              textAlign: 'left', whiteSpace: 'normal',
            }}>
              {motivoFallo}
            </span>
          )}

          {/* Firma de quién envió el mensaje manual (operador/agente/admin),
              con su avatar (foto o iniciales). Solo si hay autor guardado;
              los mensajes viejos sin autor no la muestran. */}
          {isHuman && humanSignature && (
            <span style={{ display: 'flex', alignItems: 'center', gap: '5px', margin: '4px 0 0 0' }}>
              <Avatar url={m.agent_avatar} name={m.agent_name ?? ''} size={16} />
              <span style={{ fontSize: '10px', fontWeight: 600, opacity: 0.55 }}>
                {humanSignature}
              </span>
            </span>
          )}

          {/* Reacción aplicada */}
          {m.reaction && (
            <span style={{
              position: 'absolute', bottom: '-9px', left: '8px',
              background: '#fff', borderRadius: '999px', padding: '1px 5px',
              fontSize: '13px', lineHeight: 1, boxShadow: '0 1px 4px rgba(0,0,0,0.22)',
            }}>
              {m.reaction}
            </span>
          )}

          {/* Barra de reacciones (hover desktop / long-press mobile).
              Wrapper exterior TRANSPARENTE: es la zona de hover y puentea el
              gap entre la burbuja y el pill (con padding), para que el mouse no
              cruce "aire muerto" —ahí se colaba el hover del mensaje vecino y la
              barra se escapaba—. `reactBarDir` decide arriba/abajo: hacia abajo
              cuando el mensaje está pegado al borde superior (si no, top:-44px
              quedaría clipeado por el overflow de la lista). */}
          {reactable && reactBarFor === m.id && (
            <div
              onMouseEnter={() => {
                if (reactBarLeaveTimer.current) clearTimeout(reactBarLeaveTimer.current);
                h.setReactBarFor(m.id!);
              }}
              onMouseLeave={() => h.setReactBarFor(null)}
              style={{
                position: 'absolute', left: 0, zIndex: 5,
                ...(reactBarDir === 'down'
                  ? { top: '100%', paddingTop: '12px' }
                  : { bottom: '100%', paddingBottom: '10px' }),
              }}
            >
              <div style={{
                display: 'flex', gap: '2px', width: 'fit-content',
                background: '#fff', borderRadius: '999px', padding: '4px 6px',
                boxShadow: '0 3px 12px rgba(0,0,0,0.18)',
              }}>
                {REACTION_EMOJIS.map((e) => (
                  <button
                    key={e}
                    type="button"
                    onClick={() => h.sendReaction(m, e)}
                    style={{ background: 'none', border: 'none', cursor: 'pointer', fontSize: '18px', lineHeight: 1, padding: '2px 4px' }}
                  >
                    {e}
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      );
    })}
    </>
  );
});


// Renglón "Respondés por…" arriba del casillero. Con una sola opción es solo la etiqueta.
// Avisa si el cliente escribió último por otro lado y si ya venció la ventana de 24 h.
function ReplyChannel({ options, current, onChange }: {
  options: ChannelOption[]; current: ChannelOption; onChange: (o: ChannelOption) => void;
}) {
  const telegram = current.channel === 'telegram';
  const latest = options[0];
  const expired = !current.last_user_at || Date.now() - new Date(current.last_user_at).getTime() > DAY_MS;
  const name = (o: ChannelOption) => {
    const channel = o.channel === 'telegram' ? 'Telegram' : 'WhatsApp';
    return `${o.label === channel ? channel : `${channel} · ${o.label}`}${o.removed ? ' (quitada)' : ''}`;
  };

  const warnings: string[] = [];
  if (current.via !== latest.via) warnings.push(`El último mensaje del cliente llegó por ${name(latest)}.`);
  if (current.removed) warnings.push('Esta cuenta se quitó de IRIS: no se puede responder por acá.');
  else if (expired && telegram) warnings.push('Pasaron más de 24 h desde su último mensaje a esta cuenta: Telegram no deja responder desde IRIS.');
  else if (expired && options.length > 1) warnings.push('Pasaron más de 24 h desde su último mensaje de WhatsApp: hace falta una plantilla.');

  return (
    <div style={{ padding: '6px 12px 0', fontSize: '12px', color: '#666' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: '6px', minWidth: 0 }}>
        <span style={{ flexShrink: 0 }}>Respondés por</span>
        {options.length > 1 ? (
          <>
            <ChannelBadge telegram={telegram} />
            <select
              aria-label="Canal para responder"
              value={current.via}
              onChange={(e) => { const o = options.find((x) => x.via === e.target.value); if (o) onChange(o); }}
              style={{ minWidth: 0, maxWidth: '100%', border: '1px solid #ddd', borderRadius: '8px', background: '#fff', padding: '4px 6px', fontSize: '12px', fontWeight: 700, color: '#1a1a1a' }}
            >
              {options.map((o) => <option key={o.via} value={o.via} disabled={o.removed}>{name(o)}</option>)}
            </select>
          </>
        ) : (
          <b style={{ color: '#1a1a1a', minWidth: 0, display: 'inline-flex' }}><ChannelBadge telegram={telegram} label={current.label} /></b>
        )}
      </div>
      {warnings.map((w) => <p key={w} style={{ margin: '3px 0 0', color: '#b45309', fontWeight: 600 }}>{w}</p>)}
    </div>
  );
}

// Reemplaza el mensaje optimista `temp` por el guardado y deduplica por id.
// Evita el doble mensaje cuando el evento realtime de Supabase ya appendeó la
// misma fila antes de que volviera la respuesta del POST (race condition).
function reconcileSent(list: Message[], temp: Message, saved: Message | null): Message[] {
  // Falló el POST: marcamos el optimista como fallido (sin tocar nada más).
  if (!saved) {
    return list.map((msg) => (msg === temp ? { ...msg, status: 'failed' } : msg));
  }

  // Reemplazamos el optimista por el guardado. Si el evento realtime ya
  // appendeó la misma fila (por id), le aplicamos el estado final acá también
  // para que el dedup posterior deje una sola burbuja.
  let replacedTemp = false;
  let out = list.map((msg) => {
    if (msg === temp) { replacedTemp = true; return saved; }
    if (saved.id && msg.id === saved.id) return saved;
    return msg;
  });

  // Si el realtime ya había reemplazado al temp, garantizamos que saved esté.
  if (!replacedTemp && saved.id && !out.some((m) => m.id === saved.id)) {
    out = [...out, saved];
  }

  if (!saved.id) return out;
  const seen = new Set<string>();
  return out.filter((msg) => {
    if (!msg.id) return true;            // optimistas sin id se conservan
    if (seen.has(msg.id)) return false;  // descarta duplicados por id
    seen.add(msg.id);
    return true;
  });
}

export default function ChatWindow({ contactId, isTelegram = false, canInvite = false, cajaEnabled = true, casinoDepositEnabled, casinoUsername, contactName }: {
  contactId: string;
  isTelegram?: boolean; // conversación de Telegram: sin plantillas
  canInvite?: boolean;  // WhatsApp sin Telegram unido, y el cliente tiene Telegram
  // ¿El plan del cliente incluye Caja? Sin ella no hay comprobantes: se esconde
  // "Enviar a verificar" y no se consulta /api/comprobantes (que en esos planes
  // responde 404). Default true = comportamiento de siempre para quien no lo pasa.
  cajaEnabled?: boolean;
  casinoDepositEnabled?: boolean;
  casinoUsername?: string | null;
  contactName?: string | null;
}) {
  const { agent } = useAuth();
  // Eliminar mensajes: solo admin/agent (gate de UI; la API valida tenant).
  const canDelete = agent?.role === 'admin' || agent?.role === 'agent';
  // Editar mensajes: también el operador (gate de UI; la API valida tenant).
  const canEdit = agent?.role === 'admin' || agent?.role === 'agent' || agent?.role === 'operator';
  const [deletingMessageId, setDeletingMessageId] = useState<string | null>(null);
  // Edición de mensajes (solo CRM): id en edición + texto en curso + estado de guardado.
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingContent, setEditingContent] = useState('');
  const [savingEdit, setSavingEdit] = useState(false);
  const [messages, setMessages] = useState<Message[]>([]);
  const [loading, setLoading] = useState(false);
  const [cooldown, setCooldown] = useState(false);
  const [quickReplies, setQuickReplies] = useState<QuickReply[]>([]);
  const [showQR, setShowQR] = useState(false);
  const [showActions, setShowActions] = useState(false); // menú "+" (rápidas/emoji/adjuntar)
  // Crear usuario casino desde el menú "+": estado del modal + username local
  // (para ocultar la opción una vez creado, sin recargar).
  const [createCasinoOpen, setCreateCasinoOpen] = useState(false);
  const [casinoUser, setCasinoUser] = useState<string | null>(casinoUsername ?? null);
  const [loadError, setLoadError] = useState(false);
  const [hasOlder,     setHasOlder]     = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  // Páginas de historial viejo ya traídas. Mientras sea 0, `hasOlder` lo manda el
  // poll; después lo manda loadOlder (el poll siempre diría que hay más, porque
  // sólo mira la ventana reciente).
  const olderPagesRef = useRef(0);
  // Alto/scroll del scroller ANTES de prepender historial, para que la vista no
  // salte cuando entran mensajes arriba (ver el useLayoutEffect de más abajo).
  const pendingScrollRef = useRef<{ height: number; top: number } | null>(null);
  const [sendError, setSendError] = useState<string | null>(null);
  const [showTemplates,   setShowTemplates]   = useState(false);
  const [templateSending, setTemplateSending] = useState(false);
  // Plantillas de la línea del contacto, al abrir el modal. null = cargando.
  const [templates,     setTemplates]     = useState<ChatTemplate[] | null>(null);
  const [templatesErr,  setTemplatesErr]  = useState(false);
  useEffect(() => {
    if (!showTemplates) return;
    let cancelled = false;
    setTemplates(null);
    setTemplatesErr(false);
    fetchWithTimeout(`/api/messages/template?contactId=${contactId}`, { cache: 'no-store' }, 15000)
      .then(async (res) => {
        if (!res.ok) throw new Error(String(res.status));
        const data = await res.json();
        if (!cancelled) setTemplates(data.templates ?? []);
      })
      .catch(() => { if (!cancelled) setTemplatesErr(true); });
    return () => { cancelled = true; };
  }, [showTemplates, contactId]);

  // ── Por dónde sale la respuesta ──────────────────────────────────────────
  // Arranca en el canal del último mensaje del cliente (options[0]) y vuelve a él cuando
  // el cliente escribe por otro, salvo que haya algo a medio escribir o adjuntar.
  // via null = todavía no cargó: el servidor elige con la misma regla.
  const [options, setOptions] = useState<ChannelOption[]>([]);
  const [lines,   setLines]   = useState<Line[]>([]);
  const [via,     setVia]     = useState<string | null>(null);
  const draftRef = useRef(false); // hay un adjunto o un audio en curso
  const labels  = useMemo(() => new Map(lines.map((l) => [l.id, l.label])), [lines]);
  const current = options.find((o) => o.via === via) ?? null;
  const toTelegram = current ? current.channel === 'telegram' : isTelegram;

  useEffect(() => { setOptions([]); setVia(null); }, [contactId]);

  const lastUserId = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i--) if (messages[i].role === 'user' && messages[i].id) return messages[i].id;
    return null;
  }, [messages]);
  useEffect(() => {
    let cancelled = false;
    fetchWithTimeout(`/api/channels?contactId=${contactId}`, { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (cancelled || !Array.isArray(d?.options)) return;
        setLines(d.lines ?? []);
        setOptions(d.options);
        const busy = draftRef.current || !!composerRef.current?.getText().trim();
        setVia((prev) => (prev && busy ? prev : d.options[0]?.via ?? null));
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [contactId, lastUserId]);

  // ── Unión con código sin confirmar ───────────────────────────────────────
  // Se vuelve a mirar con cada mensaje del cliente: la unión puede llegar con el chat abierto.
  const mixed = options.some((o) => o.channel === 'telegram') && options.some((o) => o.channel === 'whatsapp');
  const [toConfirm,  setToConfirm]  = useState<{ id: string } | null>(null);
  const [confirming, setConfirming] = useState(false);
  useEffect(() => { setToConfirm(null); }, [contactId]);
  useEffect(() => {
    if (!mixed) return;
    let cancelled = false;
    fetchWithTimeout(`/api/contacts/merge?contactId=${contactId}`, { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (cancelled || !d) return;
        setToConfirm(d.merge?.method === 'codigo' && !d.merge.confirmed_at ? { id: d.merge.id } : null);
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [contactId, mixed, lastUserId]);

  async function confirmMerge() {
    if (!toConfirm) return;
    setConfirming(true);
    try {
      const res = await fetchWithTimeout('/api/contacts/merge', {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mergeId: toConfirm.id }),
      });
      if (res.ok) { setToConfirm(null); window.dispatchEvent(new Event('iris:merge-confirmed')); }
      else setSendError((await res.json().catch(() => null))?.error ?? 'No se pudo guardar la confirmación.');
    } catch {
      setSendError('No se pudo guardar la confirmación. Probá de nuevo.');
    }
    setConfirming(false);
  }

  const [inviteOpen, setInviteOpen] = useState(false);
  const closeInvite = useCallback(() => setInviteOpen(false), []);

  // Con algo adjunto se vuelve a revisar el archivo, porque cada canal acepta otros. Si no
  // va, no se cambia.
  function changeVia(next: ChannelOption) {
    const file = imageFile ?? attachedFile;
    if (file && !takeFile(file, next.channel === 'telegram')) return;
    if (!file) setSendError(null);
    setVia(next.via);
  }

  // Datos del canal para la burbuja que se muestra mientras se envía.
  function channelFields(v: string | null): Partial<Message> {
    const o = options.find((x) => x.via === v);
    if (!o) return { channel: isTelegram ? 'telegram' : 'whatsapp' };
    return o.channel === 'telegram' ? { channel: 'telegram', telegram_account_id: o.via } : { channel: 'whatsapp' };
  }

  // Image state
  const [imageFile, setImageFile] = useState<File | null>(null);
  const [imagePreview, setImagePreview] = useState<string | null>(null);

  // Audio recording state
  const [isRecording, setIsRecording] = useState(false);
  const [recordingSeconds, setRecordingSeconds] = useState(0);
  const [attachedFile, setAttachedFile] = useState<File | null>(null); // lo que sale como documento
  const [audioBlob, setAudioBlob] = useState<Blob | null>(null);
  const [audioPreviewUrl, setAudioPreviewUrl] = useState<string | null>(null);
  const [showEmoji, setShowEmoji] = useState(false);
  const [lightboxUrl, setLightboxUrl] = useState<string | null>(null);
  const [reactBarFor, setReactBarFor] = useState<string | null>(null); // id del mensaje con barra de reacciones abierta
  const [reactBarDir, setReactBarDir] = useState<'up' | 'down'>('up'); // dirección de apertura: hacia abajo si el mensaje está pegado al borde superior
  const [emojiQuery, setEmojiQuery] = useState('');
  // "Enviar a verificar": ids de mensajes que ya generaron un comprobante
  // (para no duplicar) y el id en vuelo mientras se crea.
  const [verifSentIds, setVerifSentIds] = useState<Set<string>>(new Set());
  const [verifSendingId, setVerifSendingId] = useState<string | null>(null);
  const longPressRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const reactBarLeaveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const listRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  // Scroll estilo WhatsApp: abrir abajo y seguir el fondo solo si el usuario ya
  // está cerca del fondo (si scrolleó arriba a leer historial, no lo tironeamos).
  const isNearBottomRef = useRef(true);
  const supabaseRef = useRef<SupabaseClient | null>(null);
  const channelRef = useRef<any>(null);
  const qrPanelRef = useRef<HTMLDivElement | null>(null);
  const audioInputRef = useRef<HTMLInputElement | null>(null);
  const photoInputRef = useRef<HTMLInputElement | null>(null);
  const docInputRef = useRef<HTMLInputElement | null>(null);
  const composerRef = useRef<ComposerHandle | null>(null);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const audioChunksRef = useRef<Blob[]>([]);
  const recordingTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  // ── Scroll helpers ───────────────────────────────────────────────────────
  const NEAR_BOTTOM_PX = 120; // margen para considerar "está mirando lo último"
  // Lee el DOM en vivo. En notebooks (DPI/zoom) el valor cacheado en el ref se
  // desactualiza si cambió el layout sin un evento de scroll, así que medimos
  // contra scrollHeight/scrollTop/clientHeight reales en el momento crítico.
  function computeNearBottom(): boolean {
    const el = listRef.current;
    if (!el) return true;
    return el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_BOTTOM_PX;
  }
  function updateNearBottom() {
    isNearBottomRef.current = computeNearBottom();
  }
  function scrollToBottom() {
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight; // instantáneo (sin smooth)
  }
  // Refuerzo: re-scroll cuando una imagen termina de cargar (el ResizeObserver
  // ya lo cubre; esto ayuda en navegadores sin RO). Solo si está pegado al fondo.
  function handleMediaLoad() {
    if (isNearBottomRef.current) scrollToBottom();
  }

  // Al cambiar de conversación (el componente no se remonta: solo cambia la
  // prop) volvemos al modo "pegado al fondo" para abrir abajo el chat nuevo.
  // Al cambiar de contacto se limpia TODO: sin esto el merge de abajo conservaría
  // como "historial viejo" los mensajes del contacto anterior.
  useEffect(() => {
    isNearBottomRef.current = true;
    olderPagesRef.current   = 0;
    pendingScrollRef.current = null;
    setMessages([]);
    setHasOlder(false);
  }, [contactId]);

  // Trae los mensajes del server y los fusiona conservando los mensajes
  // optimistas locales (los que todavía no tienen id en la DB: enviando/fallidos).
  // Así el polling de respaldo nunca borra una burbuja en vuelo.
  const fetchMessages = useCallback(async () => {
    try {
      const res = await fetchWithTimeout(`/api/messages?contactId=${contactId}&limit=${RECENT_WINDOW}`);
      if (!res.ok) { setLoadError(true); return; }
      setLoadError(false);
      const payload = await res.json();
      // La ventana reciente viene newest-first; el chat la muestra al revés.
      const server: Message[] = (payload?.messages ?? []).slice().reverse();
      // Mientras no se haya pedido historial viejo, el 'hay más atrás' lo dice el
      // server. Después manda loadOlder: este fetch sólo ve la ventana reciente.
      if (olderPagesRef.current === 0) setHasOlder(!!payload?.hasMore);
      setMessages((prev) => {
        const optimistic = prev.filter((m) => !m.id); // sin id = aún no guardado
        // Descartar los optimistas que el server ya devolvió: un envío inserta la
        // fila y dispara el Broadcast de Fase 2 ANTES de que el POST responda, así
        // que este refetch (Broadcast o poll de 8s) trae la fila guardada mientras
        // el temp sigue en vuelo → sin esto se ve la burbuja DUPLICADA hasta que el
        // POST reconcilia (~2s). Espejo del dedup de onInsert (postgres_changes).
        // Los que aún no están en el server se conservan (enviando/fallidos): el
        // polling nunca borra una burbuja en vuelo.
        //
        // Match por (rol, contenido) SIN reloj: el server es insert-first (guarda
        // la fila antes de mandar a WhatsApp, incluso si el envío falla), así que
        // la fila del mensaje enviado SIEMPRE termina en el server; si su contenido
        // ya está, el optimista aterrizó y hay que descartarlo. (La versión anterior
        // filtraba por una ventana de recencia sobre created_at vs Date.now():
        // dependía del reloj del dispositivo y si estaba adelantado descartaba de
        // menos y seguía duplicando.) Consumimos la fila MAS NUEVA que matchea (el
        // server viene oldest-first: recorremos desde el final) para no confundir
        // con un mensaje viejo de idéntico texto del historial, y 1-a-1 para que
        // mandar el mismo texto dos veces conserve las dos burbujas.
        const claimed = new Set<number>();
        const stillPending = optimistic.filter((o) => {
          for (let i = server.length - 1; i >= 0; i--) {
            if (claimed.has(i)) continue;
            if (server[i].role === o.role && server[i].content === o.content) {
              claimed.add(i);
              return false; // ya hay fila guardada en el server: descartar el optimista
            }
          }
          return true;      // aun sin guardar: conservar la burbuja en vuelo
        });
        // El refetch trae SOLO la ventana reciente, así que lo que el usuario haya
        // cargado con "Ver mensajes anteriores" lo conservamos nosotros. Se fusiona
        // por id —el server pisa al local, para no perder ediciones ni cambios de
        // estado— y se reordena por fecha. El Map además dedupea el borde entre la
        // ventana y el historial.
        //
        // DENTRO de la ventana que acaba de responder, el server es la AUTORIDAD: si
        // teníamos una fila que él ya no devuelve, la borraron. Esto NO es un detalle:
        // los borrados de mensajes son FÍSICOS (DELETE /api/messages hace un delete de
        // verdad, no hay deleted_at) y no existe listener de postgres_changes DELETE
        // —Supabase no puede filtrar ese evento por contact_id sin REPLICA IDENTITY
        // FULL—, así que este es el ÚNICO camino por el que el borrado hecho por otro
        // operador desaparece de esta pantalla. Sin este descarte, el mensaje borrado
        // quedaba colgado para siempre en la sesión del otro.
        const oldestServer = server[0]?.created_at;
        const idsDelServer = new Set(server.map((m) => m.id));
        const porId = new Map<string, Message>();
        for (const m of prev) {
          if (!m.id) continue;                       // los optimistas van por stillPending
          const dentroDeLaVentana = !!oldestServer && !!m.created_at
            && new Date(m.created_at).getTime() >= new Date(oldestServer).getTime();
          if (dentroDeLaVentana && !idsDelServer.has(m.id)) continue; // borrado
          porId.set(m.id, m);
        }
        for (const m of server) if (m.id) porId.set(m.id, m);
        const historial = [...porId.values()].sort(
          (a, b) => new Date(a.created_at ?? 0).getTime() - new Date(b.created_at ?? 0).getTime(),
        );
        return [...historial, ...stillPending];
      });
    } catch {
      setLoadError(true);
    }
  }, [contactId]);

  // Trae la página anterior de historial y la PREPENDE. El cursor es el mensaje
  // más viejo que ya tenemos guardado (los optimistas no cuentan: no tienen id).
  async function loadOlder() {
    if (loadingOlder) return;
    // messages viene oldest-first: el primero con id es el más viejo guardado.
    const masViejo = messages.find((m) => m.id && m.created_at);
    if (!masViejo?.id || !masViejo.created_at) return;
    setLoadingOlder(true);
    // Guardamos la geometría ANTES de que entren los mensajes de arriba.
    const scroller = listRef.current;
    if (scroller) pendingScrollRef.current = { height: scroller.scrollHeight, top: scroller.scrollTop };
    try {
      const qs = new URLSearchParams({
        contactId,
        limit:    String(RECENT_WINDOW),
        before:   masViejo.created_at,
        beforeId: masViejo.id as string,
      });
      const res = await fetchWithTimeout(`/api/messages?${qs}`);
      if (res.ok) {
        const payload = await res.json();
        const older: Message[] = (payload?.messages ?? []).slice().reverse();
        olderPagesRef.current += 1;
        setHasOlder(!!payload?.hasMore);
        if (older.length) {
          setMessages((prev) => {
            const vistos = new Set(prev.map((m) => m.id).filter(Boolean));
            const nuevos = older.filter((m) => m.id && !vistos.has(m.id));
            return nuevos.length ? [...nuevos, ...prev] : prev;
          });
        }
      }
    } catch {}
    setLoadingOlder(false);
  }

  // Compensa el salto de scroll al prepender historial: el usuario queda mirando
  // exactamente el mismo mensaje que antes de apretar el botón. Va en layout effect
  // (antes del paint) para que no se vea el salto.
  useLayoutEffect(() => {
    const p = pendingScrollRef.current;
    const scroller = listRef.current;
    if (!p || !scroller) return;
    pendingScrollRef.current = null;
    scroller.scrollTop = scroller.scrollHeight - p.height + p.top;
  }, [messages]);

  // Carga qué mensajes de este contacto ya fueron enviados a verificar, para
  // marcar el botón. Usa source_message_id de los comprobantes del contacto.
  const fetchVerifSent = useCallback(async () => {
    // Sin Caja en el plan no hay comprobantes que consultar: el endpoint
    // devuelve 404 y esto corre cada 8s con el polling, así que ni lo pedimos.
    if (!cajaEnabled) return;
    try {
      const res = await fetchWithTimeout(`/api/comprobantes?contactId=${contactId}`);
      if (!res.ok) return;
      const rows = await res.json();
      if (!Array.isArray(rows)) return;
      const ids = rows.map((c: any) => c.source_message_id).filter(Boolean) as string[];
      setVerifSentIds(new Set(ids));
    } catch {}
  }, [contactId, cajaEnabled]);

  // "Enviar a verificar": crea un comprobante (carga si es del cliente, pago si
  // lo mandamos nosotros) a partir del mensaje. Optimista + reconciliación.
  async function sendToVerify(msg: Message) {
    if (!msg.id || verifSendingId || verifSentIds.has(msg.id)) return;
    setVerifSendingId(msg.id);
    // Marca optimista (se confirma al volver; se revierte si falla).
    setVerifSentIds((s) => new Set(s).add(msg.id!));
    try {
      const res = await fetchWithTimeout('/api/comprobantes', {
        method:  'POST',
        headers: { 'Content-Type': 'application/json' },
        body:    JSON.stringify({ messageId: msg.id }),
      });
      if (!res.ok) throw new Error(await res.text());
      await fetchVerifSent();
    } catch {
      // Revertir la marca optimista si no se pudo crear.
      setVerifSentIds((s) => { const n = new Set(s); n.delete(msg.id!); return n; });
      setSendError('No se pudo enviar a verificar. Probá de nuevo.');
    } finally {
      setVerifSendingId(null);
    }
  }

  useEffect(() => {
    fetch('/api/quick-replies')
      .then((r) => r.json())
      .then((data) => { if (Array.isArray(data)) setQuickReplies(data); })
      .catch(() => {});
  }, []);

  useEffect(() => {
    if (!showQR && !showEmoji && !showActions) return;
    function handleClick(e: MouseEvent) {
      if (qrPanelRef.current && !qrPanelRef.current.contains(e.target as Node)) {
        setShowQR(false);
        setShowEmoji(false);
        setShowActions(false);
      }
    }
    document.addEventListener('mousedown', handleClick);
    return () => document.removeEventListener('mousedown', handleClick);
  }, [showQR, showEmoji, showActions]);

  // Precarga de credenciales de casino: al crear un usuario (desde el header o el
  // chat, vía CustomEvent 'iris:casino-credentials'), dejamos el mensaje editable
  // en el composer para que el operador lo envíe con el botón normal.
  useEffect(() => {
    function onCreds(e: Event) {
      const detail = (e as CustomEvent).detail;
      if (!detail || detail.contactId !== contactId || typeof detail.message !== 'string') return;
      composerRef.current?.setText(detail.message);
      requestAnimationFrame(() => composerRef.current?.focus());
    }
    window.addEventListener('iris:casino-credentials', onCreds as EventListener);
    return () => window.removeEventListener('iris:casino-credentials', onCreds as EventListener);
  }, [contactId]);
  // (insertEmoji y el auto-grow del textarea viven ahora dentro de <Composer/>.)

  useEffect(() => {
    fetchMessages();
    fetchVerifSent();

    // A1 — Polling de respaldo: aunque Realtime ande, refrescamos cada 8s para
    // no perder mensajes si el websocket se cae en silencio (tab en background,
    // token vencido, blip de red). El merge conserva las burbujas optimistas.
    const poll = setInterval(() => { fetchMessages(); fetchVerifSent(); }, 8000);

    const client = getSupabaseBrowser();
    if (!client) return () => clearInterval(poll);
    supabaseRef.current = client;

    function onInsert(payload: any) {
      // Recalcular contra el DOM real ANTES de insertar (el mensaje nuevo todavía
      // no creció el alto). Así el setTimeout de abajo y el ResizeObserver, que
      // dispara justo después, leen un ref fresco en vez de uno desactualizado.
      isNearBottomRef.current = computeNearBottom();
      setMessages((m) => {
        const incoming = payload.new;
        // Ya está por id → no duplicar.
        if (incoming.id && m.some((msg) => msg.id === incoming.id)) return m;
        // Coincide con un optimista propio (sin id, mismo rol y contenido) →
        // reemplazarlo en lugar de agregar otra burbuja (evita el flash doble).
        const idx = m.findIndex((msg) => !msg.id && msg.role === incoming.role && msg.content === incoming.content);
        if (idx !== -1) {
          const copy = [...m];
          copy[idx] = incoming;
          return copy;
        }
        return [...m, incoming];
      });
      setTimeout(() => { if (isNearBottomRef.current) scrollToBottom(); }, 50);
    }
    function onUpdate(payload: any) {
      setMessages((m) => m.map((msg) => (msg.id === payload.new.id ? { ...msg, ...payload.new } : msg)));
    }

    // A2 — Reconexión automática con backoff exponencial ante errores del canal.
    let retry = 0;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let disposed = false;

    const subscribe = () => {
      const channel = client
        .channel(`messages:contact:${contactId}`)
        .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'messages', filter: `contact_id=eq.${contactId}` }, onInsert)
        .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'messages', filter: `contact_id=eq.${contactId}` }, onUpdate)
        .subscribe((status: string) => {
          if (status === 'SUBSCRIBED') {
            retry = 0;
            fetchMessages(); // re-sincronizar lo que se haya perdido mientras estaba caído
            return;
          }
          if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') {
            if (disposed) return;
            const delay = Math.min(30000, 1000 * 2 ** retry);
            retry++;
            if (reconnectTimer) clearTimeout(reconnectTimer);
            reconnectTimer = setTimeout(() => {
              if (disposed) return;
              try { client.removeChannel(channel); } catch (err) { console.warn('[chat realtime] removeChannel (reconexión) falló:', err); }
              subscribe();
            }, delay);
          }
        });
      channelRef.current = channel;
    };
    subscribe();

    return () => {
      disposed = true;
      clearInterval(poll);
      if (reconnectTimer) clearTimeout(reconnectTimer);
      try { if (channelRef.current) client.removeChannel(channelRef.current); } catch (err) { console.warn('[chat realtime] removeChannel (cleanup) falló:', err); }
    };
  }, [contactId, fetchMessages, fetchVerifSent]);

  // Fase 2 — señal de Realtime Broadcast del chat de clientes. El canal por tenant
  // lo suscribe UNA sola vez AdminShell (la librería dedupea los canales por topic,
  // así que si cada vista se suscribiera por su cuenta el cleanup de una tiraría el
  // canal compartido de las otras) y reparte la señal por este CustomEvent con el
  // contact_id. Si es de ESTE contacto, re-fetcheamos por la API autenticada (trae
  // el mensaje enriquecido) y marcamos leído (el chat está abierto). Aditivo:
  // convive con el postgres_changes y el polling de 8s de arriba, de respaldo.
  useEffect(() => {
    function onBroadcast(e: Event) {
      const detail = (e as CustomEvent).detail;
      if (!detail || detail.contact_id !== contactId) return;
      fetchMessages();
      fetch('/api/messages/mark-read', {
        method:  'POST',
        headers: { 'Content-Type': 'application/json' },
        body:    JSON.stringify({ contactId }),
      }).catch(() => {});
    }
    window.addEventListener('iris:message-broadcast', onBroadcast as EventListener);
    return () => window.removeEventListener('iris:message-broadcast', onBroadcast as EventListener);
  }, [contactId, fetchMessages]);

  // Sigue el fondo de forma robusta: el ResizeObserver dispara cada vez que el
  // contenido cambia de alto (mensajes nuevos, e imágenes/comprobantes que
  // cargan y expanden el alto). Si el usuario está pegado al fondo, baja al
  // fondo real; si scrolleó arriba, no lo toca. Cubre el caso de imágenes
  // cacheadas, donde el onLoad puede no dispararse.
  useEffect(() => {
    const scroller = listRef.current;
    const content  = contentRef.current;
    if (!scroller || !content || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => {
      if (isNearBottomRef.current) scroller.scrollTop = scroller.scrollHeight;
    });
    ro.observe(content);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    fetch('/api/messages/mark-read', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ contactId }),
    }).catch(() => {});
  }, [contactId]);

  // Cleanup object URLs on unmount
  useEffect(() => {
    return () => {
      if (imagePreview) URL.revokeObjectURL(imagePreview);
      if (audioPreviewUrl) URL.revokeObjectURL(audioPreviewUrl);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ── Image ──────────────────────────────────────────────────────────────
  // Acepta una imagen (del file-input o del portapapeles) y la deja lista para
  // enviar con vista previa. Revoca el preview anterior para no filtrar URLs.
  function acceptImageFile(file: File) {
    clearAudio();
    setAttachedFile(null);
    setImageFile(file);
    setImagePreview((prev) => {
      if (prev) URL.revokeObjectURL(prev);
      return URL.createObjectURL(file);
    });
  }

  // Lo elegido en el menú "+". El selector ya filtra, pero algunos dejan ver todo igual.
  function pickPhoto(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    if (!file.type.startsWith('image/')) { setSendError('Eso no es una foto. Para un archivo usá "Documento".'); return; }
    takeFile(file, toTelegram);
  }

  function pickDocument(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    const name = documentName(file.name, file.type);
    if (!name) { setSendError('"Documento" es para PDF, Word y Excel.'); return; }
    takeFile(name === file.name ? file : new File([file], name, { type: file.type }), toTelegram);
  }

  // Una foto sale como foto y cualquier otro archivo, como documento.

  // false = ese canal no acepta el archivo (y ya se mostró por qué).
  function takeFile(file: File, telegram: boolean): boolean {
    const photo = goesAsPhoto(file.type, telegram);
    const problem = photo ? null : fileProblem(file.name, file.size, telegram);
    setSendError(problem);
    if (problem) return false;
    if (photo) { acceptImageFile(file); return true; }
    clearAudio(); clearImage();
    setAttachedFile(file);
    return true;
  }

  // Pegar (Ctrl+V) una imagen del portapapeles en el chat: muestra la vista
  // previa (NO envía); el usuario confirma con el botón enviar. Reusa el mismo
  // flujo que adjuntar una foto. Si el portapapeles trae texto, no interfiere.
  function handlePasteImage(e: React.ClipboardEvent) {
    const items = e.clipboardData?.items;
    if (!items) return;
    for (const it of items) {
      if (it.kind === 'file' && it.type.startsWith('image/')) {
        const file = it.getAsFile();
        if (file) {
          e.preventDefault();
          acceptImageFile(file);
        }
        return;
      }
    }
  }

  function clearImage() {
    setImageFile(null);
    if (imagePreview) { URL.revokeObjectURL(imagePreview); setImagePreview(null); }
  }

  // ── Audio recording ────────────────────────────────────────────────────
  // Fallas que quedaron encoladas por falta de red: se mandan al abrir un chat.
  useEffect(() => { void flushAudioFailures(); }, [contactId]);

  const startRecording = useCallback(async () => {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      audioChunksRef.current = [];

      // Prefer OGG (WhatsApp-compatible), fall back to whatever browser supports
      const mimeType = MediaRecorder.isTypeSupported('audio/ogg;codecs=opus')
        ? 'audio/ogg;codecs=opus'
        : MediaRecorder.isTypeSupported('audio/webm;codecs=opus')
        ? 'audio/webm;codecs=opus'
        : '';

      const mr = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
      mediaRecorderRef.current = mr;

      mr.ondataavailable = (e) => { if (e.data.size > 0) audioChunksRef.current.push(e.data); };
      mr.onstop = () => {
        stream.getTracks().forEach((t) => t.stop());
        const blob = new Blob(audioChunksRef.current, { type: mr.mimeType });
        if (blob.size === 0) {
          setSendError('La grabación quedó vacía: el micrófono no entregó audio. Revisá que no lo esté usando otra app y volvé a grabar.');
          reportAudioFailure({ contactId, stage: 'grabacion', message: 'Grabación vacía (0 bytes)', mime: mr.mimeType, size: 0 });
          return;
        }
        setAudioBlob(blob);
        setAudioPreviewUrl(URL.createObjectURL(blob));
      };

      mr.start(100);
      setIsRecording(true);
      setRecordingSeconds(0);
      recordingTimerRef.current = setInterval(() => setRecordingSeconds((s) => s + 1), 1000);
    } catch (err: any) {
      reportAudioFailure({ contactId, stage: 'grabacion', message: `${err?.name ?? 'Error'}: ${err?.message ?? err}` });
      alert('No se pudo acceder al micrófono. Verificá los permisos del navegador.');
    }
  }, [contactId]);

  const stopRecording = useCallback(() => {
    if (recordingTimerRef.current) { clearInterval(recordingTimerRef.current); recordingTimerRef.current = null; }
    mediaRecorderRef.current?.stop();
    setIsRecording(false);
  }, []);

  function handleAudioFileChange(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0] ?? null;
    if (!file) return;
    clearImage();
    setAudioBlob(file);
    setAudioPreviewUrl(URL.createObjectURL(file));
    e.target.value = '';
  }

  function clearAudio() {
    setAudioBlob(null);
    if (audioPreviewUrl) { URL.revokeObjectURL(audioPreviewUrl); setAudioPreviewUrl(null); }
    setRecordingSeconds(0);
  }

  // ── Send ───────────────────────────────────────────────────────────────
  async function handleSend(e?: React.FormEvent) {
    e?.preventDefault();
    if (loading || cooldown) return;
    if (audioBlob) return handleSendAudio();
    if (imageFile) return handleSendImage();
    if (attachedFile) return handleSendFile();
    return handleSendText();
  }

  async function handleSendText() {
    const content = (composerRef.current?.getText() ?? '').trim();
    if (!content) return;
    composerRef.current?.clear();
    await sendText(content);
  }

  // Núcleo del envío de texto, reutilizable por el botón y por "Reintentar".
  async function sendText(content: string, to: string | null = via) {
    setSendError(null);
    setLoading(true);
    setCooldown(true);
    const temp: Message = { role: 'human', content, status: 'sending', agent_name: agent?.name, agent_role: agent?.role, agent_avatar: agent?.avatar_url, ...channelFields(to) };
    setMessages((m) => [...m, temp]);
    try {
      const res = await fetchWithTimeout('/api/messages', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ contactId, content, via: to ?? undefined }),
      });
      let saved: Message | null = null;
      if (res.ok) {
        saved = await res.json();
        // El backend incluye `error` (motivo real de WhatsApp) si el envío falló.
        if (!saved || saved.status === 'failed') {
          setSendError((saved as any)?.error || 'No se pudo enviar el mensaje. Reintentá.');
        }
      } else {
        // Error de la API (403/404/500…): mostrar el cuerpo real si lo hay.
        const reason = await res.text().catch(() => '');
        setSendError(reason || 'No se pudo enviar el mensaje. Reintentá.');
      }
      setMessages((m) => reconcileSent(m, temp, saved));
    } catch {
      setSendError('No se pudo enviar el mensaje. Revisá tu conexión y reintentá.');
      setMessages((m) => m.map((msg) => msg === temp ? { ...msg, status: 'failed' } : msg));
    }
    setLoading(false);
    setTimeout(() => setCooldown(false), 2000);
  }

  // Reintenta un mensaje de texto fallido (los de media requieren re-adjuntar).
  async function retrySend(failed: Message) {
    if (loading || cooldown) return;
    if (parseMedia(failed.content)) return;
    if (parseLinkButton(failed.content)) { setInviteOpen(true); return; } // lleva un código nuevo
    setMessages((m) => m.filter((x) => x !== failed));
    await sendText(failed.content, viaOf(failed) ?? via); // por donde había salido
  }

  // Elimina un mensaje (tachito). Pide confirmación y lo saca del estado local.
  async function handleDeleteMessage(id: string) {
    if (!confirm('¿Eliminar este mensaje? Esta acción no se puede deshacer.')) return;
    setDeletingMessageId(id);
    try {
      const res = await fetch(`/api/messages?id=${encodeURIComponent(id)}`, { method: 'DELETE' });
      if (res.ok) {
        setMessages((m) => m.filter((x) => x.id !== id));
      } else {
        const data = await res.json().catch(() => ({} as any));
        setSendError(data?.error || 'No se pudo eliminar el mensaje.');
      }
    } catch {
      setSendError('Error de red al eliminar el mensaje.');
    } finally {
      setDeletingMessageId(null);
    }
  }

  // Edición de un mensaje (solo CRM, no toca WhatsApp). Guarda vía PATCH y
  // actualiza el texto localmente; el id se mantiene.
  function startEdit(m: Message) {
    if (!m.id) return;
    setSendError(null);
    setEditingId(m.id);
    setEditingContent(m.content);
  }
  function cancelEdit() {
    setEditingId(null);
    setEditingContent('');
  }
  async function saveEdit() {
    const id = editingId;
    const content = editingContent.trim();
    if (!id) return;
    if (!content) { setSendError('El mensaje no puede quedar vacío.'); return; }
    setSavingEdit(true);
    try {
      const res = await fetch('/api/messages', {
        method:  'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body:    JSON.stringify({ id, content }),
      });
      if (res.ok) {
        setMessages((m) => m.map((x) => (x.id === id ? { ...x, content } : x)));
        cancelEdit();
      } else {
        const data = await res.json().catch(() => ({} as any));
        setSendError(data?.error || 'No se pudo editar el mensaje.');
      }
    } catch {
      setSendError('Error de red al editar el mensaje.');
    } finally {
      setSavingEdit(false);
    }
  }

  // Envía una plantilla aprobada (fallback cuando se cayó la ventana de 24h).
  async function sendTemplate(templateId: string) {
    if (templateSending) return;
    setTemplateSending(true);
    try {
      const res = await fetch('/api/messages/template', {
        method:  'POST',
        headers: { 'Content-Type': 'application/json' },
        body:    JSON.stringify({ contactId, templateId }),
      });
      if (res.ok) {
        const saved = await res.json();
        setMessages((m) => (saved?.id && m.some((x) => x.id === saved.id)) ? m : [...m, saved]);
        if (saved?.error) {
          setSendError(saved.error); // la plantilla también falló (ej: no aprobada)
        } else {
          setSendError(null);
          setShowTemplates(false);
        }
      } else {
        const reason = await res.text().catch(() => '');
        setSendError(reason || 'No se pudo enviar la plantilla.');
      }
    } catch {
      setSendError('No se pudo enviar la plantilla. Revisá tu conexión.');
    } finally {
      setTemplateSending(false);
    }
  }

  async function handleSendImage() {
    if (!imageFile) return;
    const caption = (composerRef.current?.getText() ?? '').trim();
    const preview = imagePreview;
    setImageFile(null); setImagePreview(null); composerRef.current?.clear();
    setLoading(true); setCooldown(true);
    const tempContent = JSON.stringify({ _type: 'image', url: preview ?? '', caption });
    const temp: Message = { role: 'human', content: tempContent, status: 'sending', agent_name: agent?.name, agent_role: agent?.role, agent_avatar: agent?.avatar_url, ...channelFields(via) };
    setMessages((m) => [...m, temp]);
    const form = new FormData();
    form.append('file', await shrinkPhoto(imageFile));
    form.append('contactId', contactId);
    form.append('caption', caption);
    if (via) form.append('via', via);
    setSendError(null);
    try {
      const res = await fetchWithTimeout('/api/messages/image', { method: 'POST', body: form }, 30000);
      const data = await res.json().catch(() => null);
      const saved = res.ok ? data : null;
      if (!saved || saved.status === 'failed') setSendError(data?.error || 'No se pudo enviar la imagen. Volvé a adjuntarla y reintentá.');
      setMessages((m) => reconcileSent(m, temp, saved));
    } catch {
      setSendError('No se pudo enviar la imagen. Revisá tu conexión y reintentá.');
      setMessages((m) => m.map((msg) => msg === temp ? { ...msg, status: 'failed' } : msg));
    }
    if (preview) URL.revokeObjectURL(preview);
    setLoading(false);
    setTimeout(() => setCooldown(false), 2000);
  }

  // El archivo va directo del navegador a Storage (Vercel corta en 4,5 MB) y después se
  // le pide al servidor que lo mande. Si la subida falla no salió nada: el archivo y el
  // texto vuelven al casillero para reintentar.
  async function handleSendFile() {
    const file = attachedFile;
    if (!file) return;
    const caption = (composerRef.current?.getText() ?? '').trim();
    setAttachedFile(null); composerRef.current?.clear();
    setLoading(true); setCooldown(true); setSendError(null);
    const preview = URL.createObjectURL(file);
    const temp: Message = {
      role: 'human', status: 'sending', agent_name: agent?.name, agent_role: agent?.role, agent_avatar: agent?.avatar_url, ...channelFields(via),
      content: JSON.stringify({ _type: 'document', url: preview, filename: file.name, mime: fileType(file.name).mime, caption }),
    };
    setMessages((m) => [...m, temp]);

    let path: string | null = null;
    try {
      path = await uploadChatFile(file, contactId, via);
    } catch (err) {
      setSendError((err as Error).message);
      setMessages((m) => m.filter((msg) => msg !== temp));
      setAttachedFile(file); composerRef.current?.setText(caption);
    }

    if (path) {
      try {
        const res = await fetchWithTimeout('/api/messages/file', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ contactId, path, filename: file.name, caption, via: via ?? undefined }),
        }, 60000);
        const data = await res.json().catch(() => null);
        const saved = res.ok ? data : null;
        if (!saved || saved.status === 'failed') {
          setSendError(data?.error || `No se pudo confirmar el envío del archivo (error ${res.status}). Fijate si aparece en el chat antes de reintentar.`);
        }
        setMessages((m) => reconcileSent(m, temp, saved));
      } catch {
        setSendError('Se cortó la conexión y no se sabe si el archivo salió. Fijate si aparece en el chat antes de reintentar.');
        setMessages((m) => m.map((msg) => msg === temp ? { ...msg, status: 'failed' } : msg));
      }
    }
    URL.revokeObjectURL(preview);
    setLoading(false);
    setTimeout(() => setCooldown(false), 2000);
  }

  async function handleSendAudio() {
    if (!audioBlob) return;
    const preview = audioPreviewUrl;
    const blob = audioBlob;
    setAudioBlob(null); setAudioPreviewUrl(null);
    setLoading(true); setCooldown(true);
    const tempContent = JSON.stringify({ _type: 'audio', url: preview ?? '' });
    const temp: Message = { role: 'human', content: tempContent, status: 'sending', agent_name: agent?.name, agent_role: agent?.role, agent_avatar: agent?.avatar_url, ...channelFields(via) };
    const failChannel = toTelegram ? { channel: 'telegram' as const } : {};
    setMessages((m) => [...m, temp]);
    const form = new FormData();
    const ext = blob.type.includes('ogg') ? 'ogg' : blob.type.includes('mp4') ? 'm4a' : blob.type.includes('mpeg') ? 'mp3' : 'webm';
    form.append('file', blob, `audio.${ext}`);
    form.append('contactId', contactId);
    if (via) form.append('via', via);
    setSendError(null);
    try {
      const res = await fetchWithTimeout('/api/messages/audio', { method: 'POST', body: form }, 30000);
      const data = await res.json().catch(() => null);
      const saved = res.ok ? data : null;
      if (!saved || saved.status === 'failed') {
        setSendError(data?.error
          || (res.status === 413
            ? 'El audio es demasiado largo para enviarlo. Grabá uno más corto.'
            : `No se pudo enviar el audio (error ${res.status}). Reintentá.`));
      }
      // Nuestra ruta siempre responde JSON y registra sus propias fallas. Si no hay
      // JSON, cortó la plataforma (413, 504…); el 401 tampoco llega a registrarse.
      if (!data || res.status === 401) {
        reportAudioFailure({ contactId, ...failChannel, stage: 'respuesta', httpStatus: res.status, message: data?.error ?? `Respuesta HTTP ${res.status} sin JSON`, mime: blob.type, size: blob.size });
      }
      setMessages((m) => reconcileSent(m, temp, saved));
    } catch (err: any) {
      const timeout = err?.name === 'AbortError';
      setSendError(timeout
        ? 'El audio tardó más de 30 segundos en enviarse. Fijate si aparece en el chat antes de reintentar.'
        : 'No se pudo enviar el audio: falló la conexión con el servidor. Revisá tu internet y reintentá.');
      reportAudioFailure({ contactId, ...failChannel, stage: 'red', message: timeout ? 'Timeout de 30 s' : `${err?.name ?? 'Error'}: ${err?.message ?? err}`, mime: blob.type, size: blob.size });
      setMessages((m) => m.map((msg) => msg === temp ? { ...msg, status: 'failed' } : msg));
    }
    if (preview) URL.revokeObjectURL(preview);
    setLoading(false);
    setTimeout(() => setCooldown(false), 2000);
  }

  // ── Reacciones a mensajes del cliente (WhatsApp Reactions API) ───────────
  async function sendReaction(msg: Message, emoji: string) {
    if (!msg.id) return;
    const next = msg.reaction === emoji ? '' : emoji; // re-clic en la misma → quita
    setReactBarFor(null);
    setMessages((m) => m.map((x) => (x.id === msg.id ? { ...x, reaction: next || null } : x)));
    try {
      await fetch('/api/messages/react', {
        method:  'POST',
        headers: { 'Content-Type': 'application/json' },
        body:    JSON.stringify({ messageId: msg.id, emoji: next }),
      });
    } catch { /* el estado optimista ya refleja el cambio */ }
  }

  // Abre la barra de reacciones para `id`, decidiendo la dirección de apertura
  // según el espacio libre sobre el mensaje DENTRO del scroll de la lista. Si el
  // mensaje está pegado al borde superior (< 48px de aire), abre hacia abajo: la
  // barra a top:-44px quedaría clipeada por el overflowY del contenedor (listRef).
  function openReactBar(id: string, el: HTMLElement | null) {
    let dir: 'up' | 'down' = 'up';
    const list = listRef.current;
    if (el && list) {
      const room = el.getBoundingClientRect().top - list.getBoundingClientRect().top;
      if (room < 48) dir = 'down';
    }
    setReactBarDir(dir);
    setReactBarFor(id);
  }

  function startLongPress(id: string, el: HTMLElement | null) {
    if (longPressRef.current) clearTimeout(longPressRef.current);
    longPressRef.current = setTimeout(() => openReactBar(id, el), 450);
  }
  function cancelLongPress() {
    if (longPressRef.current) { clearTimeout(longPressRef.current); longPressRef.current = null; }
  }

  useEffect(() => { draftRef.current = !!(imageFile || attachedFile || audioBlob || isRecording); });

  // Habilita el botón de enviar AUDIO grabado (rama audioBlob del composer). El
  // texto ya no vive acá: el envío de texto/imagen lo gobierna <Composer/> con su
  // estado local, así que tipear no re-renderiza ChatWindow ni esta lista.
  const canSendAudio = !loading && !cooldown && !isRecording;

  // Precómputo por mensaje (memoizado por `messages`): el trabajo pesado por fila
  // —JSON.parse (parseMedia), regex (classifyBody), formateo de fecha y linkify—
  // corre UNA vez cuando cambian los mensajes, NO en cada tecla del composer (que
  // vive en el hijo). Antes esto se recalculaba por burbuja en cada render → tipear
  // en una conversación larga era O(n) de parse/regex por tecla.
  const rows = useMemo(() =>
    messages
      // Ocultar mensajes de reacción viejos guardados como texto. No son burbujas.
      .filter((m) => m.content !== 'reaction' && (m as any).type !== 'reaction')
      .map((m, i) => {
        const link = parseLinkButton(m.content);
        const content = link?.text ?? m.content;
        return {
        m,
        i,
        media:    parseMedia(m.content),
        event:    parseCampaignEvent(m.content),
        body:     classifyBody(content),
        rel:      m.created_at ? formatRelativeTime(m.created_at) : '',
        fullDate: m.created_at ? new Date(m.created_at).toLocaleString('es-AR') : undefined,
        text:     linkify(content),
        button:   link?.button ?? null,
        };
      }),
    [messages]);

  // Handlers de la lista con identidad FIJA. Las funciones de arriba se recrean en
  // cada render (cierran sobre estado), así que pasarlas derecho a <MessageList/>
  // rompería su memo en cada render del padre —justo lo que estamos evitando—. El
  // ref guarda siempre las últimas y los wrappers, creados una sola vez, delegan en
  // ellas: la lista recibe la misma referencia toda la vida del componente y las
  // acciones igual corren contra el estado fresco. Envolver cada función en
  // useCallback sería equivalente, pero arrastraría a media pantalla (sendText,
  // handleSendImage…) a la cadena de dependencias.
  const listFnsRef = useRef({
    setEditingContent, startEdit, cancelEdit, saveEdit, handleDeleteMessage,
    retrySend, sendToVerify, sendReaction, openReactBar, setReactBarFor,
    startLongPress, cancelLongPress, handleMediaLoad, setLightboxUrl, setShowTemplates,
  });
  // Se refresca DESPUÉS de cada commit (no durante el render): para cuando el
  // usuario puede tocar algo, el ref ya apunta a los closures de ese commit.
  useEffect(() => {
    listFnsRef.current = {
      setEditingContent, startEdit, cancelEdit, saveEdit, handleDeleteMessage,
      retrySend, sendToVerify, sendReaction, openReactBar, setReactBarFor,
      startLongPress, cancelLongPress, handleMediaLoad, setLightboxUrl, setShowTemplates,
    };
  });
  const listHandlers = useMemo<ListHandlers>(() => ({
    setEditingContent: (v)      => listFnsRef.current.setEditingContent(v),
    startEdit:         (m)      => listFnsRef.current.startEdit(m),
    cancelEdit:        ()       => listFnsRef.current.cancelEdit(),
    saveEdit:          ()       => listFnsRef.current.saveEdit(),
    deleteMessage:     (id)     => listFnsRef.current.handleDeleteMessage(id),
    retrySend:         (m)      => listFnsRef.current.retrySend(m),
    sendToVerify:      (m)      => listFnsRef.current.sendToVerify(m),
    sendReaction:      (m, e)   => listFnsRef.current.sendReaction(m, e),
    openReactBar:      (id, el) => listFnsRef.current.openReactBar(id, el),
    setReactBarFor:    (id)     => listFnsRef.current.setReactBarFor(id),
    startLongPress:    (id, el) => listFnsRef.current.startLongPress(id, el),
    cancelLongPress:   ()       => listFnsRef.current.cancelLongPress(),
    onMediaLoad:       ()       => listFnsRef.current.handleMediaLoad(),
    openLightbox:      (url)    => listFnsRef.current.setLightboxUrl(url),
    openTemplates:     ()       => listFnsRef.current.setShowTemplates(true),
  }), []);

  return (
    <div style={{ background: '#FFFFFF', borderRadius: '20px', padding: '12px', boxShadow: '0 2px 16px rgba(0,0,0,0.07)', display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}>

      {toConfirm && (
        <div role="alert" data-testid="merge-confirm" style={{ flexShrink: 0, display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '8px 12px', background: '#FFF4D6', border: '1px solid #f0c040', borderRadius: '12px', padding: '10px 14px', marginBottom: '10px' }}>
          <p style={{ flex: '1 1 220px', margin: 0, fontSize: '13px', fontWeight: 700, color: '#7a5c00', lineHeight: 1.45 }}>
            ⚠️ Unido con código. Confirmá que sea la misma persona antes de cargar o pagar.
          </p>
          <button type="button" onClick={confirmMerge} disabled={confirming} style={{ background: '#1a1a1a', color: '#C8FF00', fontWeight: 800, fontSize: '13px', border: 'none', borderRadius: '10px', padding: '9px 16px', cursor: confirming ? 'default' : 'pointer', opacity: confirming ? 0.6 : 1 }}>
            {confirming ? 'Guardando…' : 'Confirmado'}
          </button>
        </div>
      )}

      {/* Message list (scroller externo) + contenido observado por el RO.
          flex:1 + minHeight:0 → es el ÚNICO que scrollea; la caja queda fija abajo. */}
      <div
        ref={listRef}
        onScroll={updateNearBottom}
        style={{ flex: 1, minHeight: 0, overflowY: 'auto', paddingRight: '4px', marginBottom: '10px' }}
      >
      <div ref={contentRef} style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
        {hasOlder && (
          <button
            type="button"
            onClick={loadOlder}
            disabled={loadingOlder}
            style={{
              alignSelf: 'center', margin: '2px 0 4px', padding: '6px 16px', fontSize: '12px',
              fontWeight: 700, color: '#666', background: '#F0F0F0', border: 'none',
              borderRadius: '999px', cursor: loadingOlder ? 'default' : 'pointer',
              opacity: loadingOlder ? 0.6 : 1,
            }}
          >
            {loadingOlder ? 'Cargando…' : 'Ver mensajes anteriores'}
          </button>
        )}
        {loadError && messages.length === 0 && (
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '10px', background: '#FDECEA', color: '#B71C1C', borderRadius: '12px', padding: '10px 14px', fontSize: '13px' }}>
            <span>⚠ No se pudieron cargar los mensajes.</span>
            <button type="button" onClick={() => fetchMessages()} style={{ background: 'none', border: 'none', cursor: 'pointer', color: '#B71C1C', fontWeight: 700, textDecoration: 'underline', fontSize: '13px', padding: 0 }}>Reintentar</button>
          </div>
        )}
        <MessageList
          rows={rows}
          labels={labels}
          cajaEnabled={cajaEnabled}
          canEdit={canEdit}
          canDelete={canDelete}
          editingId={editingId}
          editingContent={editingContent}
          savingEdit={savingEdit}
          deletingMessageId={deletingMessageId}
          verifSentIds={verifSentIds}
          verifSendingId={verifSendingId}
          reactBarFor={reactBarFor}
          reactBarDir={reactBarDir}
          reactBarLeaveTimer={reactBarLeaveTimer}
          h={listHandlers}
        />
      </div>
      </div>

      {/* Input area — fija abajo, no se encoge */}
      <div style={{ position: 'relative', flexShrink: 0 }} ref={qrPanelRef}>

        {/* Quick-reply panel */}
        {showQR && (
          <div style={{ position: 'absolute', bottom: 'calc(100% + 8px)', left: 0, right: 0, background: '#fff', borderRadius: '16px', boxShadow: '0 4px 24px rgba(0,0,0,0.13)', padding: '8px', zIndex: 50, maxHeight: '240px', overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: '4px' }}>
            {quickReplies.length === 0 ? (
              <p style={{ fontSize: '13px', color: '#999', padding: '10px 12px', margin: 0 }}>No hay respuestas rápidas. Creá una en Configuración.</p>
            ) : quickReplies.map((qr) => (
              <button
                key={qr.id}
                type="button"
                onClick={() => { composerRef.current?.setText(qr.content); setShowQR(false); }}
                style={{ background: 'none', border: 'none', borderRadius: '10px', padding: '10px 14px', textAlign: 'left', cursor: 'pointer' }}
                onMouseEnter={(e) => (e.currentTarget.style.background = '#F5F5F5')}
                onMouseLeave={(e) => (e.currentTarget.style.background = 'none')}
              >
                {/* Naranja, no el lima de marca: el lima es para fondo oscuro y acá
                    el panel es blanco (1.4:1 de contraste, ilegible). #D35400 da 4.6:1. */}
                <p style={{ fontSize: '11px', fontWeight: 700, color: '#D35400', margin: '0 0 2px 0', textTransform: 'uppercase', letterSpacing: '0.08em' }}>{qr.title}</p>
                <p style={{ fontSize: '13px', color: '#333', margin: 0, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{qr.content}</p>
              </button>
            ))}
          </div>
        )}

        {/* Emoji picker panel */}
        {showEmoji && (
          <div style={{ position: 'absolute', bottom: 'calc(100% + 8px)', left: 0, zIndex: 50, background: '#fff', borderRadius: '12px', boxShadow: '0 6px 24px rgba(0,0,0,0.18)', padding: '8px', width: '320px' }}>
            {/* Búsqueda en español (el picker solo busca en inglés) */}
            <input
              value={emojiQuery}
              onChange={(e) => setEmojiQuery(e.target.value)}
              placeholder="Buscar en español: fuego, suerte, plata…"
              style={{ width: '100%', padding: '8px 12px', border: '1px solid #eee', borderRadius: '8px', fontSize: '13px', outline: 'none', marginBottom: '8px', boxSizing: 'border-box' }}
            />
            {emojiQuery.trim() && (
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '2px', marginBottom: '8px', maxHeight: '96px', overflowY: 'auto' }}>
                {searchEmojisEs(emojiQuery).length === 0 ? (
                  <span style={{ fontSize: '12px', color: '#999', padding: '4px' }}>Sin resultados en español. Usá el listado de abajo.</span>
                ) : (
                  searchEmojisEs(emojiQuery).map((e, i) => (
                    <button
                      key={i}
                      type="button"
                      onClick={() => { composerRef.current?.insertEmoji(e); setShowEmoji(false); setEmojiQuery(''); }}
                      style={{ background: 'none', border: 'none', cursor: 'pointer', fontSize: '22px', padding: '2px', lineHeight: 1 }}
                    >
                      {e}
                    </button>
                  ))
                )}
              </div>
            )}
            <EmojiPicker
              onEmojiClick={(data) => { composerRef.current?.insertEmoji(data.emoji); setShowEmoji(false); }}
              searchPlaceHolder="Buscar emoji..."
              searchPlaceholder="Buscar emoji..."
              categories={EMOJI_CATEGORIES}
              previewConfig={{ defaultCaption: 'Elegí un emoji…', showPreview: true, defaultEmoji: '1f60a' }}
              lazyLoadEmojis
            />
          </div>
        )}

        {/* Menú "+" — acciones colapsadas (rápidas / emoji / adjuntar) */}
        {showActions && (
          <div style={{ position: 'absolute', bottom: 'calc(100% + 8px)', left: 0, background: '#fff', borderRadius: '14px', boxShadow: '0 4px 24px rgba(0,0,0,0.16)', padding: '4px', zIndex: 50, display: 'flex', flexDirection: 'column', minWidth: '200px' }}>
            <button
              type="button"
              onClick={() => { setShowActions(false); setShowEmoji(false); setShowQR(true); }}
              style={actionItem}
              onMouseEnter={(e) => (e.currentTarget.style.background = '#F5F5F5')}
              onMouseLeave={(e) => (e.currentTarget.style.background = 'none')}
            ><span style={actionIcon}>⚡</span> Respuestas rápidas</button>
            <button
              type="button"
              onClick={() => { setShowActions(false); setShowQR(false); setShowEmoji(true); }}
              style={actionItem}
              onMouseEnter={(e) => (e.currentTarget.style.background = '#F5F5F5')}
              onMouseLeave={(e) => (e.currentTarget.style.background = 'none')}
            ><span style={actionIcon}>😊</span> Emoji</button>
            {([
              ['🖼️', 'Foto', photoInputRef],
              ['📄', 'Documento', docInputRef],
            ] as const).map(([icon, label, ref]) => (
              <button
                key={label}
                type="button"
                onClick={() => { setShowActions(false); ref.current?.click(); }}
                style={actionItem}
                onMouseEnter={(e) => (e.currentTarget.style.background = '#F5F5F5')}
                onMouseLeave={(e) => (e.currentTarget.style.background = 'none')}
              ><span style={actionIcon}>{icon}</span> {label}</button>
            ))}
            {canInvite && !mixed && (
              <button
                type="button"
                onClick={() => {
                  setShowActions(false);
                  if (composerRef.current?.getText().trim() && !confirm('Ya hay algo escrito. ¿Reemplazarlo por la invitación?')) return;
                  setInviteOpen(true);
                }}
                style={actionItem}
                onMouseEnter={(e) => (e.currentTarget.style.background = '#F5F5F5')}
                onMouseLeave={(e) => (e.currentTarget.style.background = 'none')}
              ><span style={actionIcon}><TelegramIcon size={18} /></span> Invitar a Telegram</button>
            )}
            {/* Crear usuario casino: mismo gate que el botón de ContactHeader
                (casino activo + el contacto aún no tiene usuario). */}
            {casinoDepositEnabled && !casinoUser && (
              <button
                type="button"
                onClick={() => { setShowActions(false); setCreateCasinoOpen(true); }}
                style={actionItem}
                onMouseEnter={(e) => (e.currentTarget.style.background = '#F5F5F5')}
                onMouseLeave={(e) => (e.currentTarget.style.background = 'none')}
              ><span style={actionIcon}>🎰</span> Crear usuario casino</button>
            )}
          </div>
        )}

        {inviteOpen && <InviteTelegramModal contactId={contactId} onSent={() => { closeInvite(); fetchMessages(); }} onClose={closeInvite} />}

        {createCasinoOpen && (
          <CasinoCreateUserModal
            contactId={contactId}
            contactName={contactName ?? null}
            onClose={() => setCreateCasinoOpen(false)}
            onCreated={(u, message) => {
              setCasinoUser(u);
              setCreateCasinoOpen(false);
              if (message) window.dispatchEvent(new CustomEvent('iris:casino-credentials', { detail: { contactId, message } }));
            }}
          />
        )}

        {/* Image preview */}
        {imagePreview && (
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px', background: '#F5F5F5', borderRadius: '14px', padding: '10px 14px', marginBottom: '10px' }}>
            <img src={imagePreview} alt="preview" style={{ width: '56px', height: '56px', objectFit: 'cover', borderRadius: '8px', flexShrink: 0 }} />
            <p style={{ fontSize: '13px', color: '#555', margin: 0, flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{imageFile?.name || 'Imagen pegada'}</p>
            <button type="button" onClick={clearImage} style={{ background: 'none', border: 'none', cursor: 'pointer', color: '#999', fontSize: '20px', lineHeight: 1, padding: '4px' }}>×</button>
          </div>
        )}

        {attachedFile && (
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px', background: '#F5F5F5', borderRadius: '14px', padding: '10px 14px', marginBottom: '10px' }}>
            <span style={{ fontSize: '24px', lineHeight: 1 }}>📄</span>
            <p style={{ fontSize: '13px', color: '#555', margin: 0, flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{attachedFile.name}</p>
            <span style={{ fontSize: '12px', color: '#999', flexShrink: 0 }}>{formatSize(attachedFile.size)}</span>
            <button type="button" onClick={() => setAttachedFile(null)} aria-label="Quitar archivo" style={{ background: 'none', border: 'none', cursor: 'pointer', color: '#999', fontSize: '20px', lineHeight: 1, padding: '4px' }}>×</button>
          </div>
        )}

        {/* Uno por opción: con imágenes y documentos juntos, Android mezcla cámara, galería y
            archivos en el mismo selector. Foto va sin capture para poder elegir cámara o galería. */}
        <input ref={photoInputRef} type="file" accept="image/*" style={{ display: 'none' }} onChange={pickPhoto} />
        <input ref={docInputRef} type="file" accept={DOCUMENT_ACCEPT} style={{ display: 'none' }} onChange={pickDocument} />
        <input ref={audioInputRef} type="file" accept="audio/*" style={{ display: 'none' }} onChange={handleAudioFileChange} />

        {/* Error de envío visible (A3) */}
        {sendError && (
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px', background: '#FDECEA', color: '#B71C1C', borderRadius: '12px', padding: '10px 14px', marginBottom: '10px', fontSize: '13px', flexWrap: 'wrap' }}>
            <span style={{ flex: 1, minWidth: '160px' }}>⚠ {sendError}</span>
            {!/telegram/i.test(sendError) && is24hWindowError(sendError) && (
              <button
                type="button"
                onClick={() => setShowTemplates(true)}
                style={{ background: '#1a1a1a', color: '#C8FF00', border: 'none', borderRadius: '8px', padding: '6px 12px', fontSize: '12px', fontWeight: 700, cursor: 'pointer', whiteSpace: 'nowrap' }}
              >
                Usar plantilla
              </button>
            )}
            <button type="button" onClick={() => setSendError(null)} aria-label="Cerrar" style={{ background: 'none', border: 'none', cursor: 'pointer', color: '#B71C1C', fontSize: '18px', lineHeight: 1, padding: '2px' }}>×</button>
          </div>
        )}

        {current && <ReplyChannel options={options} current={current} onChange={changeVia} />}

        <form onSubmit={handleSend} className="chat-input-row" style={{ display: 'flex', alignItems: 'flex-end', gap: '6px', background: '#fff', borderTop: '1px solid #eee', padding: '8px 12px' }}>

          {isRecording ? (
            /* Grabando: indicador con timer + botón detener */
            <>
              <div style={{ flex: 1, minWidth: 0, display: 'flex', alignItems: 'center', gap: '10px', height: '44px', padding: '0 10px', color: '#E53935', fontWeight: 700, fontSize: '14px' }}>
                <span style={{ display: 'inline-block', width: '10px', height: '10px', borderRadius: '50%', background: '#E53935', animation: 'pulse 1s infinite', flexShrink: 0 }} />
                Grabando… {formatSeconds(recordingSeconds)}
              </div>
              <button type="button" onClick={stopRecording} title="Detener grabación" aria-label="Detener grabación" className="wa-send-btn" style={{ background: '#E53935' }}>⏹</button>
            </>
          ) : audioBlob ? (
            /* Audio grabado: preview con reproductor + cancelar + enviar */
            <>
              <button type="button" onClick={clearAudio} title="Descartar audio" aria-label="Descartar audio" className="wa-icon-btn" style={{ color: '#E53935', fontSize: '18px' }}>🗑️</button>
              <audio controls src={audioPreviewUrl ?? undefined} style={{ flex: 1, minWidth: 0, height: '40px' }} />
              <button type="submit" disabled={!canSendAudio} title="Enviar audio" aria-label="Enviar audio" className="wa-send-btn" style={{ background: canSendAudio ? '#C8FF00' : '#e0e0e0', color: '#000' }}>
                {loading ? '…' : cooldown ? '✓' : (
                  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                    <path d="M3 11.5 L21 3 L13.5 21 L11 13.5 Z" fill="#000" stroke="#000" strokeWidth="1.2" strokeLinejoin="round" />
                  </svg>
                )}
              </button>
            </>
          ) : (
            /* Estado normal: botón "+" y el composer aislado (textarea + micrófono/
               enviar). El texto vive en <Composer/>, así tipear no re-renderiza la
               lista de mensajes. El botón de enviar es type="submit" → lo recoge este
               mismo <form>. El padre lo controla por composerRef. */
            <>
              <button
                type="button"
                onClick={() => { setShowQR(false); setShowEmoji(false); setShowActions((v) => !v); }}
                title="Más acciones"
                aria-label="Más acciones"
                className="wa-icon-btn"
                style={{ background: showActions ? '#E8FFB0' : 'transparent', fontSize: '26px' }}
              >+</button>

              <Composer
                ref={composerRef}
                disabled={loading || cooldown}
                loading={loading}
                cooldown={cooldown}
                hasAttachment={!!imageFile || !!attachedFile}
                onSend={() => handleSend()}
                onPaste={handlePasteImage}
                onStartRecording={startRecording}
              />
            </>
          )}
        </form>
      </div>

      {/* Lightbox simple para ver la imagen en tamaño completo */}
      {lightboxUrl && (
        <div
          onClick={() => setLightboxUrl(null)}
          style={{
            position: 'fixed', inset: 0, zIndex: 1000,
            background: 'rgba(0,0,0,0.85)',
            display: 'flex', alignItems: 'center', justifyContent: 'center',
            padding: safePad(20), cursor: 'zoom-out',
          }}
        >
          <img
            src={lightboxUrl}
            alt="imagen completa"
            onClick={(e) => e.stopPropagation()}
            style={{ maxWidth: '95vw', maxHeight: 'min(90vh, 100%)', objectFit: 'contain', borderRadius: '8px' }}
          />
          <button
            onClick={() => setLightboxUrl(null)}
            aria-label="Cerrar"
            style={{
              position: 'fixed', top: 'calc(16px + var(--sat))', right: 'calc(20px + var(--sar))',
              background: 'rgba(255,255,255,0.15)', color: '#fff', border: 'none',
              borderRadius: '50%', width: '40px', height: '40px', fontSize: '22px',
              cursor: 'pointer', lineHeight: 1,
            }}
          >×</button>
        </div>
      )}

      {/* Selector de plantillas (fallback ventana 24h) */}
      {showTemplates && (
        <div
          onClick={() => !templateSending && setShowTemplates(false)}
          style={{ position: 'fixed', inset: 0, zIndex: 1100, background: 'rgba(0,0,0,0.55)', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: safePad(20) }}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            role="dialog"
            aria-modal="true"
            style={{ background: '#fff', borderRadius: '18px', padding: '20px', width: '100%', maxWidth: '440px', maxHeight: 'min(80vh, 100%)', overflowY: 'auto', boxShadow: '0 20px 60px rgba(0,0,0,0.35)' }}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '6px' }}>
              <h3 style={{ fontSize: '17px', fontWeight: 800, color: '#000', margin: 0 }}>Enviar por plantilla</h3>
              <button type="button" onClick={() => !templateSending && setShowTemplates(false)} aria-label="Cerrar" style={{ background: 'none', border: 'none', cursor: 'pointer', color: '#999', fontSize: '22px', lineHeight: 1, padding: '2px' }}>×</button>
            </div>
            <p style={{ fontSize: '12px', color: '#888', margin: '0 0 14px 0' }}>
              Pasaron más de 24&nbsp;h desde el último mensaje del cliente. Enviá una plantilla aprobada para reabrir la conversación.
            </p>

            <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
              {templatesErr ? (
                <p style={{ margin: 0, fontSize: '13px', color: '#d33' }}>No se pudieron cargar las plantillas. Cerrá y volvé a intentar.</p>
              ) : templates === null ? (
                <p style={{ margin: 0, fontSize: '13px', color: '#888' }}>Cargando plantillas…</p>
              ) : templates.length === 0 ? (
                <p style={{ margin: 0, fontSize: '13px', color: '#888', lineHeight: 1.45 }}>Esta línea no tiene plantillas aprobadas por Meta. Se crean y se envían a aprobar desde la pantalla de Plantillas.</p>
              ) : templates.map((t) => (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => sendTemplate(t.id)}
                  disabled={templateSending || !t.sendable}
                  style={{
                    textAlign: 'left', background: '#F7F7F7', border: '1px solid #eee', borderRadius: '12px',
                    padding: '12px 14px', cursor: templateSending || !t.sendable ? 'not-allowed' : 'pointer', opacity: templateSending || !t.sendable ? 0.6 : 1,
                  }}
                >
                  <p style={{ margin: '0 0 4px 0', fontSize: '12px', fontWeight: 800, color: '#1a1a1a', display: 'flex', alignItems: 'center', gap: '6px' }}>
                    ⚡ {t.name}
                    <span style={{ fontWeight: 600, color: '#aaa', fontSize: '10px', textTransform: 'uppercase', letterSpacing: '0.04em' }}>{t.language}</span>
                  </p>
                  <p style={{ margin: 0, fontSize: '13px', color: '#555', lineHeight: 1.45 }}>
                    {renderWithName(t.body, '[nombre]')}
                  </p>
                  {!t.sendable && (
                    <p style={{ margin: '4px 0 0 0', fontSize: '11px', color: '#b45309' }}>Pide más datos que el nombre: mandala desde Campañas.</p>
                  )}
                </button>
              ))}
            </div>

            {templateSending && (
              <p style={{ fontSize: '12px', color: '#888', textAlign: 'center', margin: '12px 0 0 0' }}>Enviando plantilla…</p>
            )}
          </div>
        </div>
      )}

      <style>{`
        @keyframes pulse { 0%,100%{opacity:1} 50%{opacity:0.3} }
        /* Botones de la barra estilo WhatsApp */
        .wa-icon-btn {
          width: 40px; height: 40px; min-width: 40px; flex-shrink: 0; padding: 0;
          border: none; border-radius: 50%; background: transparent; color: #54656f;
          font-size: 20px; line-height: 1; cursor: pointer;
          display: flex; align-items: center; justify-content: center;
        }
        .wa-icon-btn:hover { background: #f0f2f5; }
        .wa-icon-btn:disabled { opacity: .4; cursor: not-allowed; }
        .wa-send-btn {
          width: 44px; height: 44px; min-width: 44px; flex-shrink: 0; padding: 0;
          border: none; border-radius: 50%; cursor: pointer; color: #fff; font-size: 18px;
          display: flex; align-items: center; justify-content: center;
        }
        /* Mobile: tap targets ≥ 44px */
        @media (max-width: 768px) {
          .wa-icon-btn { width: 44px; height: 44px; min-width: 44px; }
        }
      `}</style>
    </div>
  );
}
