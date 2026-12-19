import { NextResponse } from 'next/server';
import { supabaseAdmin } from '@/lib/db';
import { getSessionAgent } from '@/lib/current-agent';
import { sendWhatsAppText } from '@/lib/meta/client';
import { reconcileContactStatus } from '@/lib/contact-status';
import { liftNegativeOptOutOnRecharge } from '@/lib/campaigns/optouts';
import { logActivity, ACTIVITY } from '@/lib/activity-log';
import { aplicarCargaComprobante, aplicarPagoComprobante, editarMovimientoComprobante } from '@/lib/caja';
import { creditPlayer } from '@/lib/casino/client';
import { resolveCasinoCreds } from '@/lib/casino/account';
import { AUTO_MSG_FLAG_KEY, AUTO_MSG_TEMPLATE_KEY, AUTO_MSG_TELEGRAM_TEMPLATE_KEY, AUTO_MSG_DEFAULT_TEMPLATE, renderAutoMsg } from '@/lib/auto-msg';
import { insertMessage } from '@/lib/messages';
import { resolveReplyAccount } from '@/lib/channels';
import { cargaCanal } from '@/lib/carga-canal';
import { sendTelegramReply } from '@/lib/telegram/send';
import { broadcastComprobanteChange, broadcastMovimientoChange } from '@/lib/realtime-broadcast';
import type { SessionPayload } from '@/lib/session';
import { featureBlocked } from '@/lib/plan-guard';
import { loadNonLegacyAccount, loadProviderAccount } from '@/lib/casino/provider-account';
import { isDepositGuardEnabled, legacyDepositBlock } from '@/lib/casino/deposit-guard';
import { verifyCargaWithProvider } from '@/lib/casino/verify-carga';
import { getCasinoStockMode } from '@/lib/casino/stock-mode';

// Verificar una carga acredita en el casino, y ese flujo tiene un presupuesto de
// reintentos de 45s (CREDIT_BUDGET_MS) para aguantar las rachas en las que el casino
// devuelve su SPA en HTML. Sin este maxDuration corría con el default de Vercel y la
// función moría a mitad: el operador veía un 504 genérico en vez del error real.
export const maxDuration = 60;

// Bono en fichas (entero). Reglas Etapa 1: vacío → null; 0 o valor inválido →
// null ("0 no se guarda como bono"); entero > 0 → ese valor.
function normalizeBono(raw: any): number | null {
  if (raw === undefined || raw === null || raw === '') return null;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) return null;
  return n;
}

// ¿Esta sesión puede editar este comprobante? admin/agent: cualquiera de su
// tenant; operator: solo el que él mismo resolvió (resolved_by === su id).
function canEditComprobante(session: SessionPayload, resolvedBy: string | null | undefined): boolean {
  if (session.role === 'admin' || session.role === 'agent') return true;
  return !!resolvedBy && resolvedBy === session.sub;
}

