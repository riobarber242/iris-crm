'use client';

import React, { useEffect, useMemo, useState } from 'react';
import { safePad } from '@/lib/safe-area';

// Configuración de casino de un tenant, para el admin global (Admin → Tenants →
// 🎰 Casino). Genérico: el formulario se arma con los campos que declara cada
// proveedor del registro (lib/casino/providers), así que sumar un casino no toca
// esta pantalla. API: /api/tenants/[id]/casino (+ /tools para las pruebas).
//
// Secretos: los inputs de tipo secreto arrancan SIEMPRE vacíos; el backend solo dice
// si hay uno cargado. Vacío al guardar = no se cambia el guardado.
// "Probar y guardar": si cambia la conexión, el backend prueba con los datos nuevos y
// solo guarda si la prueba pasa (una prueba fallida no pisa la conexión que andaba).

interface ProviderField {
  key: string; label: string; kind: 'text' | 'url' | 'secret'; required: boolean;
  help: string | null; placeholder: string | null; defaultValue: string | null;
  scope?: 'connection' | 'agent_balance';
}
interface ProviderInfo {
  id: string; label: string; hasAgentBalance: boolean; optionalAgentBalance?: boolean; testTools: boolean;
  agentBalanceProbe?: boolean; agentBalanceRead?: boolean; fields: ProviderField[];
}
interface AgentBalancePreview { saldo: number; pozo: number | null; diferencia: number | null }
interface ProbeRow { action: string; httpStatus: number; ms: number; timedOut: boolean; body: string }
interface CasinoState {
  providers: ProviderInfo[];
  enabled: boolean;
  default_template: string;
  account: {
    has_row: boolean; provider: string | null; values: Record<string, string>; has_secrets: Record<string, boolean>;
    label: string | null; active: boolean; connection_verified_at: string | null;
    agent_balance_verified_at?: string | null;
    player_url: string; player_url_2: string; credentials_template: string;
  };
}

const overlay: React.CSSProperties = {
  position: 'fixed', inset: 0, background: 'rgba(10,11,6,0.5)', zIndex: 990,
  display: 'flex', alignItems: 'flex-start', justifyContent: 'center', padding: safePad(40, 16), overflowY: 'auto',
};
const panel: React.CSSProperties = {
  background: '#fff', borderRadius: '20px', padding: '22px', width: '100%', maxWidth: '620px',
  display: 'flex', flexDirection: 'column', gap: '14px', boxShadow: '0 12px 48px rgba(0,0,0,0.25)',
};
const inputStyle: React.CSSProperties = {
  background: '#F5F5F5', border: '1px solid #eee', borderRadius: '9px',
  padding: '9px 11px', fontSize: '13.5px', color: '#000', outline: 'none', width: '100%', boxSizing: 'border-box',
};
const labelStyle: React.CSSProperties = {
  display: 'block', fontSize: '10.5px', fontWeight: 800, color: '#999', textTransform: 'uppercase', letterSpacing: '0.06em', marginBottom: '4px',
};
const hint: React.CSSProperties = { margin: '4px 0 0', fontSize: '11.5px', color: '#999' };
const sectionTitle: React.CSSProperties = { fontSize: '12px', fontWeight: 900, color: '#333', margin: '6px 0 -2px' };
const btn = (bg: string, fg: string): React.CSSProperties => ({
  border: 'none', borderRadius: '10px', padding: '9px 14px', fontSize: '12.5px', fontWeight: 800, cursor: 'pointer', background: bg, color: fg,
});

type Msg = { kind: 'ok' | 'err'; text: string } | null;

function Box({ msg }: { msg: Msg }) {
  if (!msg) return null;
  return (
    <div style={{
      fontSize: '12.5px', fontWeight: 700, borderRadius: '10px', padding: '9px 12px', wordBreak: 'break-word',
      background: msg.kind === 'ok' ? '#e8fff0' : '#FFE5E5', color: msg.kind === 'ok' ? '#1a7a3a' : '#CC3333',
    }}>{msg.text}</div>
  );
}

