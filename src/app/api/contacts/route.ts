import { NextResponse } from 'next/server';
import { supabaseAdmin } from '@/lib/db';
import { getSessionAgent } from '@/lib/current-agent';
import { inferProvinciaFromPhone } from '@/lib/phone-province';
import { logActivity, ACTIVITY } from '@/lib/activity-log';
import { phoneKey } from '@/lib/campaigns/optouts';
import { removeSuppressions } from '@/lib/campaigns/suppressions';
import {
  countAudienceOptOuts, listAudienceOptOuts, optedOutAmong, type AudienceBuilder,
} from '@/lib/campaigns/audience-optouts';

// Estados válidos de un contacto (alineado con la regla de contact-status y el
// selector de la UI). 'bloqueado' es solo un valor más: sin comportamiento
// especial (no toca la columna `blocked`).
const ALLOWED_STATUS = ['nuevo', 'cliente_activo', 'inactivo', 'en_proceso', 'bloqueado'];

// Normalización local del teléfono (misma regla que el import CSV): quita
// separadores comunes. Local a propósito para no tocar otros endpoints.
function normalizePhone(raw: string): string {
  return (raw ?? '').replace(/[\s\-().]/g, '');
}

export async function GET(request: Request) {
  const session = await getSessionAgent();
  if (!session) return new NextResponse('No autenticado', { status: 401 });

  const url      = new URL(request.url);
  const status   = url.searchParams.get('status');
  const all      = url.searchParams.get('all') === 'true';
  const numberId = url.searchParams.get('number'); // filtro por línea de WhatsApp
  // ?numbers=id1,id2 → líneas EMISORAS de una campaña. Tiene prioridad sobre
  // ?number; vacío = sin filtro por línea, como siempre.
  const numberIds = (url.searchParams.get('numbers') ?? '')
    .split(',').map((s) => s.trim()).filter(Boolean);
  // ?scope=lineas|suelto|libre|solo_lineas — alcance de destinatarios de una campaña:
  //   lineas → asignados a ?numbers MÁS los que no tienen línea (sueltos)
  //   suelto → solo los sueltos
  //   libre  → todos, sin mirar líneas
  //   solo_lineas → ÚNICAMENTE los asignados a ?numbers (sin líneas: cero)
  // Ausente = comportamiento histórico (solo ?number/?numbers, sin unión).
  const scope = url.searchParams.get('scope');

  // Aplica el alcance por línea. Devuelve la query tal cual si no corresponde.
  const applyScope = (q: any) => {
    if (scope === 'libre')  return q;
    if (scope === 'suelto') return q.is('whatsapp_number_id', null);
    if (scope === 'solo_lineas') {
      return q.in('whatsapp_number_id', numberIds.length > 0 ? numberIds : ['00000000-0000-0000-0000-000000000000']);
    }
    if (scope === 'lineas') {
      // Sin líneas elegidas no hay nada que unir: sin recorte.
      if (numberIds.length === 0) return q;
      return q.or(`whatsapp_number_id.in.(${numberIds.join(',')}),whatsapp_number_id.is.null`);
    }
    if (numberIds.length > 1)        return q.in('whatsapp_number_id', numberIds);
    if (numberIds.length === 1)      return q.eq('whatsapp_number_id', numberIds[0]);
    if (numberId)                    return q.eq('whatsapp_number_id', numberId);
    return q;
  };

  // ?all=true o ?status=X → modo CONTEO (estimación de destinatarios de campaña).
  // Agregado en SQL con head:true (cuenta sin traer filas). Antes devolvía TODOS
  // los ids del tenant solo para hacer .length en el cliente → egress/memoria al
  // escalar. Devuelve { count }.
  //
  // ?optouts=1 (asistente de campañas): el count ya DESCUENTA a los "no molestar"
  // de esa audiencia, como hace el envío, y devuelve { count, gross, excluded }.
  // ?optouts=list: { excluded, contacts } con quiénes son. Sin el parámetro, la
  // respuesta es la de siempre.
  if (all || status) {
    const tid = session.tenant_id;
    // Factory: cada consulta (el total y cada lote de "no molestar") necesita su
    // propio builder con los mismos filtros.
    const buildAudience: AudienceBuilder = (cols, opts) => {
      let q = supabaseAdmin.from('contacts').select(cols, opts)
        .eq('tenant_id', tid)
        .neq('blocked', true)
        .not('phone', 'is', null); // sin los de Telegram, igual que el envío
      if (status) q = q.eq('status', status);
      return applyScope(q);
    };
    const optoutsMode = url.searchParams.get('optouts');

    if (optoutsMode === 'list') {
      const [list, cnt] = await Promise.all([listAudienceOptOuts(tid, buildAudience), countAudienceOptOuts(tid, buildAudience)]);
      if ('error' in list) return new NextResponse(list.error, { status: 500 });
      if ('error' in cnt)  return new NextResponse(cnt.error, { status: 500 });
      return NextResponse.json({ excluded: cnt.excluded, contacts: list.contacts, truncated: cnt.excluded > list.contacts.length });
    }

    const { count, error } = await buildAudience('id', { count: 'exact', head: true });
    if (error) return new NextResponse(error.message, { status: 500 });
    if (optoutsMode !== '1') return NextResponse.json({ count: count ?? 0 });

    const opt = await countAudienceOptOuts(tid, buildAudience);
    if ('error' in opt) return new NextResponse(opt.error, { status: 500 });
    const gross = count ?? 0;
    return NextResponse.json({ count: Math.max(0, gross - opt.excluded), gross, excluded: opt.excluded });
  }

  // ── Modo LISTADO (agendados: con casino_username) ──────────────────────────
  // SIEMPRE paginado: se devuelve UNA página ordenada por casino_username con
  // búsqueda server-side. Antes, sin `limit` se devolvía la lista COMPLETA por
  // created_at — un footgun: para un tenant grande (tipo Derki, ~millones de
  // agendados) eso reventaba egress/memoria. Hoy NINGÚN caller pega sin `limit`
  // (el picker del wizard de campañas y la pantalla Contactos siempre lo mandan),
  // así que sin `limit` (o inválido) caemos a un default ACOTADO en vez de traer
  // todo. El tope duro sigue siendo 200 por página.
  // Filtro por categoría del LISTADO. Va como ?category= y no como ?status=
  // porque ese nombre ya está tomado: ?status= dispara el modo CONTEO de arriba
  // (lo usa el asistente de campañas), así que reusarlo devolvería {count} en
  // lugar de filas. Un valor fuera de la lista blanca se ignora (lista completa).
  const categoryParam = url.searchParams.get('category');
  const category = categoryParam && ALLOWED_STATUS.includes(categoryParam) ? categoryParam : null;

  const SELECT_COLS = 'id, name, phone, status, casino_username, whatsapp_number_id, created_at';
  const limitParam  = parseInt(url.searchParams.get('limit') ?? '', 10);
  const limit       = Number.isInteger(limitParam) && limitParam > 0 ? Math.min(limitParam, 200) : 200;
  const offset = Math.max(0, parseInt(url.searchParams.get('offset') ?? '0', 10) || 0);
  const asc    = url.searchParams.get('sort') !== 'za'; // 'az' (default) | 'za'
  // Búsqueda: se sacan los chars estructurales del `.or()` (`,()`) y los wildcards
  // (`*%`) para no romper el filtro PostgREST; el resto va como ilike. (Mismo saneo
  // que la búsqueda de Comprobantes.) Vacío = sin búsqueda.
  const search = (url.searchParams.get('q') ?? '').replace(/[,()*%]/g, ' ').trim().slice(0, 60);

  // El listado muestra AGENDADOS (con usuario de casino). Dos excepciones, las
  // dos explícitas:
  //   · el filtro "En proceso" —por definición son los que TODAVÍA no tienen
  //     usuario, así que con el recorte puesto daría siempre vacío—;
  //   · ?includeSinUsuario=true, que manda el picker del asistente de campañas:
  //     ese universo tiene que coincidir con el que la campaña le va a enviar, y
  //     ni el conteo de destinatarios ni resolveContacts miraron nunca
  //     casino_username. El picker era el único lugar que los escondía.
  // La vista "Todos" sin filtro NO cambia: sigue mostrando solo agendados.
  const soloEnProceso    = category === 'en_proceso';
  const includeSinUsuario = soloEnProceso || url.searchParams.get('includeSinUsuario') === 'true';

  // Total del filtro para el encabezado de la lista ("61 contactos en En proceso").
  // Va en el MISMO request que la página (PostgREST devuelve el count en el
  // Content-Range, no es un round-trip extra) y solo con categoría elegida y en la
  // primera página: en "Cargar más" y en el poll de 15s el número no cambia, y un
  // COUNT con ilike sobre 56k filas cada 15s no tiene sentido.
  //
  // El count usa EXACTAMENTE los mismos filtros que la lista —incluido el recorte
  // de agendados— porque es el número que va arriba de esas filas. NO se reusa el
  // conteo de bulk-delete: ese cuenta el alcance del BORRADO (incluye a los que no
  // tienen usuario), así que en "En proceso" diría 0 sobre una lista con 61 filas.
  const conConteo = !!category && offset === 0;

  let query = supabaseAdmin
    .from('contacts')
    .select(SELECT_COLS, conConteo ? { count: 'exact' } : undefined)
    .eq('tenant_id', session.tenant_id);
  if (!includeSinUsuario) {
    query = query.not('casino_username', 'is', null).neq('casino_username', '');
  }
  if (search) {
    query = query.or(`casino_username.ilike.*${search}*,name.ilike.*${search}*,phone.ilike.*${search}*`);
  }
  if (category) query = query.eq('status', category);
  // Selector del asistente de campañas: los de Telegram (sin teléfono) no se ofrecen.
  if (url.searchParams.get('includeSinUsuario') === 'true') query = query.not('phone', 'is', null);
  // Alcance por línea (picker del asistente de campañas). Sin ?scope ni ?numbers
  // no cambia nada respecto del comportamiento histórico.
  query = applyScope(query);
  // Orden alfabético por casino_username (lo que muestra la lista) + id como
  // desempate estable, para que la paginación no repita ni saltee filas con igual
  // usuario. `.range()` acota el egress a una página.
  //
  // "En proceso" es la excepción: ahí TODOS tienen el usuario vacío, así que el
  // orden alfabético no ordena nada. Va por fecha de alta, más nuevos primero,
  // que es lo que se quiere mirar en una cola de altas pendientes.
  const ordenada = soloEnProceso
    ? query.order('created_at', { ascending: false }).order('id', { ascending: false })
    : query.order('casino_username', { ascending: asc }).order('id', { ascending: asc });

  const { data, error, count } = await ordenada.range(offset, offset + limit - 1);
  if (error) return new NextResponse(error.message, { status: 500 });

  // ?markOptouts=true (selector del asistente de campañas): cada fila lleva
  // opted_out, para mostrarla en gris y no dejar tildarla. Solo marca; el envío
  // los excluye igual.
  let rows: any[] = data ?? [];
  if (url.searchParams.get('markOptouts') === 'true' && rows.length > 0) {
    const opted = await optedOutAmong(session.tenant_id, rows.map((r) => r.phone));
    rows = rows.map((r) => ({ ...r, opted_out: opted.has(phoneKey(r.phone)) }));
  }

  // Los de Telegram no tienen teléfono: se muestran por su nombre de Telegram.
  const sinTelefono = rows.filter((r) => r.phone === null).map((r) => r.id);
  if (sinTelefono.length > 0) {
    const { data: tg } = await supabaseAdmin
      .from('contacts').select('id, telegram_name').eq('tenant_id', session.tenant_id).in('id', sinTelefono);
    const nombre = new Map((tg ?? []).map((t: any) => [t.id, t.telegram_name]));
    rows = rows.map((r) => (r.phone === null ? { ...r, telegram_name: nombre.get(r.id) ?? null } : r));
  }

  // El cuerpo sigue siendo el array de siempre (no romper a los que ya lo leen);
  // el total viaja en un header.
  const res = NextResponse.json(rows);
  if (conConteo && typeof count === 'number') res.headers.set('X-Total-Count', String(count));
  return res;
}

