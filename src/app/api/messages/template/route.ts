import { NextResponse } from 'next/server';
import { supabaseAdmin } from '@/lib/db';
import { getSessionAgent } from '@/lib/current-agent';
import { sendWhatsAppTemplate } from '@/lib/meta/client';
import { wabaOfNumber, resolveWaba } from '@/lib/waba';
import { syncTemplateStatuses } from '@/lib/templates-sync';
import { insertMessage } from '@/lib/messages';
import { TELEGRAM_NO_TEMPLATES } from '@/lib/telegram/send';
import { isChatSendable, renderWithName, templatePlaceholders, type ChatTemplate } from '@/lib/chat-templates';

const APPROVED = 'APPROVED';
// Estados en los que Meta todavía puede cambiar el veredicto.
const EN_REVISION = new Set(['PENDING', 'IN_APPEAL']);
// Tope para consultar a Meta al abrir el modal: si tarda, se muestra lo guardado.
const SYNC_TIMEOUT_MS = 5000;

// Cuenta de WhatsApp (WABA) por la que le va a salir el mensaje a este contacto:
// la de su línea o, si está suelto, la de la línea default. Mismo criterio que
// resolveCreds. Una plantilla de otra cuenta no existe ahí y Meta la rechaza.
function wabaDelContacto(tenantId: string, numberId: string | null): Promise<string | null> {
  return numberId ? wabaOfNumber(tenantId, numberId) : resolveWaba(tenantId);
}

// GET /api/messages/template?contactId= — plantillas aprobadas en la cuenta de la
// línea del contacto.
export async function GET(request: Request) {
  const session = await getSessionAgent();
  if (!session) return new NextResponse('No autenticado', { status: 401 });

  const contactId = new URL(request.url).searchParams.get('contactId');
  if (!contactId) return new NextResponse('Falta contactId', { status: 400 });

  const { data: contact } = await supabaseAdmin
    .from('contacts').select('id, whatsapp_number_id')
    .eq('id', contactId).eq('tenant_id', session.tenant_id).maybeSingle();
  if (!contact) return new NextResponse('Sin acceso a este contacto', { status: 403 });

  const wabaId = await wabaDelContacto(session.tenant_id, contact.whatsapp_number_id);
  if (!wabaId) return NextResponse.json({ templates: [] });

  const leer = () => supabaseAdmin
    .from('whatsapp_templates')
    .select('id, name, language, body, approval_status')
    .eq('tenant_id', session.tenant_id)
    .eq('waba_id', wabaId)
    .order('created_at', { ascending: true });

  let { data, error } = await leer();
  // Con alguna en revisión, preguntarle a Meta: si la acaba de aprobar, aparece acá
  // sin tener que pasar antes por la pantalla de Plantillas.
  if ((data ?? []).some((t: any) => EN_REVISION.has(t.approval_status))) {
    await Promise.race([
      syncTemplateStatuses(session.tenant_id).catch(() => {}),
      new Promise((r) => setTimeout(r, SYNC_TIMEOUT_MS)),
    ]);
    ({ data, error } = await leer());
  }
  if (error) return new NextResponse(error.message, { status: 500 });

  const templates: ChatTemplate[] = (data ?? [])
    .filter((t: any) => t.approval_status === APPROVED)
    .map((t: any) => ({
      id: t.id, name: t.name, language: t.language || 'es', body: t.body ?? '',
      sendable: isChatSendable(t.body ?? ''),
    }));
  return NextResponse.json({ templates });
}

// POST — envía una plantilla al contacto. Body: { contactId, templateId }.
// {{1}} = nombre del contacto.
export async function POST(request: Request) {
  const session = await getSessionAgent();
  if (!session) return new NextResponse('No autenticado', { status: 401 });

  const body       = await request.json().catch(() => null);
  const contactId  = body?.contactId as string | undefined;
  const templateId = body?.templateId as string | undefined;
  if (!contactId) return new NextResponse('Falta contactId', { status: 400 });
  // Una pestaña abierta antes de este cambio manda templateName.
  if (!templateId) return new NextResponse('Recargá la página para ver las plantillas de esta línea.', { status: 400 });

  // Acceso por tenant (igual que el resto de /api/messages).
  const { data: contact } = await supabaseAdmin
    .from('contacts')
    .select('id, phone, name, casino_username, whatsapp_number_id')
    .eq('id', contactId)
    .eq('tenant_id', session.tenant_id)
    .maybeSingle();
  if (!contact) return new NextResponse('Sin acceso a este contacto', { status: 403 });
  if (contact.phone === null) return new NextResponse(TELEGRAM_NO_TEMPLATES, { status: 409 });

  const { data: tpl } = await supabaseAdmin
    .from('whatsapp_templates')
    .select('id, name, language, body, buttons, waba_id, approval_status')
    .eq('id', templateId)
    .eq('tenant_id', session.tenant_id)
    .maybeSingle();
  if (!tpl) return new NextResponse('Plantilla no encontrada', { status: 404 });

  // El contacto pudo cambiar de línea, o la plantilla de estado, con el modal abierto.
  const wabaId = await wabaDelContacto(session.tenant_id, contact.whatsapp_number_id);
  if (!wabaId || tpl.waba_id !== wabaId) {
    return new NextResponse('Esa plantilla es de otra línea. Cerrá y volvé a abrir la lista.', { status: 409 });
  }
  if (tpl.approval_status !== APPROVED) {
    return new NextResponse('Esa plantilla no está aprobada por Meta.', { status: 409 });
  }
  const tplBody = tpl.body ?? '';
  if (!isChatSendable(tplBody)) {
    return new NextResponse('Esa plantilla pide más datos que el nombre: mandala desde Campañas.', { status: 409 });
  }

  const nombre   = (contact.name ?? '').trim() || (contact.casino_username ?? '').trim() || contact.phone;
  const vars     = templatePlaceholders(tplBody).map(() => nombre);
  const buttons: string[] = Array.isArray(tpl.buttons) ? tpl.buttons : [];

  let failureReason: string | null = null;
  // El wamid es la ÚNICA clave con la que processStatus (el webhook de status)
  // matchea la fila para pasarla a entregado/leído. Sin guardarlo, la plantilla
  // se queda en un solo tilde para siempre — el mismo bug que tenían las
  // imágenes y los audios (ver commit df1c72d).
  let wamid: string | null = null;
  try {
    wamid = await sendWhatsAppTemplate(
      contact.phone, tpl.name, tpl.language || 'es', vars, undefined,
      session.tenant_id, contact.whatsapp_number_id, buttons,
    );
  } catch (err: any) {
    failureReason =
      err?.response?.data?.error?.message ||
      err?.message ||
      'WhatsApp rechazó la plantilla';
    console.error('[messages/template] Falló envío de plantilla:', failureReason);
  }

  // Guardamos en el chat el texto real enviado (placeholder ya resuelto).
  const { data: inserted, error } = await insertMessage({
    contact_id: contactId,
    role:       'human',
    content:    renderWithName(tplBody, nombre),
    agent_id:   session.sub,
    agent_name: session.name,
    tenant_id:  session.tenant_id,
    status:     failureReason ? 'failed' : 'sent',
    whatsapp_message_id: wamid,
  });

  if (error) return new NextResponse(error.message, { status: 500 });

  return NextResponse.json(failureReason ? { ...inserted, error: failureReason } : inserted);
}
