"use client";

import React, { useEffect, useState } from 'react';
import { canalLabel } from '@/lib/canal-label';

// Resumen de cargas verificadas por canal y cuenta (solo admin y agent). Arranca cerrado
// y recién consulta al abrirlo.

type Suma = { personas: number; cargas: number; monto: number; bono: number };
type Fila = Suma & { canal: string | null; cuenta_id: string | null; cuenta: string | null };

// Días de Argentina (UTC-3, sin horario de verano), sin importar la hora del celular.
const arDay = (offsetDays = 0) => new Date(Date.now() - 3 * 3_600_000 + offsetDays * 86_400_000).toISOString().slice(0, 10);
const startISO = (day: string, plusDays = 0) => new Date(Date.parse(`${day}T00:00:00-03:00`) + plusDays * 86_400_000).toISOString();

const num = (n: number) => n.toLocaleString('es-AR');
const COLS: { key: keyof Suma; label: string; money?: boolean }[] = [
  { key: 'personas', label: 'Personas' },
  { key: 'cargas',   label: 'Cargas' },
  { key: 'monto',    label: 'Monto', money: true },
  { key: 'bono',     label: 'Bono' },
];

const inputStyle: React.CSSProperties = { padding: '8px 10px', border: '2px solid #e0e0e0', borderRadius: '10px', fontSize: '13px', background: '#fff', color: '#111' };
const labelStyle: React.CSSProperties = { display: 'flex', flexDirection: 'column', gap: '4px', fontSize: '12px', fontWeight: 600, color: '#666' };

export default function CargasPorCanal() {
  const [open, setOpen]   = useState(false);
  const [desde, setDesde] = useState(() => arDay(-6));
  const [hasta, setHasta] = useState(() => arDay());
  const [data, setData]   = useState<{ filas: Fila[]; total: Suma } | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setData(null);
    setError(null);
    if (!desde || !hasta) { setError('Elegí las dos fechas.'); return; }
    const ctrl = new AbortController();
    const params = new URLSearchParams({ from: startISO(desde), to: startISO(hasta, 1) });
    fetch(`/api/comprobantes/resumen-canal?${params}`, { signal: ctrl.signal, cache: 'no-store' })
      .then(async (res) => {
        const body = await res.json().catch(() => null);
        if (!res.ok || !body) throw new Error(body?.error ?? 'No se pudo armar el resumen.');
        setData(body);
      })
      .catch((err) => { if (!ctrl.signal.aborted) setError(err instanceof TypeError ? 'No hay conexión. Probá de nuevo.' : err.message); });
    return () => ctrl.abort();
  }, [open, desde, hasta]);

  const row = (key: string, name: string, s: Suma, style: React.CSSProperties) => (
    <div key={key} style={{ borderTop: '1px solid #eee', padding: '10px 0', display: 'flex', flexWrap: 'wrap', gap: '6px 16px', alignItems: 'center', ...style }}>
      <span style={{ flex: '1 1 170px', minWidth: 0, fontSize: '14px', overflowWrap: 'anywhere' }}>{name}</span>
      <div style={{ flex: '2 1 280px', display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(92px, 1fr))', gap: '8px' }}>
        {COLS.map((c) => (
          <span key={c.key} style={{ display: 'flex', flexDirection: 'column', minWidth: 0 }}>
            <span style={{ fontSize: '11px', color: '#777', fontWeight: 500 }}>{c.label}</span>
            <span style={{ fontSize: '14px', color: '#111', fontVariantNumeric: 'tabular-nums' }}>{c.money ? '$' : ''}{num(s[c.key])}</span>
          </span>
        ))}
      </div>
    </div>
  );

  return (
    <div style={{ border: '2px solid #e0e0e0', borderRadius: '14px', marginBottom: '14px', background: '#fff' }}>
      <button
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        style={{ width: '100%', background: 'none', border: 'none', padding: '12px 14px', display: 'flex', justifyContent: 'space-between', alignItems: 'center', cursor: 'pointer', fontSize: '14px', fontWeight: 700, color: '#111' }}
      >
        Resumen por canal<span aria-hidden style={{ fontSize: '11px', transform: open ? 'rotate(180deg)' : undefined }}>▾</span>
      </button>
      {open && (
        <div style={{ padding: '0 14px 14px' }}>
          <div style={{ display: 'flex', gap: '12px', flexWrap: 'wrap', marginBottom: '12px' }}>
            <label style={labelStyle}>Desde<input type="date" value={desde} max={hasta || undefined} onChange={(e) => setDesde(e.target.value)} style={inputStyle} /></label>
            <label style={labelStyle}>Hasta<input type="date" value={hasta} min={desde || undefined} onChange={(e) => setHasta(e.target.value)} style={inputStyle} /></label>
          </div>
          {error ? <p role="alert" style={{ margin: 0, fontSize: '13px', color: '#c0392b' }}>{error}</p>
            : !data ? <p style={{ margin: 0, fontSize: '13px', color: '#777' }}>Cargando…</p>
            : data.filas.length === 0 ? <p style={{ margin: 0, fontSize: '13px', color: '#777' }}>No hay cargas verificadas en esas fechas.</p>
            : (
              <>
                {data.filas.map((f) => row(`${f.canal}|${f.cuenta_id}`, canalLabel(f.canal, f.cuenta), f, { fontWeight: 600, color: f.canal ? '#111' : '#777' }))}
                {row('total', 'Total', data.total, { fontWeight: 800, color: '#111' })}
                <p style={{ margin: '6px 0 0', fontSize: '12px', color: '#777' }}>
                  Solo cargas verificadas. Quien cargó por dos canales figura en los dos, pero cuenta una vez en el total.
                </p>
              </>
            )}
        </div>
      )}
    </div>
  );
}