// POST /api/contacts — alta individual de un contacto. Scope estricto por
// tenant_id (de la sesión, nunca del cliente). usuario de casino y teléfono son
// obligatorios. Provincia: si el body la trae se respeta; si no, se infiere del
// teléfono. Línea: se asigna la línea por defecto (activa) del tenant.
export async function POST(request: Request) {
  const session = await getSessionAgent();
  if (!session) return new NextResponse('No autenticado', { status: 401 });

  const body = await request.json().catch(() => null);
  if (!body) return NextResponse.json({ error: 'JSON inválido en el body' }, { status: 400 });

  const casino_username = String(body.casino_username ?? '').trim();
  const phone = normalizePhone(String(body.phone ?? ''));
  const status = String(body.status ?? 'nuevo');
  const provinciaInput = body.provincia != null ? String(body.provincia).trim() : '';

  // Validaciones obligatorias.
  if (!casino_username) {
    return NextResponse.json({ error: 'El usuario de casino es obligatorio.' }, { status: 400 });
  }
  if (phone.length < 7) {
    return NextResponse.json({ error: 'El teléfono es obligatorio (mínimo 7 dígitos).' }, { status: 400 });
  }
  if (!ALLOWED_STATUS.includes(status)) {
    return NextResponse.json({ error: 'Estado inválido.' }, { status: 400 });
  }

  // Anti-duplicado: no puede existir ese teléfono en este tenant.
  const { data: dup } = await supabaseAdmin
    .from('contacts')
    .select('id')
    .eq('tenant_id', session.tenant_id)
    .eq('phone', phone)
    .maybeSingle();
  if (dup) {
    return NextResponse.json({ error: 'Ya existe un contacto con ese teléfono.' }, { status: 409 });
  }

  // Provincia: la del body manda; si vino vacía, se infiere del teléfono (puede
  // quedar null si el prefijo no matchea).
  const provincia = provinciaInput || inferProvinciaFromPhone(phone);

  // Línea por defecto del tenant (activa). Si no hay, queda sin línea (null).
  const { data: defaultLine } = await supabaseAdmin
    .from('whatsapp_numbers')
    .select('id')
    .eq('tenant_id', session.tenant_id)
    .eq('is_default', true)
    .eq('active', true)
    .maybeSingle();

  const { data, error } = await supabaseAdmin
    .from('contacts')
    .insert({
      phone,
      tenant_id:          session.tenant_id,
      casino_username,
      status,
      whatsapp_number_id: defaultLine?.id ?? null,
      ...(provincia ? { provincia } : {}),
    })
    .select('*')
    .single();

  if (error) {
    // 23505 = unique_violation (race condition contra el chequeo de arriba).
    if (error.code === '23505') {
      return NextResponse.json({ error: 'Ya existe un contacto con ese teléfono.' }, { status: 409 });
    }
    return NextResponse.json({ error: error.message }, { status: 500 });
  }

  // Alta a mano: lo quieren de vuelta aunque antes se haya eliminado por inválido.
  await removeSuppressions(session.tenant_id, [phone]);

  await logActivity({
    session,
    action:     ACTIVITY.CONTACT_CREATED,
    objectType: 'contact',
    objectId:   data.id,
    details:    { status, provincia: provincia ?? null, has_line: !!defaultLine?.id },
  });

  return NextResponse.json(data, { status: 201 });
}

