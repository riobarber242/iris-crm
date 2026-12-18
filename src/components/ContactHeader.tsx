"use client";

import React, { useState, useEffect, useRef } from 'react';
import { useAuth } from './AuthProvider';
import { InfoCategorias } from '@/components/ui/InfoCategorias';
import CasinoCreateUserModal from './CasinoCreateUserModal';
import MergeContactModal from './MergeContactModal';
import { TelegramIcon } from '@/components/ui/TelegramIcon';
import { telegramLabel } from '@/lib/telegram/label';

const MERGE_BUTTON: React.CSSProperties = {
  background: '#e8f4fd', color: '#1a6fa3', fontWeight: 700, border: 'none',
  borderRadius: '8px', padding: '4px 12px', cursor: 'pointer', fontSize: '12px',
};

type AgentOption = { id: string; name: string; active: boolean };

const PROVINCIAS = [
  'CABA', 'Buenos Aires', 'Catamarca', 'Chaco', 'Chubut', 'Córdoba',
  'Corrientes', 'Entre Ríos', 'Formosa', 'Jujuy', 'La Pampa', 'La Rioja',
  'Mendoza', 'Misiones', 'Neuquén', 'Río Negro', 'Salta', 'San Juan',
  'San Luis', 'Santa Cruz', 'Santa Fe', 'Santiago del Estero',
  'Tierra del Fuego', 'Tucumán',
];

const STATUS_OPTIONS = [
  { value: 'nuevo',          label: 'Nuevo' },
  { value: 'cliente_activo', label: 'Cliente activo' },
  { value: 'inactivo',       label: 'Inactivo' },
  { value: 'en_proceso',     label: 'En proceso' },
];

// Tonos de globals.css, la fuente única de los colores de categoría. en_proceso
// iba en lima, o sea idéntico a cliente_activo: dos categorías distintas del
// mismo color. Va en ámbar, como en Contactos, Top Clientes y el mapa.
const STATUS_COLOR: Record<string, { bg: string; fg: string }> = {
  nuevo:          { bg: 'var(--status-nuevo)',    fg: '#000' },
  cliente_activo: { bg: 'var(--status-activo)',   fg: '#000' },
  inactivo:       { bg: 'var(--status-inactivo)', fg: '#fff' },
  en_proceso:     { bg: 'var(--status-proceso)',  fg: '#000' },
};

const BOT_STATE_LABEL: Record<string, string> = {
  greeting:          'Saludó',
  asked_intention:   'Esperando intención',
  waiting_screenshot:'Esperando screenshot',
  asked_if_loader:   'Preguntó si carga',
  asked_name:        'Esperando nombre',
  done:              'Flujo completado',
  en_proceso:        'Flujo completado',
  known_client:      'Cliente reconocido',
};


type OptOutInfo = {
  reason: 'boton_negativo' | 'numero_invalido' | 'manual' | 'baja_cliente';
  created_at: string;
  created_by_name: string | null;
  campaign_name: string | null;
};

// Línea de detalle del banner: por qué y quién lo marcó.
function optOutDetail(o: OptOutInfo): string {
  const motivo = o.reason === 'boton_negativo'
    ? `Dijo que no${o.campaign_name ? ` en ${o.campaign_name}` : ' en una campaña'}`
    : o.reason === 'numero_invalido'
      ? `Número inválido${o.campaign_name ? ` en ${o.campaign_name}` : ''}`
      : o.reason === 'baja_cliente' ? 'Pidió la baja por mensaje' : 'Marcado a mano';
  const fecha = new Date(o.created_at).toLocaleDateString('es-AR', { timeZone: 'America/Argentina/Buenos_Aires' });
  return `${motivo} · ${o.created_by_name ? `por ${o.created_by_name} ` : ''}el ${fecha}`;
}

const shortDate = (iso: string) => new Date(iso).toLocaleDateString('es-AR', { timeZone: 'America/Argentina/Buenos_Aires' });