export async function GET(request: Request) {
  const blocked = await featureBlocked('caja');
  if (blocked) return blocked;

  const session = await getSessionAgent();
  if (!session) return new NextResponse('No autenticado', { status: 401 });

  const url = new URL(request.url);
  const estado    = url.searchParams.get('estado');
  const tipo      = url.searchParams.get('tipo');      // 'carga' | 'pago' | null (todos)
  const contactId = url.searchParams.get('contactId'); // filtrar por contacto (chat)

  // Paginación keyset por (created_at, id) DESC — estable ante inserts concurrentes
  // (a diferencia del offset). El caso `contactId` (comprobantes de un contacto en el
  // chat) NO pagina: es una lista chica. La bandeja sí, para no traer las ~1000 filas
  // enteras en cada poll (antes: ~100 KB gzip cada 10s → ahora ~una página).
  const paginate     = !contactId;
  const limitParam   = parseInt(url.searchParams.get('limit') ?? '', 10);
  const limit        = Number.isInteger(limitParam) && limitParam > 0 ? Math.min(limitParam, 200) : 50;
  const before       = url.searchParams.get('before');   // ISO created_at del último item previo
  const beforeId     = url.searchParams.get('beforeId'); // uuid, desempate del cursor
  // Rango de fechas (filtro combinado de la bandeja). `from` = límite inferior
  // inclusivo (>=); `to` = límite superior EXCLUSIVO (<), ya viene como 00:00 del
  // día siguiente desde el cliente. Ambos ISO; vacío = sin filtrar.
  const from         = url.searchParams.get('from');
  const to           = url.searchParams.get('to');
  // Búsqueda server-side por usuario/teléfono del contacto. Se sanea sacando los
  // chars estructurales del `.or()` (`,()`) y wildcards (`*%`); los `.` son seguros
  // (el valor de un filtro PostgREST puede tenerlos). Vacío = sin búsqueda.
  const search       = (url.searchParams.get('q') ?? '').replace(/[,()*%]/g, ' ').trim().slice(0, 60);

  // Builder compartido entre la query principal y el reintento sin `tipo`.
  function build(withTipo: boolean) {
    // Con búsqueda usamos `contacts!inner`: el filtro sobre el embebido propaga al
    // nivel superior (solo vuelven las comprobantes cuyo contacto matchea). Sin
    // búsqueda dejamos el join normal para no excluir pagos-agente / sin contacto.
    const embed = search ? 'contacts!inner(phone, name, casino_username)' : 'contacts(phone, name, casino_username)';
    let q = supabaseAdmin
      .from('comprobantes')
      .select(`*, ${embed}`)
      .eq('tenant_id', session!.tenant_id);
    if (estado && estado !== 'all') q = q.eq('estado', estado);
    if (contactId) q = q.eq('contact_id', contactId);
    // Rango de fechas sobre created_at. Se combina con AND al cursor keyset (que
    // también opera sobre created_at), acotando la ventana paginada.
    if (from) q = q.gte('created_at', from);
    if (to)   q = q.lt('created_at', to);
    // Filtro por tipo (Cargas vs Pagos). Los históricos tienen tipo='carga' por el
    // default de la columna, así que /cargas los sigue viendo.
    if (withTipo && (tipo === 'carga' || tipo === 'pago')) q = q.eq('tipo', tipo);
    // Búsqueda: OR sobre las dos columnas del contacto embebido (referencedTable).
    if (search) q = q.or(`casino_username.ilike.*${search}*,phone.ilike.*${search}*`, { referencedTable: 'contacts' });
    q = q.order('created_at', { ascending: false }).order('id', { ascending: false });
    if (paginate) {
      if (before && beforeId) {
        // (created_at, id) < (before, beforeId), en orden DESC.
        q = q.or(`created_at.lt.${before},and(created_at.eq.${before},id.lt.${beforeId})`);
      }
      q = q.limit(limit);
    }
    return q;
  }

  let { data, error } = await build(true);

  // Degradación elegante: si la columna `tipo` aún no existe (migración sin correr)
  // y se pidió filtrar por tipo, reintentamos sin el filtro para no romper la bandeja.
  if (error && tipo && /tipo|column|schema cache/i.test(error.message)) {
    ({ data, error } = await build(false));
  }

  if (error) {
    return new NextResponse(error.message, { status: 500 });
  }

  // can_edit por item: el front decide mostrar el botón "Editar" sin conocer el
  // rol; el backend sigue siendo la fuente de verdad (revalida en la acción).
  const withPerms = (data ?? []).map((c: any) => ({
    ...c,
    can_edit: canEditComprobante(session, c.resolved_by),
  }));

  return NextResponse.json(withPerms);
}