export default function AdminTenantCasinoModal({ tenant, onClose }: {
  tenant: { id: string; name: string };
  onClose: () => void;
}) {
  const base = `/api/tenants/${tenant.id}/casino`;
  const [st, setSt] = useState<CasinoState | null>(null);
  const [loadErr, setLoadErr] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<Msg>(null);

  // Formulario
  const [providerId, setProviderId] = useState('');
  const [values, setValues] = useState<Record<string, string>>({});
  const [playerUrl, setPlayerUrl] = useState('');
  const [playerUrl2, setPlayerUrl2] = useState('');
  const [template, setTemplate] = useState('');
  const [needsConfirm, setNeedsConfirm] = useState<string | null>(null);

  // Herramientas de prueba
  const [tUser, setTUser] = useState('');
  const [tPass, setTPass] = useState('');
  const [tAmount, setTAmount] = useState('1');
  const [confirmDeposit, setConfirmDeposit] = useState(false);
  const [toolMsg, setToolMsg] = useState<Msg>(null);
  const [probeRows, setProbeRows] = useState<ProbeRow[] | null>(null);

  // Secretos opcionales marcados para borrar al guardar.
  const [clearKeys, setClearKeys] = useState<string[]>([]);
  // Saldo del agente (proveedores con saldo opcional)
  const [abPreview, setAbPreview] = useState<AgentBalancePreview | null>(null);
  const [abMsg, setAbMsg] = useState<Msg>(null);
  const [abConfirmOff, setAbConfirmOff] = useState(false);

  async function agentBalancePreview() {
    setBusy('ab_preview'); setAbMsg(null); setAbPreview(null);
    try {
      const { j } = await post({ action: 'agent_balance_preview' });
      if (j.ok) setAbPreview({ saldo: j.saldo, pozo: j.pozo, diferencia: j.diferencia });
      else setAbMsg({ kind: 'err', text: j.error ?? 'Error' });
    } catch { setAbMsg({ kind: 'err', text: 'Error de red' }); }
    finally { setBusy(null); }
  }

  async function setAgentBalance(on: boolean) {
    setBusy('ab_set'); setAbMsg(null);
    try {
      const { res, j } = await post({ action: 'set_agent_balance', on });
      if (!res.ok || !j.ok) { setAbMsg({ kind: 'err', text: j.error ?? 'No se pudo cambiar' }); return; }
      hydrate(j);
      setAbPreview(null); setAbConfirmOff(false);
      const fmt = (n: number | null | undefined) => (n === null || n === undefined ? '—' : Number(n).toLocaleString('es-AR'));
      setAbMsg({
        kind: 'ok',
        text: on
          ? `✅ Modo casino: el chip muestra el saldo real (${fmt(j.saldo)}). El pozo quedó congelado en ${fmt(j.pozo)} (diferencia ${fmt(j.diferencia)}). Quedó registrado en la actividad.`
          : `Volvió al pozo manual (modo híbrido). El pozo retoma desde ${fmt(j.pozo)}: ajustalo en Fichas antes de operar.`,
      });
    } catch { setAbMsg({ kind: 'err', text: 'Error de red' }); }
    finally { setBusy(null); }
  }

  async function probeAgentBalance() {
    setBusy('probe_agent_balance'); setToolMsg(null); setProbeRows(null);
    try {
      const res = await fetch(`${base}/tools`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'probe_agent_balance' }),
      });
      const j = await res.json().catch(() => ({}));
      if (j.ok) setProbeRows(j.results ?? []);
      else setToolMsg({ kind: 'err', text: j.error ?? 'Error' });
    } catch { setToolMsg({ kind: 'err', text: 'Error de red' }); }
    finally { setBusy(null); }
  }

  async function readAgentBalance() {
    setBusy('read_agent_balance'); setToolMsg(null);
    try {
      const res = await fetch(`${base}/tools`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'read_agent_balance' }),
      });
      const j = await res.json().catch(() => ({}));
      if (j.ok) {
        setToolMsg({
          kind: 'ok',
          text: `Saldo del agente: $${j.raw} · ${j.reused_session ? 'reusó la sesión guardada' : 'tuvo que volver a loguearse'} · ${j.ms} ms`,
        });
      } else setToolMsg({ kind: 'err', text: j.error ?? 'Error' });
    } catch { setToolMsg({ kind: 'err', text: 'Error de red' }); }
    finally { setBusy(null); }
  }

  function hydrate(s: CasinoState) {
    setSt(s);
    const pid = s.account.provider ?? '';
    setProviderId(pid);
    setValues({ ...s.account.values });       // secretos nunca vienen: arrancan vacíos
    setPlayerUrl(s.account.player_url ?? '');
    setPlayerUrl2(s.account.player_url_2 ?? '');
    setTemplate(s.account.credentials_template ?? '');
    setNeedsConfirm(null);
    setClearKeys([]);
  }

  async function load() {
    try {
      const res = await fetch(base, { cache: 'no-store' });
      if (!res.ok) { setLoadErr(await res.text().catch(() => 'No se pudo cargar')); return; }
      hydrate(await res.json());
    } catch { setLoadErr('Error de red'); }
  }
  useEffect(() => { load(); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const provider = useMemo(() => st?.providers.find((p) => p.id === providerId) ?? null, [st, providerId]);
  const savedProvider = useMemo(() => st?.providers.find((p) => p.id === st?.account.provider) ?? null, [st]);
  const sameAsSaved = !!st?.account.has_row && st.account.provider === providerId;
  const verified = !!st?.account.connection_verified_at;

  function onProviderChange(id: string) {
    setProviderId(id);
    setMsg(null);
    setNeedsConfirm(null);
    setClearKeys([]);
    // Al volver al proveedor guardado se recuperan sus valores; si no, formulario limpio.
    setValues(st && st.account.provider === id ? { ...st.account.values } : {});
  }

  async function post(body: Record<string, unknown>) {
    const res = await fetch(base, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const j = await res.json().catch(() => ({}));
    return { res, j };
  }

  async function save(confirmProviderChange = false) {
    if (!provider) return;
    setBusy('save'); setMsg(null);
    try {
      const { res, j } = await post({
        action: 'save', provider: provider.id, values,
        player_url: playerUrl, player_url_2: playerUrl2, credentials_template: template,
        confirm_provider_change: confirmProviderChange,
        clear: clearKeys,
      });
      if (res.status === 409 && j.needs_confirmation) { setNeedsConfirm(j.error); return; }
      if (!res.ok) { setMsg({ kind: 'err', text: j.error ?? 'No se pudo guardar' }); return; }
      hydrate(j);
      // El aviso de "casino desactivado" solo cuando cambió la conexión (el backend
      // apaga el flag únicamente en ese caso). Los datos del saldo no lo tocan.
      const parts: string[] = [];
      if (j.conn_changed) parts.push('Conexión probada y guardada. El casino quedó desactivado: activalo cuando quieras.');
      else if (j.balance_tested) parts.push('Datos del panel probados y guardados. El casino sigue como estaba.');
      else parts.push('Guardado.');
      if (j.agent_balance_off) parts.push('Se borraron los datos del panel: volvió al pozo manual (modo híbrido). Ajustá el pozo en Fichas antes de operar.');
      setMsg({ kind: 'ok', text: `✅ ${parts.join(' ')}` });
    } catch { setMsg({ kind: 'err', text: 'Error de red' }); }
    finally { setBusy(null); }
  }

  async function testSaved() {
    setBusy('test'); setMsg(null);
    try {
      const { j } = await post({ action: 'test' });
      if (j.ok) { hydrate(j); setMsg({ kind: 'ok', text: `✅ ${j.message}` }); }
      else setMsg({ kind: 'err', text: `🔴 ${j.error ?? 'Falló la prueba'}` });
    } catch { setMsg({ kind: 'err', text: 'Error de red' }); }
    finally { setBusy(null); }
  }

  async function toggleEnabled() {
    if (!st) return;
    setBusy('enabled'); setMsg(null);
    try {
      const { res, j } = await post({ action: 'set_enabled', enabled: !st.enabled });
      if (!res.ok) { setMsg({ kind: 'err', text: j.error ?? 'No se pudo cambiar' }); return; }
      hydrate(j);
      setMsg({ kind: 'ok', text: j.enabled ? '✅ Casino activado.' : 'Casino desactivado.' });
    } catch { setMsg({ kind: 'err', text: 'Error de red' }); }
    finally { setBusy(null); }
  }

  async function tool(action: 'player_balance' | 'create_player' | 'deposit' | 'probe_create') {
    setBusy(action); setToolMsg(null);
    try {
      const res = await fetch(`${base}/tools`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, username: tUser, password: tPass || undefined, amount: Number(tAmount) }),
      });
      const j = await res.json().catch(() => ({}));
      if (action === 'probe_create') {
        setToolMsg({
          kind: j.answered ? 'ok' : 'err',
          text: `${j.answered ? 'El endpoint de alta respondió' : 'El endpoint de alta NO respondió'} en ${j.ms ?? '?'} ms — ${j.result ?? j.error ?? ''}`,
        });
      } else if (action === 'player_balance') {
        setToolMsg(j.ok ? { kind: 'ok', text: `Saldo de ${tUser}: ${Number(j.balance).toLocaleString('es-AR')}` } : { kind: 'err', text: j.error ?? 'Error' });
      } else if (action === 'create_player') {
        setToolMsg(j.ok
          ? { kind: 'ok', text: `✅ Jugador creado${j.confirmed_by_balance ? ' (el alta tardó; confirmado por saldo)' : ''}: ${j.username} · contraseña ${j.password}` }
          : { kind: 'err', text: `${j.error ?? 'Error'}${j.ambiguous && j.password ? ` Si aparece, la contraseña es ${j.password}.` : ''}` });
      } else {
        const antes = j.balance_before != null ? Number(j.balance_before).toLocaleString('es-AR') : '—';
        const despues = j.balance_after != null ? Number(j.balance_after).toLocaleString('es-AR') : '—';
        setToolMsg(j.ok
          ? { kind: 'ok', text: `✅ Depósito OK. Saldo antes ${antes} → después ${despues}. Queda como "operación API" en el panel del casino.` }
          : { kind: 'err', text: `${j.error ?? 'Error'}${j.balance_before != null ? ` (saldo antes ${antes}${j.balance_after != null ? `, después ${despues}` : ''})` : ''}` });
      }
    } catch { setToolMsg({ kind: 'err', text: 'Error de red' }); }
    finally { setBusy(null); setConfirmDeposit(false); }
  }

  return (
    <div style={overlay} onClick={onClose}>
      <div style={panel} onClick={(e) => e.stopPropagation()}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '10px' }}>
          <div style={{ minWidth: 0 }}>
            <h2 style={{ fontSize: '19px', fontWeight: 900, color: '#000', margin: 0 }}>🎰 Casino · {tenant.name}</h2>
            <p style={{ fontSize: '12.5px', color: '#999', margin: '3px 0 0' }}>Proveedor, conexión y activación del casino de este cliente</p>
          </div>
          <button onClick={onClose} aria-label="Cerrar" style={{ border: 'none', background: '#F0F0F0', color: '#666', borderRadius: '9px', width: 32, height: 32, fontSize: 16, cursor: 'pointer', flexShrink: 0 }}>✕</button>
        </div>

        {loadErr && <Box msg={{ kind: 'err', text: loadErr }} />}
        {!st && !loadErr && <p style={{ color: '#999', fontSize: '13px' }}>Cargando…</p>}

        {st && (
          <>
            {/* Estado */}
            <div style={{
              fontSize: '13px', fontWeight: 800, borderRadius: '10px', padding: '10px 12px',
              background: !st.account.has_row ? '#f5f5f5' : st.enabled ? '#e8fff0' : verified ? '#FFF7E0' : '#FFF0F0',
              color: !st.account.has_row ? '#777' : st.enabled ? '#1a7a3a' : verified ? '#9a6b00' : '#CC3333',
            }}>
              {!st.account.has_row
                ? 'Sin casino configurado'
                : `${st.enabled ? '✅ Activado' : '○ Desactivado'} · ${savedProvider?.label ?? st.account.provider} · ${verified
                    ? `conexión verificada ${new Date(st.account.connection_verified_at!).toLocaleString('es-AR')}`
                    : 'conexión sin verificar'}`}
            </div>

            {/* Proveedor */}
            <div>
              <label style={labelStyle}>Proveedor</label>
              <select value={providerId} onChange={(e) => onProviderChange(e.target.value)} style={inputStyle}>
                <option value="">— Elegí un proveedor —</option>
                {st.providers.map((p) => <option key={p.id} value={p.id}>{p.label}</option>)}
              </select>
              {st.account.has_row && !sameAsSaved && providerId && (
                <p style={{ ...hint, color: '#C0392B', fontWeight: 700 }}>
                  Cambiar de proveedor borra la conexión anterior y apaga el casino.
                </p>
              )}
            </div>

            {provider && (
              <>
                <div style={sectionTitle}>Conexión</div>
                {provider.fields.map((f) => {
                  const loaded = sameAsSaved && !!st.account.has_secrets[f.key];
                  const canClear = f.kind === 'secret' && !f.required && loaded;
                  const clearing = clearKeys.includes(f.key);
                  return (
                    <div key={f.key}>
                      <label style={labelStyle}>{f.label}{f.required ? '' : ' (opcional)'}</label>
                      <div style={{ display: 'flex', gap: '6px' }}>
                        <input
                          type={f.kind === 'secret' ? 'password' : 'text'}
                          value={clearing ? '' : (values[f.key] ?? '')}
                          disabled={clearing}
                          onChange={(e) => setValues((v) => ({ ...v, [f.key]: e.target.value }))}
                          placeholder={f.kind === 'secret'
                            ? (clearing ? 'Se va a BORRAR al guardar' : loaded ? '•••••••• cargada ✓ — vacío = no se cambia' : 'Pegala acá')
                            : (f.placeholder ?? '')}
                          autoComplete={f.kind === 'secret' ? 'new-password' : 'off'}
                          style={{ ...inputStyle, ...(clearing ? { background: '#FFF0F0' } : {}) }}
                        />
                        {canClear && (
                          <button type="button" disabled={!!busy}
                            onClick={() => {
                              setClearKeys((k) => clearing ? k.filter((x) => x !== f.key) : [...k, f.key]);
                              setValues((v) => ({ ...v, [f.key]: '' }));
                            }}
                            style={{ ...btn(clearing ? '#C0392B' : '#F0F0F0', clearing ? '#fff' : '#555'), flexShrink: 0 }}>
                            {clearing ? 'No borrar' : 'Borrar'}
                          </button>
                        )}
                      </div>
                      {clearing && f.scope === 'agent_balance' && st.account.agent_balance_verified_at && (
                        <p style={{ ...hint, color: '#C0392B', fontWeight: 700 }}>
                          Sin estos datos el saldo real se apaga y el tenant vuelve al pozo manual (híbrido).
                        </p>
                      )}
                      {f.help && <p style={hint}>{f.help}</p>}
                    </div>
                  );
                })}

                <div style={sectionTitle}>Mensaje al jugador</div>
                <div>
                  <label style={labelStyle}>URL para jugadores 1 ({'{link1}'})</label>
                  <input value={playerUrl} onChange={(e) => setPlayerUrl(e.target.value)} style={inputStyle} placeholder="https://tucasino.com" />
                </div>
                <div>
                  <label style={labelStyle}>URL para jugadores 2 ({'{link2}'}, opcional)</label>
                  <input value={playerUrl2} onChange={(e) => setPlayerUrl2(e.target.value)} style={inputStyle} />
                </div>
                <div>
                  <label style={labelStyle}>Mensaje de credenciales</label>
                  <textarea value={template} onChange={(e) => setTemplate(e.target.value)} rows={5}
                    placeholder={st.default_template} style={{ ...inputStyle, resize: 'vertical', fontFamily: 'inherit', lineHeight: 1.5 }} />
                  <p style={hint}>Placeholders: {'{username}'}, {'{password}'}, {'{link1}'}, {'{link2}'}. Vacío = texto por defecto.</p>
                </div>

                {needsConfirm ? (
                  <div style={{ background: '#FFF0F0', borderRadius: '10px', padding: '10px 12px', display: 'flex', flexDirection: 'column', gap: '8px' }}>
                    <span style={{ fontSize: '12.5px', fontWeight: 700, color: '#C0392B' }}>{needsConfirm}</span>
                    <div style={{ display: 'flex', gap: '8px' }}>
                      <button disabled={!!busy} onClick={() => save(true)} style={btn('#C0392B', '#fff')}>Sí, cambiar de proveedor</button>
                      <button disabled={!!busy} onClick={() => setNeedsConfirm(null)} style={btn('#F0F0F0', '#333')}>Cancelar</button>
                    </div>
                  </div>
                ) : (
                  <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                    <button disabled={!!busy} onClick={() => save(false)} style={{ ...btn('#111', '#fff'), opacity: busy ? 0.6 : 1 }}>
                      {busy === 'save' ? 'Probando y guardando…' : 'Probar y guardar'}
                    </button>
                    {sameAsSaved && (
                      <button disabled={!!busy} onClick={testSaved} style={{ ...btn('#F0F0F0', '#333'), opacity: busy ? 0.6 : 1 }}>
                        {busy === 'test' ? 'Probando…' : 'Probar conexión guardada'}
                      </button>
                    )}
                  </div>
                )}
              </>
            )}

            <Box msg={msg} />

            {/* Activación */}
            {st.account.has_row && (
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px', borderTop: '1px solid #eee', paddingTop: '12px' }}>
                <div>
                  <p style={{ margin: 0, fontSize: '14px', fontWeight: 800, color: verified ? '#111' : '#999' }}>Casino activado</p>
                  <p style={{ margin: '2px 0 0', fontSize: '12px', color: '#888' }}>
                    {verified ? 'Con el casino activado, verificar una carga acredita las fichas al jugador.' : 'Se habilita con una conexión verificada.'}
                  </p>
                </div>
                <button
                  role="switch" aria-checked={st.enabled} onClick={toggleEnabled}
                  disabled={(!verified && !st.enabled) || !!busy}
                  style={{
                    position: 'relative', width: '52px', height: '30px', flexShrink: 0, borderRadius: '999px', border: 'none',
                    cursor: (!verified && !st.enabled) ? 'not-allowed' : 'pointer', opacity: (!verified && !st.enabled) ? 0.5 : 1,
                    background: st.enabled ? '#1a7a3a' : '#ccc',
                  }}
                >
                  <span style={{ position: 'absolute', top: '3px', left: st.enabled ? '25px' : '3px', width: '24px', height: '24px', borderRadius: '50%', background: '#fff', boxShadow: '0 1px 3px rgba(0,0,0,0.3)' }} />
                </button>
              </div>
            )}

            {/* Saldo del agente (proveedores con saldo opcional): decide modo casino vs híbrido */}
            {savedProvider?.optionalAgentBalance && st.account.has_row && (() => {
              const abOn = !!st.account.agent_balance_verified_at;
              const abData = savedProvider.fields
                .filter((f) => f.scope === 'agent_balance' && !f.defaultValue)
                .every((f) => f.kind === 'secret' ? !!st.account.has_secrets[f.key] : !!st.account.values[f.key]);
              const fmt = (n: number | null) => (n === null ? '—' : n.toLocaleString('es-AR'));
              return (
                <div style={{ borderTop: '1px solid #eee', paddingTop: '12px', display: 'flex', flexDirection: 'column', gap: '8px' }}>
                  <div style={sectionTitle}>Saldo del agente</div>
                  <div style={{
                    fontSize: '12.5px', fontWeight: 800, borderRadius: '10px', padding: '9px 12px',
                    background: abOn ? '#e8fff0' : '#F5F5F5', color: abOn ? '#1a7a3a' : '#555',
                  }}>
                    {abOn
                      ? `Modo casino desde ${new Date(st.account.agent_balance_verified_at!).toLocaleString('es-AR')}: el chip muestra el saldo real del panel y el pozo de IRIS está congelado.`
                      : 'Modo híbrido: el stock lo lleva el pozo de IRIS (Fichas). El chip no muestra el saldo real.'}
                  </div>

                  {!abOn && !abData && (
                    <p style={{ ...hint, margin: 0 }}>Para usar el saldo real, cargá y guardá arriba el usuario y la contraseña del panel.</p>
                  )}

                  {!abOn && abData && !abPreview && (
                    <div>
                      <button disabled={!!busy} onClick={agentBalancePreview} style={btn('#111', '#fff')}>
                        {busy === 'ab_preview' ? 'Leyendo el panel…' : 'Pasar a saldo real (ver pozo vs. saldo)'}
                      </button>
                      <p style={hint}>Primero muestra el saldo real y el pozo. Nada cambia hasta que confirmes.</p>
                    </div>
                  )}

                  {!abOn && abPreview && (
                    <div style={{ background: '#FFF7E0', borderRadius: '10px', padding: '10px 12px', display: 'flex', flexDirection: 'column', gap: '8px' }}>
                      <span style={{ fontSize: '12.5px', fontWeight: 700, color: '#6b4a00' }}>
                        Saldo real del panel: <b>{fmt(abPreview.saldo)}</b> · Pozo de IRIS: <b>{fmt(abPreview.pozo)}</b> · Diferencia: <b>{fmt(abPreview.diferencia)}</b>.
                        {' '}Al confirmar, las cargas dejan de descontar del pozo (queda congelado en ese valor) y el chip pasa a mostrar el saldo real.
                        Las billeteras de los operadores siguen igual. Conviene hacerlo entre turnos.
                      </span>
                      <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                        <button disabled={!!busy} onClick={() => setAgentBalance(true)} style={btn('#1a7a3a', '#fff')}>
                          {busy === 'ab_set' ? 'Probando y activando…' : 'Confirmar: pasar a saldo real'}
                        </button>
                        <button disabled={!!busy} onClick={() => setAbPreview(null)} style={btn('#F0F0F0', '#333')}>Cancelar</button>
                      </div>
                    </div>
                  )}

                  {abOn && (abConfirmOff ? (
                    <div style={{ background: '#FFF0F0', borderRadius: '10px', padding: '10px 12px', display: 'flex', flexDirection: 'column', gap: '8px' }}>
                      <span style={{ fontSize: '12.5px', fontWeight: 700, color: '#C0392B' }}>
                        Vuelve al pozo manual (híbrido): las cargas vuelven a descontar del pozo, que retoma desde el valor que quedó congelado.
                        Ajustalo en Fichas antes de operar. Los datos del panel quedan guardados.
                      </span>
                      <div style={{ display: 'flex', gap: '8px' }}>
                        <button disabled={!!busy} onClick={() => setAgentBalance(false)} style={btn('#C0392B', '#fff')}>
                          {busy === 'ab_set' ? '…' : 'Sí, volver al pozo manual'}
                        </button>
                        <button disabled={!!busy} onClick={() => setAbConfirmOff(false)} style={btn('#F0F0F0', '#333')}>Cancelar</button>
                      </div>
                    </div>
                  ) : (
                    <div>
                      <button disabled={!!busy} onClick={() => setAbConfirmOff(true)} style={btn('#F0F0F0', '#555')}>Volver al pozo manual</button>
                    </div>
                  ))}

                  <Box msg={abMsg} />
                </div>
              );
            })()}

            {/* Herramientas de prueba (proveedores del modelo nuevo, con conexión guardada) */}
            {savedProvider?.testTools && verified && (
              <div style={{ borderTop: '1px solid #eee', paddingTop: '12px', display: 'flex', flexDirection: 'column', gap: '10px' }}>
                <div style={sectionTitle}>Herramientas de prueba</div>
                <p style={{ ...hint, margin: 0 }}>
                  Operan directo contra {savedProvider.label}, aunque el casino esté desactivado. No tocan contactos ni comprobantes.
                </p>
                <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                  <input value={tUser} onChange={(e) => setTUser(e.target.value)} placeholder="usuario del jugador" style={{ ...inputStyle, flex: '1 1 160px', width: 'auto' }} />
                  <input value={tPass} onChange={(e) => setTPass(e.target.value)} placeholder="contraseña (alta; vacía = automática)" style={{ ...inputStyle, flex: '1 1 160px', width: 'auto' }} />
                </div>
                <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center' }}>
                  <button disabled={!!busy || !tUser.trim()} onClick={() => tool('player_balance')} style={btn('#F0F0F0', '#333')}>
                    {busy === 'player_balance' ? '…' : 'Consultar saldo'}
                  </button>
                  <button disabled={!!busy || !tUser.trim()} onClick={() => tool('create_player')} style={btn('#F0F0F0', '#333')}>
                    {busy === 'create_player' ? '…' : 'Crear jugador de prueba'}
                  </button>
                  <input value={tAmount} onChange={(e) => setTAmount(e.target.value)} inputMode="decimal" style={{ ...inputStyle, width: '80px' }} aria-label="Monto" />
                  {confirmDeposit ? (
                    <>
                      <button disabled={!!busy} onClick={() => tool('deposit')} style={btn('#C0392B', '#fff')}>
                        {busy === 'deposit' ? 'Depositando…' : `Confirmar depósito de ${tAmount} a ${tUser}`}
                      </button>
                      <button disabled={!!busy} onClick={() => setConfirmDeposit(false)} style={btn('#F0F0F0', '#333')}>Cancelar</button>
                    </>
                  ) : (
                    <button disabled={!!busy || !tUser.trim()} onClick={() => setConfirmDeposit(true)} style={btn('#111', '#fff')}>
                      Depósito de prueba (máx. 100)
                    </button>
                  )}
                </div>
                <div>
                  <button disabled={!!busy} onClick={() => tool('probe_create')} style={btn('#F0F0F0', '#555')}>
                    {busy === 'probe_create' ? 'Probando endpoint…' : 'Probar endpoint de alta (no crea)'}
                  </button>
                  <p style={hint}>Manda un alta con usuario y contraseña vacíos: mide si el endpoint contesta y cuánto tarda, sin crear a nadie.</p>
                </div>
                {savedProvider.agentBalanceRead && (
                  <div>
                    <button disabled={!!busy} onClick={readAgentBalance} style={btn('#F0F0F0', '#555')}>
                      {busy === 'read_agent_balance' ? 'Leyendo…' : 'Leer saldo del panel (solo lectura)'}
                    </button>
                    <p style={hint}>Usa los datos del panel guardados y la sesión que IRIS tenga abierta. Dice si tuvo que volver a loguearse.</p>
                  </div>
                )}
                {savedProvider.agentBalanceProbe && (
                  <div>
                    <button disabled={!!busy} onClick={probeAgentBalance} style={btn('#F0F0F0', '#555')}>
                      {busy === 'probe_agent_balance' ? 'Buscando (≈10 s)…' : 'Buscar saldo del agente (solo lectura)'}
                    </button>
                    <p style={hint}>Prueba una lista fija de acciones de lectura candidatas. No deposita, no retira ni crea nada.</p>
                    {probeRows && (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', marginTop: '6px' }}>
                        {probeRows.map((r) => (
                          <div key={r.action} style={{ fontSize: '12px', background: '#F7F7F7', borderRadius: '8px', padding: '6px 8px', wordBreak: 'break-word' }}>
                            <b style={{ fontFamily: 'monospace' }}>{r.action}</b>
                            {' · '}{r.timedOut ? 'sin respuesta' : `HTTP ${r.httpStatus}`}{' · '}{r.ms} ms
                            <div style={{ fontFamily: 'monospace', color: '#555', marginTop: '2px' }}>{r.body || '(vacío)'}</div>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}
                <Box msg={toolMsg} />
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}