// PATCH /api/contacts — edición de un contacto desde la lista. Acepta name,
// phone y casino_username (todos opcionales). Scope estricto por tenant_id (el
// UPDATE filtra por tenant). Si se cambia el teléfono, se valida (≥7 dígitos) y
// se chequea que no choque con OTRO contacto del tenant.
export async function PATCH(request: Request) {
  const session = await getSessionAgent();
  if (!session) return new NextResponse('No autenticado', { status: 401 });

  const body = await request.json().catch(() => null);
  if (!body) return NextResponse.json({ error: 'JSON inválido en el body' }, { status: 400 });

  const id = String(body.id ?? '').trim();
  if (!id) return NextResponse.json({ error: 'Falta el id del contacto.' }, { status: 400 });

  const updates: Record<string, any> = {};

  if (body.name !== undefined) {
    updates.name = String(body.name).trim() || null;
  }

  if (body.casino_username !== undefined) {
    const cu = String(body.casino_username).trim();
    if (!cu) return NextResponse.json({ error: 'El usuario de casino no puede quedar vacío.' }, { status: 400 });
    updates.casino_username = cu;
  }

  if (body.phone !== undefined) {
    const phone = normalizePhone(String(body.phone));
    if (phone.length < 7) {
      return NextResponse.json({ error: 'El teléfono es obligatorio (mínimo 7 dígitos).' }, { status: 400 });
    }
    // Anti-duplicado: ningún OTRO contacto del tenant puede tener ese teléfono.
    const { data: dup } = await supabaseAdmin
      .from('contacts')
      .select('id')
      .eq('tenant_id', session.tenant_id)
      .eq('phone', phone)
      .neq('id', id)
      .maybeSingle();
    if (dup) {
      return NextResponse.json({ error: 'Ya existe otro contacto con ese teléfono.' }, { status: 409 });
    }
    updates.phone = phone;
  }

  if (body.status !== undefined) {
    if (!ALLOWED_STATUS.includes(String(body.status))) {
      return NextResponse.json({ error: 'Estado inválido.' }, { status: 400 });
    }
    updates.status = String(body.status);
  }

  if (Object.keys(updates).length === 0) {
    return NextResponse.json({ error: 'No hay cambios para guardar.' }, { status: 400 });
  }

  const { data, error } = await supabaseAdmin
    .from('contacts')
    .update(updates)
    .eq('id', id)
    .eq('tenant_id', session.tenant_id)
    .select('id, name, phone, status, casino_username, whatsapp_number_id, created_at')
    .single();

  if (error) {
    if (error.code === '23505') {
      return NextResponse.json({ error: 'Ya existe otro contacto con ese teléfono.' }, { status: 409 });
    }
    if (error.code === '23514' && updates.phone) {
      return NextResponse.json({ error: 'Los contactos de Telegram no llevan teléfono. Anotalo en las notas de la conversación.' }, { status: 400 });
    }
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
  if (!data) {
    return NextResponse.json({ error: 'Contacto no encontrado.' }, { status: 404 });
  }

  if (updates.phone) await removeSuppressions(session.tenant_id, [updates.phone]);

  await logActivity({
    session,
    action:     ACTIVITY.CONTACT_EDITED,
    objectType: 'contact',
    objectId:   id,
    details:    { fields: Object.keys(updates) },
  });

  return NextResponse.json(data);
}

// DELETE /api/contacts — borra contacto(s) del tenant. Dos modos:
//   · individual: ?id=<uuid>
//   · lote:       body { ids: string[] }  → borra con .in('id', ids)
// OJO: por las FK ON DELETE CASCADE, esto borra también sus mensajes,
// comprobantes y leads. Scope estricto por tenant_id (no se puede borrar un
// contacto de otro tenant).
export async function DELETE(request: Request) {
  const session = await getSessionAgent();
  if (!session) return new NextResponse('No autenticado', { status: 401 });

  // Modo lote: si el body trae { ids: [...] }, borra el conjunto de una. Si no
  // hay body válido (DELETE con ?id= y sin cuerpo), cae al borrado individual.
  const body = await request.json().catch(() => null);
  const bulkIds = Array.isArray(body?.ids)
    ? (body.ids as unknown[]).filter((x): x is string => typeof x === 'string' && x.trim() !== '')
    : null;

  if (bulkIds) {
    if (bulkIds.length === 0) {
      return NextResponse.json({ error: 'No se enviaron ids para eliminar.' }, { status: 400 });
    }
    // Borramos en lotes: supabase-js manda el `.in('id', [...])` como query string
    // en la URL del DELETE (~37 chars por uuid), así que "Seleccionar todo" con
    // cientos de contactos hacía explotar el largo de URL del gateway (PostgREST).
    // Lotes de 200 mantienen la URL chica y acotan el costo del ON DELETE CASCADE.
    const CHUNK = 200;
    let count = 0;
    const deletedIds: string[] = [];
    for (let i = 0; i < bulkIds.length; i += CHUNK) {
      const slice = bulkIds.slice(i, i + CHUNK);
      // El .eq('tenant_id') garantiza que ids de otros tenants se ignoran. El
      // .select() devuelve las filas borradas para saber cuántas fueron realmente.
      const { data: deleted, error: bulkErr } = await supabaseAdmin
        .from('contacts')
        .delete()
        .in('id', slice)
        .eq('tenant_id', session.tenant_id)
        .select('id');
      if (bulkErr) {
        // Log completo del error real (queda en los logs del server / Vercel).
        console.error('[contacts DELETE bulk] fallo al borrar lote', {
          code:       bulkErr.code,
          message:    bulkErr.message,
          details:    bulkErr.details,
          hint:       bulkErr.hint,
          chunkStart: i,
          chunkSize:  slice.length,
          total:      bulkIds.length,
          tenant_id:  session.tenant_id,
        });
        return NextResponse.json({ error: bulkErr.message }, { status: 500 });
      }
      count += deleted?.length ?? 0;
      deletedIds.push(...(deleted ?? []).map((d: any) => d.id));
    }
    await logActivity({
      session,
      action:     'contact_deleted',
      objectType: 'contact',
      objectId:   null,
      details:    { bulk: true, count, ids: deletedIds },
    });
    return NextResponse.json({ ok: true, deleted: count });
  }

  const id = new URL(request.url).searchParams.get('id')?.trim();
  if (!id) return NextResponse.json({ error: 'Falta el id del contacto.' }, { status: 400 });

  // Verificamos que exista en este tenant antes de borrar (para distinguir
  // 404 de un borrado real y para loguear el casino_username).
  const { data: existing } = await supabaseAdmin
    .from('contacts')
    .select('id, casino_username')
    .eq('id', id)
    .eq('tenant_id', session.tenant_id)
    .maybeSingle();
  if (!existing) {
    return NextResponse.json({ error: 'Contacto no encontrado.' }, { status: 404 });
  }

  const { error } = await supabaseAdmin
    .from('contacts')
    .delete()
    .eq('id', id)
    .eq('tenant_id', session.tenant_id);
  if (error) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }

  await logActivity({
    session,
    action:     'contact_deleted',
    objectType: 'contact',
    objectId:   id,
    details:    { casino_username: existing.casino_username ?? null },
  });

  return NextResponse.json({ ok: true });
}