// Extrae la URL de imagen del contenido de un mensaje. Cubre el formato media
// JSON ({_type:'image', url}) y los mensajes viejos guardados como URL pelada.
function imageUrlFromMessage(content: string | null): string | null {
  const c = (content ?? '').trim();
  if (!c) return null;
  try {
    const p = JSON.parse(c);
    if ((p?._type === 'image' || p?._type === 'document') && typeof p.url === 'string') return p.url;
  } catch {}
  if (/^https?:\/\//i.test(c) && /\.(jpe?g|png|webp|gif|pdf)(\?|$)/i.test(c)) return c;
  return null;
}

// POST: "Enviar a verificar" desde la conversación. Crea un comprobante a partir
// de un mensaje con imagen del chat. El tipo se deriva del rol del mensaje:
//   entrante (role 'user', la mandó el cliente)        → 'carga'  (bandeja Cargas)
//   saliente (role 'human'/'assistant', la mandamos)   → 'pago'   (bandeja Pagos)
// Anti-duplicado: un mensaje genera UN solo comprobante (source_message_id único).
export async function POST(request: Request) {
  const blocked = await featureBlocked('caja');
  if (blocked) return blocked;

  const session = await getSessionAgent();
  if (!session) return new NextResponse('No autenticado', { status: 401 });

  const body = await request.json().catch(() => ({}));
  const messageId = body.messageId;
  if (!messageId) return new NextResponse('Falta messageId', { status: 400 });

  // El mensaje debe ser de este tenant (defensa server-side).
  const { data: msg, error: msgErr } = await supabaseAdmin
    .from('messages')
    .select('id, contact_id, role, content, channel, whatsapp_number_id, telegram_account_id')
    .eq('id', messageId)
    .eq('tenant_id', session.tenant_id)
    .single();
  if (msgErr || !msg) return new NextResponse('Mensaje no encontrado', { status: 404 });

  const imageUrl = imageUrlFromMessage(msg.content);
  if (!imageUrl) return new NextResponse('El mensaje no tiene un archivo para verificar', { status: 400 });

  // Tipo según quién mandó la imagen (defensa server-side, espeja el front):
  //   cliente (role 'user')          → carga  (bandeja Cargas)
  //   staff   (role 'human')         → pago   (bandeja Pagos)
  //   bot     (role 'assistant')/otro → no se puede mandar a verificar.
  let tipo: 'carga' | 'pago';
  if (msg.role === 'user') tipo = 'carga';
  else if (msg.role === 'human') tipo = 'pago';
  else return new NextResponse('Solo se pueden verificar imágenes del cliente o del equipo', { status: 400 });

  // Anti-duplicado: si ya se mandó a verificar este mensaje, devolvemos el
  // comprobante existente (idempotente; el front muestra "En verificación").
  {
    const { data: existing } = await supabaseAdmin
      .from('comprobantes')
      .select('*')
      .eq('tenant_id', session.tenant_id)
      .eq('source_message_id', messageId)
      .maybeSingle();
    if (existing) return NextResponse.json({ ...existing, duplicate: true });
  }

  const insertPayload: Record<string, any> = {
    contact_id:        msg.contact_id,
    image_url:         imageUrl,
    monto:             0,
    estado:            'pendiente',
    tipo,
    source_message_id: messageId,
    tenant_id:         session.tenant_id,
  };

  // Por dónde entró, solo para cargas. Si no se sabe, o no se puede guardar, la carga se
  // crea igual y queda "sin dato".
  const canal = tipo === 'carga' ? await cargaCanal(session.tenant_id, msg) : null;

  let { data, error } = await supabaseAdmin
    .from('comprobantes').insert({ ...insertPayload, ...canal }).select('*').single();
  if (error && canal && error.code !== '23505') { // 23505 = ese mensaje ya tiene su carga
    console.error('[comprobantes] No se pudo guardar el canal, se crea sin ese dato:', error.message);
    ({ data, error } = await supabaseAdmin
      .from('comprobantes').insert(insertPayload).select('*').single());
  }

  // Degradación elegante: si faltan columnas nuevas (tipo/source_message_id)
  // porque las migraciones no se corrieron, reintentamos sin ellas. Sin
  // source_message_id NO hay anti-duplicado persistente, pero no rompemos.
  if (error && /tipo|source_message_id|column|schema cache/i.test(error.message)) {
    ({ data, error } = await supabaseAdmin
      .from('comprobantes')
      .insert({ contact_id: msg.contact_id, image_url: imageUrl, monto: 0, estado: 'pendiente', tenant_id: session.tenant_id })
      .select('*').single());
  }
  if (error) return new NextResponse(error.message, { status: 500 });

  // Fase 2: señal de comprobante nuevo (bandeja/badge/dashboard re-fetchean). Best-effort.
  await broadcastComprobanteChange(session.tenant_id).catch(() => {});

  await logActivity({
    session,
    action:     ACTIVITY.COMPROBANTE_ENVIADO,
    objectType: 'comprobante',
    objectId:   data.id,
    details:    { tipo, contact_id: msg.contact_id, source_message_id: messageId },
  });

  return NextResponse.json(data, { status: 201 });
}

export async function PATCH(request: Request) {
  const blocked = await featureBlocked('caja');
  if (blocked) return blocked;

  const session = await getSessionAgent();
  if (!session) return new NextResponse('No autenticado', { status: 401 });

  const body = await request.json();
  const comprobanteId = body.comprobanteId;
  const action = body.action;

  if (!comprobanteId || !['verificar', 'rechazar', 'update_monto', 'editar'].includes(action)) {
    return new NextResponse('Faltan comprobanteId o acción válida', { status: 400 });
  }

  // editar: cambia monto y/o bono de un comprobante ya resuelto (botón "Editar").
  // No toca estado ni la atribución de verificación; sí registra quién editó.
  if (action === 'editar') {
    const monto = Number(body.monto);
    if (isNaN(monto) || monto <= 0) {
      return new NextResponse('Monto inválido', { status: 400 });
    }
    const bono = normalizeBono(body.bono);

    const { data: prev, error: prevErr } = await supabaseAdmin
      .from('comprobantes').select('*').eq('id', comprobanteId).eq('tenant_id', session.tenant_id).single();
    if (prevErr || !prev) {
      return new NextResponse('Comprobante no encontrado', { status: 404 });
    }

    // Permiso: admin/agent cualquiera; operator solo el que él resolvió.
    if (!canEditComprobante(session, prev.resolved_by)) {
      return new NextResponse('No tenés permiso para editar este comprobante', { status: 403 });
    }

    // Etapa 3: un comprobante tiene UN solo movimiento neto. Al editar,
    // revertimos el anterior y reaplicamos con los valores nuevos (no se crea
    // un segundo movimiento). Consistencia: si el reajuste falla (ej. sin
    // fichas), abortamos y NO persistimos la edición. El tipo/pago_agente del
    // comprobante decide los deltas (carga con bono, pago, o pago del agente).
    const movEdit = await editarMovimientoComprobante(session, {
      comprobanteId, monto, bono,
      tipo:       prev.tipo === 'pago' ? 'pago' : 'carga',
      pagoAgente: !!prev.pago_agente,
    });
    if (!movEdit.ok) return new NextResponse(movEdit.error, { status: 400 });

    const editPayload: Record<string, any> = {
      monto,
      bono,
      edited_by:      session.sub,
      edited_by_name: session.name,
      edited_at:      new Date().toISOString(),
    };

    let { data, error } = await supabaseAdmin
      .from('comprobantes').update(editPayload).eq('id', comprobanteId).eq('tenant_id', session.tenant_id).select('*').single();

    // Degradación elegante: si faltan columnas nuevas (bono/edited_*) porque la
    // migración supabase-bono-comprobante.sql no se corrió, reintentamos solo
    // con monto para no romper la edición.
    if (error && /bono|edited_by|edited_at|column|schema cache/i.test(error.message)) {
      ({ data, error } = await supabaseAdmin
        .from('comprobantes').update({ monto }).eq('id', comprobanteId).eq('tenant_id', session.tenant_id).select('*').single());
    }
    if (error) return new NextResponse(error.message, { status: 500 });

    await broadcastComprobanteChange(session.tenant_id).catch(() => {});

    await logActivity({
      session,
      action:     ACTIVITY.COMPROBANTE_EDITADO,
      objectType: 'comprobante',
      objectId:   comprobanteId,
      details: {
        antes:   { monto: prev.monto ?? null, bono: prev.bono ?? null },
        despues: { monto, bono },
        contact_id: prev.contact_id,
      },
    });

    return NextResponse.json(data);
  }

  // update_monto: only update monto, no estado change
  if (action === 'update_monto') {
    const monto = Number(body.monto);
    if (isNaN(monto) || monto <= 0) {
      return new NextResponse('Monto inválido', { status: 400 });
    }
    const { data, error } = await supabaseAdmin
      .from('comprobantes').update({ monto }).eq('id', comprobanteId).eq('tenant_id', session.tenant_id).select('*').single();
    if (error) return new NextResponse(error.message, { status: 500 });
    await broadcastComprobanteChange(session.tenant_id).catch(() => {});
    return NextResponse.json(data);
  }

  const estado = action === 'verificar' ? 'verificado' : 'rechazado';

  const { data: comprobante, error: fetchError } = await supabaseAdmin
    .from('comprobantes').select('*').eq('id', comprobanteId).eq('tenant_id', session.tenant_id).single();
  if (fetchError || !comprobante) {
    return new NextResponse('Comprobante no encontrado', { status: 404 });
  }

  // Depósito del modelo nuevo (lib/casino/deposit-guard) ya acreditado, en curso o a
  // revisar: el jugador ya tiene (o puede tener) las fichas, así que la carga no se
  // puede rechazar; se verifica para registrar la caja. casino_deposit_state solo lo
  // escribe el modelo nuevo: las cargas de celuapuestas no pasan por acá.
  const casinoState = comprobante.casino_deposit_state as string | null | undefined;
  if (action === 'rechazar' && comprobante.tipo !== 'pago' && (casinoState === 'done' || casinoState === 'in_flight' || casinoState === 'unknown')) {
    return new NextResponse(
      casinoState === 'done'
        ? 'Esta carga ya se acreditó en el casino: no se puede rechazar. Verificala para registrar la caja.'
        : 'Esta carga se está acreditando o está a revisar en el casino: no se puede rechazar hasta resolverla.',
      { status: 409 },
    );
  }
  // Ya acreditada en el casino (modelo nuevo): monto y bono quedan fijos en lo que
  // se acreditó (verify-carga los guardó antes de depositar); se ignora lo tipeado.
  const montoFijo = action === 'verificar' && casinoState === 'done';

  // Accept optional monto from operator input
  const updatePayload: Record<string, any> = { estado };
  if (body.monto !== undefined && !montoFijo) {
    const parsed = Number(body.monto);
    if (!isNaN(parsed) && parsed >= 0) updatePayload.monto = parsed;
  }
  // Bono (fichas) cargado a mano al verificar. Solo dato en Etapa 1.
  if (action === 'verificar' && body.bono !== undefined && !montoFijo) {
    updatePayload.bono = normalizeBono(body.bono);
  }

  // Atribución permanente: quién resolvió (verificó/rechazó) este comprobante.
  updatePayload.resolved_by      = session.sub;
  updatePayload.resolved_by_name = session.name;
  updatePayload.resolved_at      = new Date().toISOString();

  // Monto/bono efectivos que quedarán guardados (input del operador o lo previo).
  const efectiveMonto = updatePayload.monto ?? comprobante.monto;
  const efectiveBono  = updatePayload.bono !== undefined ? updatePayload.bono : (comprobante.bono ?? null);

  // Etapa 3/4a: si la caja está activa, aplicar el movimiento ANTES de marcar
  // verificado. Consistencia: si el movimiento falla (sin fichas / sin saldo en
  // billetera), NO se verifica. Branch por tipo:
  //   carga → fichas -(monto+bono), billetera del verificador +monto.
  //   pago  → fichas +monto, billetera del verificador -monto (guard de saldo).
  //           Si es pago del agente (pago_agente), la billetera no se toca.
  if (estado === 'verificado') {
    const esPago = comprobante.tipo === 'pago';

    // ¿Casino habilitado para el tenant? Con el casino activo, el "stock" es el
    // saldo del casino (no el pozo interno de fichas). Leemos el flag UNA sola
    // vez acá y lo reusamos para el gate del depósito más abajo.
    const { data: casinoFlagRow } = await supabaseAdmin
      .from('settings').select('value')
      .eq('key', 'casino_deposit_enabled').eq('tenant_id', session.tenant_id).maybeSingle();
    const casinoDepositEnabled = casinoFlagRow?.value === 'true';

    // ¿Quién lleva el stock? (lib/casino/stock-mode). 'casino' (17Star: el proveedor
    // da el saldo del agente) duerme el pozo, igual que siempre. 'hybrid' (proveedor
    // sin saldo del agente) acredita en el casino más abajo Y mueve la caja como en
    // manual. Con el casino apagado ('manual') ni se lee el proveedor.
    const stockMode = await getCasinoStockMode(session.tenant_id, casinoDepositEnabled);
    const pozoEnCasino = stockMode === 'casino';

    // Carga de un proveedor del modelo nuevo (providers/): PRIMERO el casino, después
    // la caja (lib/casino/verify-carga). Con null (celuapuestas, casino apagado o
    // pagos) sigue el camino de siempre de acá abajo, sin cambios.
    const altCarga = !esPago && casinoDepositEnabled ? await loadNonLegacyAccount(session.tenant_id) : null;
    // celuapuestas (17Star) con el interruptor por tenant casino_deposit_guard: la
    // carga pasa por el MISMO flujo protegido (reserva atómica, depósito clasificado,
    // reconciliación y caja recién con el depósito confirmado). Apagado (default) →
    // null y sigue el camino de siempre de abajo.
    const guardLoad = !altCarga && !esPago && casinoDepositEnabled && await isDepositGuardEnabled(session.tenant_id)
      ? await loadProviderAccount(session.tenant_id)
      : null;
    const cargaProtegida = altCarga ?? (guardLoad && guardLoad.kind !== 'none' ? guardLoad : null);
    if (cargaProtegida) {
      const vc = await verifyCargaWithProvider({
        session, comprobante, comprobanteId,
        monto: Number(efectiveMonto ?? 0), bono: efectiveBono,
        stockMode, account: cargaProtegida,
      });
      if (!vc.ok) return new NextResponse(vc.message, { status: vc.status });
      if (vc.depositedAt) updatePayload.casino_deposited_at = vc.depositedAt;
    } else {

    // Protección del camino de siempre (corre con el interruptor prendido o apagado):
    // si la carga quedó reservada o a revisar por el flujo protegido, NO se deposita
    // por acá. Sin esto, apagar casino_deposit_guard con un caso pendiente volvería
    // a acreditarlo. Hoy ninguna carga de celuapuestas tiene estado: no cambia nada.
    const bloqueo = !esPago && casinoDepositEnabled ? legacyDepositBlock(comprobante) : null;
    if (bloqueo) return new NextResponse(bloqueo, { status: 409 });

    // Movimiento de caja interno. Con el pozo en el casino NO se toca el pozo
    // (fichas_delta=0): la carga acredita la billetera del operador (+monto) y el
    // pago la descuenta (-monto). El crédito real al jugador lo hace creditPlayer
    // más abajo. En manual e híbrido, flujo normal (pozo + billetera + interruptor).
    const movRes = esPago
      ? await aplicarPagoComprobante(session, {
          comprobanteId,
          monto:        Number(efectiveMonto ?? 0),
          pagoAgente:   !!comprobante.pago_agente,
          casinoEnabled: pozoEnCasino,
        })
      : await aplicarCargaComprobante(session, {
          comprobanteId,
          tipo:  comprobante.tipo,
          monto: Number(efectiveMonto ?? 0),
          bono:  efectiveBono,
          casinoEnabled: pozoEnCasino,
        });
    if (!movRes.ok) return new NextResponse(movRes.error, { status: 400 });

    // Integración casino (celuapuestas): al verificar una CARGA, acreditar al
    // player con creditPlayer (lookup de targetId + DoDeposit). Si falla, NO se
    // verifica (sin reintentos automáticos). Se conserva el kill switch
    // (casino_deposit_enabled) y la idempotencia (casino_deposited_at).
    if (!esPago && !comprobante.casino_deposited_at) {
      const montoCasino = Number(efectiveMonto ?? 0);
      // El bono (fichas) se acredita al player JUNTO con el monto. El gate sigue
      // siendo montoCasino > 0: solo depositamos si hay recarga real; el bono suma.
      const bonoCasino  = Number(efectiveBono) || 0;
      const montoTotal  = montoCasino + bonoCasino;
      if (casinoDepositEnabled && montoCasino > 0) {
        // El username del player = contacts.name. El PATCH trae el comprobante con
        // select('*') (sin join), así que el nombre se busca aparte.
        const { data: ct } = await supabaseAdmin
          .from('contacts').select('name, casino_username')
          .eq('id', comprobante.contact_id).eq('tenant_id', session.tenant_id).maybeSingle();
        const username = String(ct?.casino_username ?? ct?.name ?? '').trim();
        if (!username) {
          return new NextResponse('El contacto no tiene nombre para acreditar en el casino.', { status: 400 });
        }
        // Credenciales del casino del tenant (fila de casino_accounts; fail-closed, sin fallback a env).
        const casinoCreds = await resolveCasinoCreds(session.tenant_id);
        if (!casinoCreds) {
          return new NextResponse('Casino no configurado. La recarga NO se verificó.', { status: 400 });
        }
        const cred = await creditPlayer(casinoCreds, username, montoTotal);
        if (!cred.success) {
          // Hasta acá una falla no dejaba NINGÚN rastro: el 400 corta antes del
          // update y logActivity solo corría en el éxito, así que en la base un
          // rechazo por casino caído y uno del operador eran indistinguibles y la
          // única evidencia vivía en los logs de Vercel (retención ~12h).
          await logActivity({
            session, action: ACTIVITY.CASINO_DEPOSIT, objectType: 'comprobante', objectId: comprobanteId,
            details: {
              ok: false, reason: cred.reason ?? 'error', detail: cred.detail ?? cred.error ?? null,
              username, amount: montoTotal, monto: montoCasino, bono: bonoCasino,
            },
          });
          return new NextResponse(cred.error ?? 'No se pudo acreditar en el casino. La recarga NO se verificó.', { status: 400 });
        }
        updatePayload.casino_deposited_at = new Date().toISOString();
        await logActivity({
          session, action: ACTIVITY.CASINO_DEPOSIT, objectType: 'comprobante', objectId: comprobanteId,
          details: { ok: true, username, amount: montoTotal, monto: montoCasino, bono: bonoCasino },
        });
      }
    }
    } // fin del camino de siempre (celuapuestas / manual / pagos): código sin cambios, sin reindentar a propósito
  }

  let { data, error } = await supabaseAdmin
    .from('comprobantes').update(updatePayload).eq('id', comprobanteId).eq('tenant_id', session.tenant_id).select('*').single();

  // Degradación elegante: si las columnas resolved_* aún no existen (migración
  // supabase-activity-log.sql sin correr), reintentamos sin ellas para no romper
  // la verificación/rechazo. El log igual queda registrado abajo.
  if (error && /resolved_by|resolved_at|column|schema cache/i.test(error.message)) {
    const fallback: Record<string, any> = { estado };
    if (updatePayload.monto !== undefined) fallback.monto = updatePayload.monto;
    if (updatePayload.casino_deposited_at !== undefined) fallback.casino_deposited_at = updatePayload.casino_deposited_at;
    if (updatePayload.casino_deposit_ref  !== undefined) fallback.casino_deposit_ref  = updatePayload.casino_deposit_ref;
    ({ data, error } = await supabaseAdmin
      .from('comprobantes').update(fallback).eq('id', comprobanteId).eq('tenant_id', session.tenant_id).select('*').single());
  }
  if (error) return new NextResponse(error.message, { status: 500 });

  // Fase 2: señal de comprobante verificado/rechazado. Como el status del contacto
  // se reconcilia acá abajo, esta señal cubre "de rebote" el cambio de contacto
  // (ConversationsClient/DashboardClient re-fetchean en comprobante_change). Y como
  // verificar una carga/pago mueve plata de caja (billetera/pozo), emitimos también
  // movimiento_change para que las pantallas de caja refresquen al instante.
  await broadcastComprobanteChange(session.tenant_id).catch(() => {});
  if (estado === 'verificado') await broadcastMovimientoChange(session.tenant_id).catch(() => {});

  // ── Reconciliar status del contacto con la regla de 3 estados ──
  // (nuevo / cliente_activo este mes / inactivo). Misma lógica que el cron.
  // El pago manual del agente puede no tener contacto → se omite.
  if (comprobante.contact_id) {
    await reconcileContactStatus(comprobante.contact_id);
  }

  // Volvió a cargar: se levanta su "no molestar" de BOTÓN NEGATIVO si la marca es
  // anterior a esta carga (reglas y auditoría en liftNegativeOptOutOnRecharge).
  // Solo cargas de cliente (no pagos). Nunca tira.
  if (estado === 'verificado' && comprobante.contact_id && (comprobante.tipo ?? 'carga') === 'carga') {
    await liftNegativeOptOutOnRecharge({
      session, contactId: comprobante.contact_id, comprobanteId, cargaCreatedAt: comprobante.created_at,
    });
  }

  // Registro de actividad (al costado; no traba la respuesta).
  await logActivity({
    session,
    action:     estado === 'verificado' ? ACTIVITY.COMPROBANTE_VERIFICADO : ACTIVITY.COMPROBANTE_RECHAZADO,
    objectType: 'comprobante',
    objectId:   comprobanteId,
    details:    { estado, monto: efectiveMonto ?? null, contact_id: comprobante.contact_id },
  });

  // Aviso "Tu recarga fue confirmada": SOLO para cargas (es una
  // recarga del cliente). Los pagos son salidas hacia el cliente/agente: no
  // disparan el mensaje de recarga.
  if (estado === 'verificado' && efectiveMonto && comprobante.tipo !== 'pago' && comprobante.contact_id) {
    const { data: contact, error: contactError } = await supabaseAdmin
      .from('contacts').select('id, phone, whatsapp_number_id, telegram_chat_id').eq('id', comprobante.contact_id).eq('tenant_id', session.tenant_id).single();
    if (!contactError && contact) {
      // Auto-notificación (flag on/off + template editable). Default: activado,
      // con el texto histórico. Una sola query trae flag y template.
      const { data: settingRows } = await supabaseAdmin
        .from('settings').select('key, value')
        .eq('tenant_id', session.tenant_id)
        .in('key', [AUTO_MSG_FLAG_KEY, AUTO_MSG_TEMPLATE_KEY, AUTO_MSG_TELEGRAM_TEMPLATE_KEY]);
      const settingsByKey = new Map((settingRows ?? []).map((r: any) => [r.key, r.value]));
      const autoMsg = settingsByKey.get(AUTO_MSG_FLAG_KEY) !== 'false';

      if (autoMsg) {
        const montoFmt = Number(efectiveMonto).toLocaleString('es-AR');
        // await: en serverless, un fire-and-forget no await-eado puede no
        // completarse porque el runtime suspende la instancia al retornar.
        try {
          // Sale por donde mandó el comprobante: su WhatsApp o esa cuenta de Telegram.
          const accountId = await noticeAccount(session.tenant_id, contact, comprobante.source_message_id);
          const custom = (key: string) => (settingsByKey.get(key) as string | undefined)?.trim();
          const template = (accountId && custom(AUTO_MSG_TELEGRAM_TEMPLATE_KEY)) || custom(AUTO_MSG_TEMPLATE_KEY) || AUTO_MSG_DEFAULT_TEMPLATE;
          // El bono va donde esté `$bono` en el template; si no lo usa, al final.
          const msg = renderAutoMsg(template, montoFmt, Number(efectiveBono) || 0);
          if (accountId) {
            const { data: saved } = await insertMessage({
              contact_id: contact.id, role: 'human', content: msg, tenant_id: session.tenant_id,
              channel: 'telegram', telegram_account_id: accountId,
            });
            if (saved) {
              await sendTelegramReply({ tenantId: session.tenant_id, contactId: contact.id, accountId, messageId: saved.id, payload: { text: msg } });
            }
            return NextResponse.json(data);
          }
          const wamid = await sendWhatsAppText(contact.phone, msg, session.tenant_id, contact.whatsapp_number_id);
          // Registrar el aviso en el chat (mismo patrón que campañas: mensaje
          // 'human' enviado por el sistema, sin atribución a un agente).
          //
          // El wamid y el status van SIEMPRE: processStatus (el webhook de
          // ticks) matchea la fila sólo por whatsapp_message_id, así que sin
          // guardarlo el aviso se quedaba en un tilde para siempre aunque el
          // cliente lo leyera. Es el mismo bug que tenían las imágenes y los
          // audios (commit df1c72d); acá afectaba a ~300 avisos por mes, el
          // mensaje automático de mayor volumen del sistema.
          await insertMessage({
            contact_id: comprobante.contact_id,
            role:       'human',
            content:    msg,
            tenant_id:  session.tenant_id,
            status:     'sent',
            whatsapp_message_id: wamid,
          });
        } catch (err) {
          console.warn('[comprobantes] Auto-notificación falló (posible ventana 24h):', (err as Error)?.message);
        }
      }
    }
  }

  return NextResponse.json(data);
}

// Cuenta de Telegram por la que va el aviso de recarga; null = WhatsApp. Sin mensaje de
// origen (comprobante cargado a mano) va por donde escribió el cliente por última vez.
async function noticeAccount(
  tenantId: string,
  contact: { id: string; phone: string | null; whatsapp_number_id: string | null; telegram_chat_id: number | null },
  sourceMessageId: string | null | undefined,
): Promise<string | null> {
  if (contact.telegram_chat_id === null) return null;
  if (sourceMessageId) {
    const { data: source } = await supabaseAdmin
      .from('messages').select('channel, telegram_account_id')
      .eq('id', sourceMessageId).eq('tenant_id', tenantId).maybeSingle();
    if (source?.channel === 'whatsapp') return null;
    if (source?.telegram_account_id) return source.telegram_account_id;
  }
  return resolveReplyAccount(tenantId, contact, undefined);
}

// DELETE /api/comprobantes?id=<uuid> — borra un comprobante del tenant.
// Scope estricto por tenant_id (no se puede borrar uno de otro tenant).
export async function DELETE(request: Request) {
  const blocked = await featureBlocked('caja');
  if (blocked) return blocked;

  const session = await getSessionAgent();
  if (!session) return new NextResponse('No autenticado', { status: 401 });

  const id = new URL(request.url).searchParams.get('id')?.trim();
  if (!id) return NextResponse.json({ error: 'Falta el id del comprobante.' }, { status: 400 });

  // Debe existir en este tenant (defensa server-side + para loguear el tipo).
  const { data: existing } = await supabaseAdmin
    .from('comprobantes')
    .select('id, tipo, contact_id')
    .eq('id', id)
    .eq('tenant_id', session.tenant_id)
    .maybeSingle();
  if (!existing) {
    return NextResponse.json({ error: 'Comprobante no encontrado.' }, { status: 404 });
  }

  const { error } = await supabaseAdmin
    .from('comprobantes')
    .delete()
    .eq('id', id)
    .eq('tenant_id', session.tenant_id);
  if (error) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }

  await logActivity({
    session,
    action:     'comprobante_eliminado',
    objectType: 'comprobante',
    objectId:   id,
    details:    { tipo: existing.tipo ?? null, contact_id: existing.contact_id ?? null },
  });

  return NextResponse.json({ ok: true });
}