export default function ContactHeader({
  contactId,
  phone,
  telegram,
  canMerge = false,
  contactName,
  casinoDepositEnabled,
  initialCasinoUsername,
  initialBlocked,
  initialStatus,
  conversationState,
  initialNotes,
  initialProvincia,
  initialAssignedAgentId,
  recargasCount,
  recargasMonto,
}: {
  contactId:              string;
  phone:                  string | null;
  // Contactos con Telegram. Sin teléfono es solo de Telegram: no tiene bot ni campañas.
  // Con teléfono es un WhatsApp unido a un Telegram.
  telegram?:              { name: string | null; username: string | null } | null;
  canMerge?:              boolean; // el cliente tiene Telegram: se puede unir
  contactName?:           string | null;
  casinoDepositEnabled?:  boolean;
  initialCasinoUsername?: string | null;
  initialBlocked?:        boolean;
  initialStatus?:         string | null;
  conversationState?:     string | null;
  initialNotes?:          string;
  initialProvincia?:      string | null;
  initialAssignedAgentId?: string | null;
  recargasCount?:         number;
  recargasMonto?:         number;
}) {
  const [casinoUser,    setCasinoUser]    = useState(initialCasinoUsername ?? '');
  const [editing,       setEditing]       = useState(false);
  const [loading,       setLoading]       = useState(false);
  const [blocked,       setBlocked]       = useState(initialBlocked ?? false);
  // "No molestar" (contact_optouts, por teléfono): solo excluye de campañas; el bot
  // y el chat siguen igual. null = sin marca (o todavía cargando).
  const [optOut,        setOptOut]        = useState<OptOutInfo | null>(null);
  const [optOutBusy,    setOptOutBusy]    = useState(false);
  const [status,        setStatus]        = useState(initialStatus ?? 'nuevo');
  const [statusLoading, setStatusLoading] = useState(false);
  const [notes,         setNotes]         = useState(initialNotes ?? '');
  const [notesEditing,  setNotesEditing]  = useState(false);
  const [notesSaving,   setNotesSaving]   = useState(false);
  // Panel flotante de notas + toast de "nota nueva".
  const [notesOpen,     setNotesOpen]     = useState(false);
  const [toastNote,     setToastNote]     = useState<string | null>(null);
  const notesRef = useRef<HTMLDivElement>(null);
  const [botState,      setBotState]      = useState(conversationState ?? null);
  const [resetLoading,  setResetLoading]  = useState(false);
  const [provincia,     setProvincia]     = useState(initialProvincia ?? '');
  const [assignedAgent, setAssignedAgent] = useState(initialAssignedAgentId ?? '');
  const [agents,        setAgents]        = useState<AgentOption[]>([]);

  // Header colapsable (mobile): la fila compacta queda siempre visible y el resto
  // se expande/contrae. Default colapsado para que el chat ocupe más alto.
  const [expanded, setExpanded] = useState(false);

  // ── Crear usuario casino (el modal vive en CasinoCreateUserModal) ──
  const [createOpen, setCreateOpen] = useState(false);

  const { agent } = useAuth();
  const isAdmin = agent?.role === 'admin';

  // ── Unir WhatsApp y Telegram (api/contacts/merge) ──
  const telegramOnly = !!telegram && !phone;
  const merged       = !!telegram && !!phone;
  const canUndo      = isAdmin || agent?.role === 'agent';
  const [mergeOpen,  setMergeOpen]  = useState(false);
  const [merge,      setMerge]      = useState<{
    id: string; method: 'manual' | 'codigo'; merged_by_name: string | null; merged_at: string;
    confirmed_by_name: string | null; confirmed_at: string | null;
  } | null>(null);
  const [undoing,    setUndoing]    = useState(false);
  useEffect(() => {
    setMerge(null);
    if (!merged) return;
    let cancelled = false;
    const load = () => {
      fetch(`/api/contacts/merge?contactId=${contactId}`, { cache: 'no-store' })
        .then((r) => (r.ok ? r.json() : null))
        .then((d) => { if (!cancelled) setMerge(d?.merge ?? null); })
        .catch(() => {});
    };
    load();
    window.addEventListener('iris:merge-confirmed', load); // lo confirmaron en el chat
    return () => { cancelled = true; window.removeEventListener('iris:merge-confirmed', load); };
  }, [contactId, merged]);

  async function undoMerge() {
    if (!merge || !confirm('¿Deshacer la unión? El chat de Telegram vuelve a ser un contacto aparte, con sus mensajes y sus cargas. Lo de WhatsApp queda acá.')) return;
    setUndoing(true);
    try {
      const res = await fetch('/api/contacts/merge', {
        method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mergeId: merge.id }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || data?.notice) alert(data?.notice ?? data?.error ?? 'No se pudo deshacer.');
      if (res.ok) { window.location.reload(); return; }
    } catch {
      alert('Error de red. Recargá la página para ver si se deshizo.');
    }
    setUndoing(false);
  }

  // El admin necesita la lista de operadores para reasignar el chat.
  useEffect(() => {
    if (!isAdmin) return;
    fetch('/api/agents')
      .then((r) => (r.ok ? r.json() : []))
      .then((d: AgentOption[]) => setAgents(Array.isArray(d) ? d : []))
      .catch(() => {});
  }, [isAdmin]);

  // Cerrar el panel de notas al clickear afuera.
  useEffect(() => {
    if (!notesOpen) return;
    function onClickOutside(e: MouseEvent) {
      if (notesRef.current && !notesRef.current.contains(e.target as Node)) setNotesOpen(false);
    }
    document.addEventListener('mousedown', onClickOutside);
    return () => document.removeEventListener('mousedown', onClickOutside);
  }, [notesOpen]);

  // Toast de nota nueva: escucha el evento custom y muestra el toast flotante.
  useEffect(() => {
    function onNotaNueva(e: Event) {
      const detail = (e as CustomEvent).detail;
      setToastNote(typeof detail === 'string' ? detail : '');
    }
    window.addEventListener('iris:nota-nueva', onNotaNueva as EventListener);
    return () => window.removeEventListener('iris:nota-nueva', onNotaNueva as EventListener);
  }, []);

  // Auto-cierre del toast a los 8 s.
  useEffect(() => {
    if (toastNote === null) return;
    const t = setTimeout(() => setToastNote(null), 8000);
    return () => clearTimeout(t);
  }, [toastNote]);

  async function saveAssignedAgent(value: string) {
    setAssignedAgent(value);
    await fetch('/api/conversations', {
      method:  'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body:    JSON.stringify({ contactId, assigned_agent_id: value || null }),
    }).catch(() => {});
  }

  async function handleStatusChange(newStatus: string) {
    setStatusLoading(true);
    try {
      await fetch('/api/conversations', {
        method:  'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body:    JSON.stringify({ contactId, status: newStatus }),
      });
      setStatus(newStatus);
    } catch {}
    setStatusLoading(false);
  }

  useEffect(() => {
    if (telegramOnly) return;
    let cancelled = false;
    fetch(`/api/contacts/optout?contactId=${contactId}`, { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => { if (!cancelled) setOptOut(d?.optedOut ? d : null); })
      .catch(() => {});
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [contactId]);

  async function toggleOptOut() {
    if (optOut?.reason === 'baja_cliente' && !confirm('Esta persona pidió la baja. ¿Quitar igual el "No molestar"? Va a volver a recibir campañas.')) return;
    setOptOutBusy(true);
    try {
      const res = await fetch('/api/contacts/optout', {
        method:  optOut ? 'DELETE' : 'POST',
        headers: { 'Content-Type': 'application/json' },
        body:    JSON.stringify({ contactId }),
      });
      if (res.ok) {
        if (optOut) setOptOut(null);
        else setOptOut({ reason: 'manual', created_at: new Date().toISOString(), created_by_name: agent?.name ?? null, campaign_name: null });
      }
    } catch {}
    setOptOutBusy(false);
  }

  async function handleBlock() {
    if (!confirm('¿Seguro que querés bloquear este contacto? El bot dejará de responderle.')) return;
    await fetch('/api/conversations', {
      method:  'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body:    JSON.stringify({ contactId, blocked: true }),
    });
    setBlocked(true);
    window.location.reload();
  }

  async function handleUnblock() {
    await fetch('/api/conversations', {
      method:  'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body:    JSON.stringify({ contactId, blocked: false }),
    });
    setBlocked(false);
    window.location.reload();
  }

  async function save() {
    setLoading(true);
    try {
      const res = await fetch('/api/conversations', {
        method:  'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body:    JSON.stringify({ contactId, casino_username: casinoUser }),
      });
      if (res.ok) setEditing(false);
    } catch {}
    setLoading(false);
  }


  async function resetBot() {
    if (!confirm('¿Reiniciar el flujo del bot? El bot volverá a atender a este contacto desde cero.')) return;
    setResetLoading(true);
    try {
      await fetch('/api/conversations', {
        method:  'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body:    JSON.stringify({ contactId, conversation_state: null, status: 'nuevo' }),
      });
      setBotState(null);
      setStatus('nuevo');
    } catch {}
    setResetLoading(false);
  }

  async function saveProvincia(value: string) {
    setProvincia(value);
    await fetch('/api/conversations', {
      method:  'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body:    JSON.stringify({ contactId, provincia: value || null }),
    }).catch(() => {});
  }

  async function saveNotes() {
    setNotesSaving(true);
    try {
      const res = await fetch('/api/conversations', {
        method:  'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body:    JSON.stringify({ contactId, notes }),
      });
      if (res.ok) {
        setNotesEditing(false);
        setNotesOpen(false);
        // Aviso global: dispara el toast de nota nueva (si hay contenido).
        if (notes.trim()) {
          window.dispatchEvent(new CustomEvent('iris:nota-nueva', { detail: notes.trim() }));
        }
      }
    } catch {}
    setNotesSaving(false);
  }

  const subtitle = [phone, telegram && telegramLabel(telegram.name, telegram.username)].filter(Boolean).join(' · ');
  const display  = casinoUser || telegram?.name || subtitle;
  const initial  = display.charAt(0).toUpperCase();
  const botLabel = botState ? (BOT_STATE_LABEL[botState] ?? botState) : null;
  const hasRecargas = (recargasCount ?? 0) > 0;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>

      {/* ── Banner de contacto bloqueado ── */}
      {blocked && (
        <div style={{
          background: '#fff0f0', border: '1px solid #f08080',
          borderRadius: '12px', padding: '10px 16px',
          display: 'flex', alignItems: 'center', gap: '10px',
        }}>
          <span style={{ fontSize: '16px' }}>🚫</span>
          <p style={{ fontSize: '13px', color: '#c0392b', fontWeight: 700, margin: 0 }}>
            Este contacto está bloqueado — el bot no le responde y no recibirá mensajes automáticos.
          </p>
        </div>
      )}

      {/* ── Banner de "no molestar" ── */}
      {optOut && (
        <div style={{
          background: '#eef0f5', border: '1px solid #c9cfdf',
          borderRadius: '12px', padding: '10px 16px',
          display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap',
        }}>
          <span style={{ fontSize: '16px' }}>🔕</span>
          <p style={{ fontSize: '13px', color: '#34405e', fontWeight: 700, margin: 0, flex: 1, minWidth: '200px' }}>
            No molestar · no recibe campañas
            <span style={{ display: 'block', fontWeight: 400, color: '#5d6780', fontSize: '12px' }}>
              {optOutDetail(optOut)}
            </span>
          </p>
          <button onClick={toggleOptOut} disabled={optOutBusy} style={{
            background: 'transparent', color: '#34405e', fontWeight: 700, border: '1px solid #c9cfdf',
            borderRadius: '8px', padding: '4px 12px', cursor: optOutBusy ? 'not-allowed' : 'pointer', fontSize: '12px',
          }}>
            Quitar
          </button>
        </div>
      )}

      {/* ── Fila principal colapsada (siempre visible) ── */}
      <div style={{
        background: '#FFFFFF', borderRadius: '16px', padding: '6px 12px',
        boxShadow: '0 2px 16px rgba(0,0,0,0.07)', display: 'flex',
        alignItems: 'center', gap: '12px', width: '100%',
      }}>
        {/* Avatar */}
        <div style={{
          width: '32px', height: '32px', borderRadius: '50%', background: '#C8FF00',
          display: 'flex', alignItems: 'center', justifyContent: 'center',
          fontWeight: 800, fontSize: '14px', color: '#000', flexShrink: 0,
        }}>
          {initial}
        </div>

        {/* Nombre/usuario casino + teléfono */}
        <div style={{ flex: 1, minWidth: 0 }}>
          {casinoUser && (
            <p style={{ fontSize: '15px', fontWeight: 800, color: '#000', margin: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              🎰 {casinoUser}
            </p>
          )}
          <p style={{ fontSize: '12px', color: '#999', margin: casinoUser ? '2px 0 0 0' : 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {telegram && <span style={{ marginRight: '5px', verticalAlign: '-3px', display: 'inline-flex' }}><TelegramIcon size={14} /></span>}
            {subtitle}
          </p>
        </div>

        {/* Pill de estado (editable, STATUS_COLOR) */}
        <select
          value={status}
          onChange={(e) => handleStatusChange(e.target.value)}
          disabled={statusLoading}
          style={{
            background:   (STATUS_COLOR[status] ?? STATUS_COLOR.nuevo).bg,
            color:        (STATUS_COLOR[status] ?? STATUS_COLOR.nuevo).fg,
            fontWeight:   700,
            fontSize:     '12px',
            border:       'none',
            borderRadius: '8px',
            padding:      '4px 10px',
            cursor:       statusLoading ? 'not-allowed' : 'pointer',
            opacity:      statusLoading ? 0.6 : 1,
            outline:      'none',
            flexShrink:   0,
          }}
        >
          {STATUS_OPTIONS.map((o) => (
            <option key={o.value} value={o.value}>{o.label}</option>
          ))}
        </select>

        {/* La categoría la calcula el sistema y un cambio manual acá se revierte:
            el ⓘ lleva a la página que lo explica. */}
        <InfoCategorias />

        {/* Notas: botón 📝 + panel flotante (anclado a este wrapper relativo). */}
        <div ref={notesRef} style={{ position: 'relative', flexShrink: 0 }}>
          <button
            onClick={() => setNotesOpen((v) => !v)}
            title="Notas internas"
            aria-label="Notas internas"
            style={{
              background: notesOpen ? '#E8FFB0' : '#F0F0F0', color: '#555', border: 'none',
              borderRadius: '8px', width: '28px', height: '28px', display: 'inline-flex',
              alignItems: 'center', justifyContent: 'center', cursor: 'pointer', fontSize: '14px', flexShrink: 0,
            }}
          >
            📝
          </button>

          {notesOpen && (
            <div className="notes-panel">
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '8px' }}>
                <p style={{ fontSize: '11px', fontWeight: 700, color: '#aaa', textTransform: 'uppercase', letterSpacing: '0.08em', margin: 0 }}>
                  Notas internas
                </p>
                <button onClick={() => setNotesOpen(false)} aria-label="Cerrar" style={{
                  background: 'transparent', color: '#999', border: 'none', cursor: 'pointer',
                  fontSize: '14px', fontWeight: 700, lineHeight: 1, padding: '2px 4px',
                }}>✕</button>
              </div>

              {notesEditing ? (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                  <textarea
                    value={notes}
                    onChange={(e) => setNotes(e.target.value)}
                    rows={4}
                    placeholder="Notas sobre este contacto (solo visibles para operadores)..."
                    autoFocus
                    style={{
                      width: '100%', background: '#F5F5F5', border: 'none', borderRadius: '10px',
                      padding: '10px 12px', fontSize: '13px', color: '#000', outline: 'none',
                      resize: 'vertical', fontFamily: 'inherit', lineHeight: 1.5, boxSizing: 'border-box',
                    }}
                  />
                  <div style={{ display: 'flex', gap: '8px' }}>
                    <button onClick={saveNotes} disabled={notesSaving} style={{
                      background: '#C8FF00', color: '#000', fontWeight: 700, fontSize: '12px',
                      border: 'none', borderRadius: '8px', padding: '6px 14px',
                      cursor: notesSaving ? 'not-allowed' : 'pointer', opacity: notesSaving ? 0.6 : 1,
                    }}>
                      {notesSaving ? 'Guardando...' : 'Guardar'}
                    </button>
                    <button onClick={() => { setNotesEditing(false); setNotes(initialNotes ?? ''); }} style={{
                      background: '#F0F0F0', color: '#666', fontWeight: 600, fontSize: '12px',
                      border: 'none', borderRadius: '8px', padding: '6px 12px', cursor: 'pointer',
                    }}>
                      Cancelar
                    </button>
                  </div>
                </div>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
                  <p style={{ fontSize: '13px', color: notes ? '#333' : '#ccc', margin: 0, lineHeight: 1.6, whiteSpace: 'pre-wrap' }}>
                    {notes || 'Sin notas. Hacé clic en Editar para agregar.'}
                  </p>
                  <button onClick={() => setNotesEditing(true)} style={{
                    alignSelf: 'flex-start', background: 'transparent', color: '#888', fontSize: '11px', fontWeight: 700,
                    border: '1px solid #e0e0e0', borderRadius: '6px', padding: '4px 10px', cursor: 'pointer',
                  }}>
                    ✏ Editar
                  </button>
                </div>
              )}
            </div>
          )}
        </div>

        {/* Toggle expandir/contraer (visible en todos los tamaños). */}
        <button
          className="ch-toggle"
          onClick={() => setExpanded((v) => !v)}
          title={expanded ? 'Contraer' : 'Expandir'}
          aria-label={expanded ? 'Contraer' : 'Expandir'}
          style={{
            background: '#F0F0F0', color: '#555', border: 'none', borderRadius: '8px',
            width: '30px', height: '30px', display: 'inline-flex', alignItems: 'center',
            justifyContent: 'center', cursor: 'pointer', fontSize: '14px', fontWeight: 800, flexShrink: 0,
          }}
        >
          {expanded ? '∧' : '∨'}
        </button>
      </div>

      {/* ── Contenido expandible (recargas, provincia, operador, botones, notas) ── */}
      <div className="ch-expandable" style={{
        maxHeight: expanded ? '2000px' : '0',
        // Al expandir: overflow visible para que nada quede tapado/clipeado.
        // Colapsado: hidden para ocultar el contenido por completo.
        overflow: expanded ? 'visible' : 'hidden',
        transition: 'max-height 0.3s ease',
        display: 'flex', flexDirection: 'column', gap: '10px',
      }}>
        {/* Tarjeta de controles del contacto */}
        <div style={{
          background: '#FFFFFF', borderRadius: '16px', padding: '16px 20px',
          boxShadow: '0 2px 16px rgba(0,0,0,0.07)',
        }}>
          {editing ? (
            <div style={{ display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }}>
              <input
                value={casinoUser}
                onChange={(e) => setCasinoUser(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter') save(); if (e.key === 'Escape') setEditing(false); }}
                placeholder="Usuario casino"
                autoFocus
                style={{
                  background: '#F5F5F5', border: 'none', borderRadius: '10px',
                  padding: '8px 12px', fontSize: '14px', color: '#000', outline: 'none', minWidth: '180px',
                }}
              />
              <button disabled={loading} onClick={save} style={{
                background: '#C8FF00', color: '#000', fontWeight: 700, border: 'none',
                borderRadius: '10px', padding: '8px 16px', cursor: 'pointer', fontSize: '13px',
              }}>
                Guardar
              </button>
              <button onClick={() => setEditing(false)} style={{
                background: '#F0F0F0', color: '#666', fontWeight: 600, border: 'none',
                borderRadius: '10px', padding: '8px 16px', cursor: 'pointer', fontSize: '13px',
              }}>
                Cancelar
              </button>
            </div>
          ) : (
            <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
              {hasRecargas && (
                <p style={{ fontSize: '12px', color: '#1a7a3a', fontWeight: 700, margin: 0, width: '100%' }}>
                  {recargasCount} recarga{(recargasCount ?? 0) !== 1 ? 's' : ''} verificada{(recargasCount ?? 0) !== 1 ? 's' : ''} · ${(recargasMonto ?? 0).toLocaleString('es-AR')} total
                </p>
              )}

              {/* Provincia selector */}
              <select
                value={provincia}
                onChange={(e) => saveProvincia(e.target.value)}
                style={{
                  background:   '#F5F5F5',
                  color:        provincia ? '#333' : '#aaa',
                  fontWeight:   600,
                  fontSize:     '12px',
                  border:       'none',
                  borderRadius: '8px',
                  padding:      '4px 10px',
                  cursor:       'pointer',
                  outline:      'none',
                }}
              >
                <option value="">📍 Provincia</option>
                {PROVINCIAS.map((p) => (
                  <option key={p} value={p}>{p}</option>
                ))}
              </select>

              {/* Asignar operador (solo admin) */}
              {isAdmin && (
                <select
                  value={assignedAgent}
                  onChange={(e) => saveAssignedAgent(e.target.value)}
                  title="Asignar este chat a un operador"
                  style={{
                    background:   assignedAgent ? '#eef6ff' : '#F5F5F5',
                    color:        assignedAgent ? '#1f6fd6' : '#aaa',
                    fontWeight:   700,
                    fontSize:     '12px',
                    border:       assignedAgent ? '1px solid #c5dcf5' : '1px solid #eee',
                    borderRadius: '8px',
                    padding:      '4px 10px',
                    cursor:       'pointer',
                    outline:      'none',
                  }}
                >
                  <option value="">👤 Sin asignar</option>
                  {agents.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.active ? a.name : `${a.name} (inactivo)`}
                    </option>
                  ))}
                </select>
              )}

              {/* Bot state badge + reset */}
              {telegramOnly ? null : botLabel ? (
                <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                  <span style={{
                    background: '#f0f4ff', color: '#3b5bdb',
                    fontSize: '11px', fontWeight: 700,
                    borderRadius: '8px', padding: '4px 10px',
                    border: '1px solid #c5cff5', whiteSpace: 'nowrap',
                  }}>
                    🤖 {botLabel}
                  </span>
                  <button
                    onClick={resetBot}
                    disabled={resetLoading}
                    title="Reiniciar flujo del bot"
                    style={{
                      background: resetLoading ? '#e0e0e0' : '#fff0f0',
                      color: '#c0392b', fontSize: '11px', fontWeight: 700,
                      border: '1px solid #f08080', borderRadius: '8px',
                      padding: '4px 8px', cursor: resetLoading ? 'not-allowed' : 'pointer',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {resetLoading ? '...' : '↺ Reiniciar bot'}
                  </button>
                </div>
              ) : (
                <span style={{
                  background: '#f5f5f5', color: '#bbb',
                  fontSize: '11px', fontWeight: 600,
                  borderRadius: '8px', padding: '4px 10px',
                  border: '1px solid #eee', whiteSpace: 'nowrap',
                }}>
                  🤖 Sin iniciar
                </span>
              )}

              {/* Crear usuario en el casino: solo si el tenant lo tiene activado
                  y el contacto todavía no tiene usuario asignado. */}
              {casinoDepositEnabled && !casinoUser && (
                <button
                  onClick={() => setCreateOpen(true)}
                  style={{
                    background: '#1a1a1a', color: '#C8FF00', fontWeight: 800, border: 'none',
                    borderRadius: '8px', padding: '4px 12px', cursor: 'pointer', fontSize: '12px',
                  }}
                >
                  🎰 Crear usuario casino
                </button>
              )}

              <button onClick={() => setEditing(true)} style={{
                background: '#F0F0F0', color: '#666', fontWeight: 700, border: 'none',
                borderRadius: '8px', padding: '4px 12px', cursor: 'pointer', fontSize: '12px',
              }}>
                {casinoUser ? 'Editar usuario' : '+ Asignar usuario'}
              </button>
              {!telegram && canMerge && (
                <button onClick={() => setMergeOpen(true)} title="Es la misma persona que otro contacto: juntarlos en uno" style={MERGE_BUTTON}>
                  🔗 Unir con su Telegram
                </button>
              )}
              {telegramOnly && (
                <button onClick={() => setMergeOpen(true)} title="Es la misma persona que otro contacto: juntarlos en uno" style={MERGE_BUTTON}>
                  🔗 Unir con su WhatsApp
                </button>
              )}
              {!telegramOnly && <button onClick={toggleOptOut} disabled={optOutBusy} title="Solo excluye de las campañas. El bot y el chat siguen igual." style={{
                background: optOut ? '#34405e' : '#eef0f5', color: optOut ? '#fff' : '#34405e', fontWeight: 700, border: 'none',
                borderRadius: '8px', padding: '4px 12px', cursor: optOutBusy ? 'not-allowed' : 'pointer', fontSize: '12px',
                opacity: optOutBusy ? 0.6 : 1,
              }}>
                {optOut ? '🔔 Quitar no molestar' : '🔕 No molestar'}
              </button>}
              {merge && (
                <p style={{ margin: 0, width: '100%', order: 1, fontSize: '12px', color: '#666' }}>
                  🔗 WhatsApp y Telegram unidos{merge.method === 'codigo'
                    ? ` con código${merge.merged_by_name ? ` (invitó ${merge.merged_by_name})` : ''}`
                    : merge.merged_by_name ? ` por ${merge.merged_by_name}` : ''} el {shortDate(merge.merged_at)}
                  {merge.confirmed_at && ` · confirmó ${merge.confirmed_by_name ?? 'un operador'} el ${shortDate(merge.confirmed_at)}`}
                  {canUndo && (
                    <button onClick={undoMerge} disabled={undoing} style={{ background: 'none', border: 'none', padding: '4px 8px', color: '#c0392b', fontWeight: 700, fontSize: '12px', cursor: undoing ? 'not-allowed' : 'pointer' }}>
                      {undoing ? 'Deshaciendo…' : 'Deshacer'}
                    </button>
                  )}
                </p>
              )}
              {blocked ? (
                <button onClick={handleUnblock} style={{
                  background: '#22C55E', color: '#fff', fontWeight: 700, border: 'none',
                  borderRadius: '8px', padding: '4px 12px', cursor: 'pointer', fontSize: '12px',
                }}>
                  ✅ Desbloqueado
                </button>
              ) : (
                <button onClick={handleBlock} style={{
                  background: '#FF4444', color: '#fff', fontWeight: 700, border: 'none',
                  borderRadius: '8px', padding: '4px 12px', cursor: 'pointer', fontSize: '12px',
                }}>
                  🚫 Bloquear
                </button>
              )}
            </div>
          )}
        </div>
      </div>

      {/* ── Modal: crear usuario en el casino (componente compartido) ── */}
      {createOpen && (
        <CasinoCreateUserModal
          contactId={contactId}
          contactName={contactName ?? null}
          onClose={() => setCreateOpen(false)}
          onCreated={(u, message) => {
            setCasinoUser(u);
            setCreateOpen(false);
            if (message) window.dispatchEvent(new CustomEvent('iris:casino-credentials', { detail: { contactId, message } }));
          }}
        />
      )}

      {mergeOpen && (
        <MergeContactModal contactId={contactId} targetIsTelegram={!telegram} onClose={() => setMergeOpen(false)} />
      )}

      {/* ── Toast de nota nueva (fixed; se cierra solo a los 8 s o con la X) ── */}
      {toastNote !== null && (
        <div className="iris-toast" role="status">
          <span style={{ fontSize: '16px', flexShrink: 0 }}>📝</span>
          <span style={{ fontSize: '13px', lineHeight: 1.4, flex: 1, overflow: 'hidden', maxHeight: '4.2em' }}>
            {toastNote || 'Nota guardada'}
          </span>
          <button onClick={() => setToastNote(null)} aria-label="Cerrar" style={{
            background: 'transparent', color: '#aaa', border: 'none', cursor: 'pointer',
            fontSize: '14px', fontWeight: 700, lineHeight: 1, padding: '2px 4px', flexShrink: 0,
          }}>✕</button>
        </div>
      )}

    </div>
  );
}
