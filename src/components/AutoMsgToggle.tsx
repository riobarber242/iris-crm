"use client";

import React, { useEffect, useState } from 'react';
import { renderAutoMsg, AUTO_MSG_MAX_LEN, AUTO_MSG_DEFAULT_TEMPLATE } from '@/lib/auto-msg';

export default function AutoMsgToggle() {
  const [enabled,  setEnabled]  = useState<boolean>(false);
  const [loading,  setLoading]  = useState(false);
  const [ready,    setReady]    = useState(false); // GET inicial resuelto

  const [template,         setTemplate]         = useState(AUTO_MSG_DEFAULT_TEMPLATE);
  const [telegramTemplate, setTelegramTemplate] = useState('');
  const [hasTelegram,      setHasTelegram]      = useState(false);

  useEffect(() => {
    fetch('/api/settings/auto-verificacion')
      .then((r) => r.json())
      .then((d) => {
        setEnabled(d.enabled);
        if (typeof d.template === 'string' && d.template) {
          setTemplate(d.template);
        }
        setTelegramTemplate(d.telegramTemplate ?? '');
        setHasTelegram(!!d.hasTelegram);
      })
      .catch(() => {})           // si falla, queda en default
      .finally(() => setReady(true));
  }, []);

  async function toggle() {
    if (loading) return;
    setLoading(true);
    const next = !enabled;
    try {
      const res = await fetch('/api/settings/auto-verificacion', {
        method:  'POST',
        headers: { 'Content-Type': 'application/json' },
        body:    JSON.stringify({ enabled: next }),
      });
      if (res.ok) setEnabled(next);
    } catch {}
    setLoading(false);
  }

  return (
    <div style={{
      background: '#fff', borderRadius: '16px', padding: '20px 24px',
      boxShadow: '0 2px 10px rgba(0,0,0,0.07)',
      display: 'flex', flexDirection: 'column', gap: '18px',
    }}>
      {/* Fila superior: título + toggle on/off */}
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '16px' }}>
        <div>
          <p style={{ fontSize: '15px', fontWeight: 800, color: '#000', margin: 0 }}>
            Notificación automática al verificar
          </p>
          <p style={{ fontSize: '13px', color: '#999', margin: '4px 0 0 0' }}>
            {!ready
              ? 'Cargando configuración…'
              : enabled
              ? 'Al verificar una recarga se envía el mensaje de abajo.'
              : 'La notificación automática está desactivada. El cliente no recibe mensaje al verificar.'}
          </p>
        </div>
        <button
          onClick={toggle}
          disabled={loading || !ready}
          style={{
            background: !ready ? '#EAEAEA' : enabled ? '#C8FF00' : '#1a1a1a',
            color:      !ready ? '#999'    : enabled ? '#000'    : '#fff',
            fontWeight: 800, fontSize: '14px', border: 'none',
            borderRadius: '999px', padding: '10px 20px',
            cursor: loading || !ready ? 'not-allowed' : 'pointer',
            opacity: loading ? 0.6 : 1, transition: 'all 0.2s',
            minWidth: '130px', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '8px', flexShrink: 0,
          }}
        >
          <span style={{ width: '10px', height: '10px', borderRadius: '50%', background: !ready ? '#bbb' : enabled ? '#3a7a00' : '#888', display: 'inline-block', flexShrink: 0 }} />
          {!ready ? '…' : loading ? '...' : enabled ? 'Activado' : 'Desactivado'}
        </button>
      </div>

      <TemplateEditor label="Mensaje" field="template" value={template} onSaved={setTemplate} ready={ready} dim={!enabled} />
      {hasTelegram && (
        <TemplateEditor label="Mensaje cuando la carga entró por Telegram" field="telegramTemplate" value={telegramTemplate} onSaved={setTelegramTemplate} ready={ready} dim={!enabled} optional />
      )}
    </div>
  );
}

