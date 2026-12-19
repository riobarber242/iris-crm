import { NextResponse } from 'next/server';
import { supabaseAdmin } from '@/lib/db';
import { requireAgentOrAdmin } from '@/lib/current-agent';
import { featureBlocked } from '@/lib/plan-guard';

// Cargas verificadas por canal y cuenta entre dos fechas. Muestra los montos de todo el
// negocio: solo admin y agent.
//
// GET ?from&to (ISO, `to` excluido, como la bandeja) → { filas, total }

const PAGE = 1000; // PostgREST corta ahí sin avisar
const MAX_DAYS = 93;

type Row = {
  id: string; contact_id: string | null; monto: number | null; bono: number | null; created_at: string;
  canal: string | null; canal_cuenta_id: string | null; canal_cuenta_nombre: string | null;
};

function sumar(rows: Row[]) {
  return {
    personas: new Set(rows.map((r) => r.contact_id).filter(Boolean)).size,
    cargas: rows.length,
    monto: rows.reduce((s, r) => s + Number(r.monto ?? 0), 0),
    bono: rows.reduce((s, r) => s + Number(r.bono ?? 0), 0),
  };
}

export async function GET(request: Request) {
  const blocked = await featureBlocked('caja');
  if (blocked) return blocked;
  const session = await requireAgentOrAdmin();
  if (!session) return NextResponse.json({ error: 'No autorizado' }, { status: 403 });

  const params = new URL(request.url).searchParams;
  const from = new Date(params.get('from') ?? '');
  const to = new Date(params.get('to') ?? '');
  const days = (to.getTime() - from.getTime()) / 86_400_000;
  if (!(days > 0)) return NextResponse.json({ error: 'Elegí las dos fechas.' }, { status: 400 });
  if (days > MAX_DAYS) return NextResponse.json({ error: 'Elegí un período de hasta 3 meses.' }, { status: 400 });

  // Avanza por id y no por posición: una carga que entra justo ahora no corre las páginas.
  const rows: Row[] = [];
  for (let last: string | null = null; ; ) {
    let q = supabaseAdmin.from('comprobantes')
      .select('id, contact_id, monto, bono, created_at, canal, canal_cuenta_id, canal_cuenta_nombre')
      .eq('tenant_id', session.tenant_id).eq('tipo', 'carga').eq('estado', 'verificado')
      .gte('created_at', from.toISOString()).lt('created_at', to.toISOString())
      .order('id', { ascending: true }).limit(PAGE);
    if (last) q = q.gt('id', last);
    const { data, error } = await q;
    if (error) {
      console.error('[resumen-canal]', error.message);
      return NextResponse.json({ error: 'No se pudo armar el resumen.' }, { status: 500 });
    }
    rows.push(...(data as Row[]));
    if (data.length < PAGE) break;
    last = data[data.length - 1].id;
  }

  const groups = new Map<string, Row[]>();
  for (const r of rows) {
    const key = `${r.canal ?? ''}|${r.canal_cuenta_id ?? ''}`;
    const g = groups.get(key);
    if (g) g.push(r); else groups.set(key, [r]);
  }
  const filas = [...groups.values()].map((g) => {
    // Si a la cuenta le cambiaron el nombre, vale el de la carga más nueva.
    const newest = g.reduce((a, b) => (b.created_at > a.created_at ? b : a));
    return { canal: newest.canal, cuenta_id: newest.canal_cuenta_id, cuenta: newest.canal_cuenta_nombre, ...sumar(g) };
  }).sort((a, b) => Number(!a.canal) - Number(!b.canal) || b.cargas - a.cargas); // "Sin dato" al final

  return NextResponse.json({ filas, total: sumar(rows) }, { headers: { 'Cache-Control': 'no-store' } });
}