// Editor de un mensaje, cerrado por defecto. `optional` = puede quedar vacío.
function TemplateEditor({ label, field, value, onSaved, ready, dim, optional = false }: {
  label: string; field: 'template' | 'telegramTemplate'; value: string; onSaved: (v: string) => void;
  ready: boolean; dim: boolean; optional?: boolean;
}) {
  const [draft,   setDraft]   = useState(value);
  const [editing, setEditing] = useState(false);
  const [saving,  setSaving]  = useState(false);
  const [saved,   setSaved]   = useState(false);
  const [error,   setError]   = useState<string | null>(null);

  async function save() {
    if (saving) return;
    setSaving(true); setSaved(false); setError(null);
    try {
      const res = await fetch('/api/settings/auto-verificacion', {
        method:  'POST',
        headers: { 'Content-Type': 'application/json' },
        body:    JSON.stringify({ [field]: draft }),
      });
      if (!res.ok) { setError((await res.text().catch(() => '')) || 'No se pudo guardar'); return; }
      onSaved(draft.trim());
      setSaved(true);
      setEditing(false); // colapsa al guardar
    } catch {
      setError('Error de red');
    } finally {
      setSaving(false);
    }
  }

  const dirty = draft.trim() !== value.trim();
  const valid = (optional || !!draft.trim()) && draft.length <= AUTO_MSG_MAX_LEN;

  return (
    <div style={{ borderTop: '1px solid #eee', paddingTop: '16px', display: 'flex', flexDirection: 'column', gap: '8px', opacity: dim ? 0.6 : 1 }}>
      <label style={{ fontSize: '13px', fontWeight: 800, color: '#333' }}>{label}</label>

      {!editing ? (
        <>
          <div style={{ background: '#F7F7F7', borderRadius: '10px', padding: '11px 13px', fontSize: '14px', fontWeight: 600, color: '#333', lineHeight: 1.5, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
            {value ? renderAutoMsg(value, '15.000', 3000) : 'Se usa el mismo mensaje de arriba.'}
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
            <button
              onClick={() => { setSaved(false); setError(null); setDraft(value); setEditing(true); }}
              disabled={!ready}
              style={{ background: '#1a1a1a', color: '#fff', fontWeight: 800, fontSize: '13px', border: 'none', borderRadius: '10px', padding: '9px 18px', cursor: ready ? 'pointer' : 'not-allowed', opacity: ready ? 1 : 0.6, alignSelf: 'flex-start' }}
            >
              Editar mensaje
            </button>
            {saved && <span style={{ fontSize: '13px', fontWeight: 700, color: '#1a7a3a' }}>✓ Guardado.</span>}
          </div>
        </>
      ) : (
        <>
          <p style={{ fontSize: '12px', color: '#999', margin: 0 }}>
            Usá <code style={{ background: '#f0f0f0', padding: '1px 5px', borderRadius: '5px' }}>$monto</code> para el importe (ej. <strong>$15.000</strong>) y{' '}
            <code style={{ background: '#f0f0f0', padding: '1px 5px', borderRadius: '5px' }}>$bono</code> para el regalo (ej. <strong> + $3.000 de regalo 🎁</strong>; queda vacío si la carga no tiene bono). Si no ponés $bono, el regalo se agrega al final.
          </p>
          <textarea
            value={draft}
            onChange={(e) => { setDraft(e.target.value); setSaved(false); setError(null); }}
            rows={3}
            maxLength={AUTO_MSG_MAX_LEN}
            autoFocus
            placeholder={optional ? 'Vacío: se usa el mismo mensaje de arriba.' : AUTO_MSG_DEFAULT_TEMPLATE}
            style={{ padding: '11px 13px', border: '2px solid #eee', borderRadius: '10px', fontSize: '14px', fontWeight: 600, outline: 'none', background: '#F7F7F7', resize: 'vertical', fontFamily: 'inherit', lineHeight: 1.5 }}
          />
          {draft.trim() && <div style={{ background: '#F0FFF4', border: '1px solid #cdeed6', borderRadius: '10px', padding: '10px 12px', fontSize: '13px', color: '#1a7a3a', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
            <span style={{ fontWeight: 800 }}>Vista previa (con bono de ejemplo):</span>{'\n'}{renderAutoMsg(draft, '15.000', 3000)}
          </div>}
          {error && <div style={{ background: '#FFE5E5', color: '#CC3333', borderRadius: '10px', padding: '8px 12px', fontSize: '13px', fontWeight: 600 }}>{error}</div>}
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
            <button
              onClick={save}
              disabled={saving || !dirty || !valid}
              style={{ background: '#C8FF00', color: '#000', fontWeight: 800, fontSize: '13px', border: 'none', borderRadius: '10px', padding: '9px 18px', cursor: (saving || !dirty || !valid) ? 'not-allowed' : 'pointer', opacity: (dirty && valid) ? 1 : 0.5 }}
            >
              {saving ? '…' : 'Guardar mensaje'}
            </button>
            <button
              onClick={() => { setDraft(value); setError(null); setSaved(false); setEditing(false); }}
              disabled={saving}
              style={{ background: '#F0F0F0', color: '#555', fontWeight: 800, fontSize: '13px', border: 'none', borderRadius: '10px', padding: '9px 18px', cursor: saving ? 'not-allowed' : 'pointer' }}
            >
              Cancelar
            </button>
          </div>
        </>
      )}
    </div>
  );
}
