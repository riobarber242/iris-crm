import { NextResponse } from 'next/server';
import { supabaseAdmin } from '@/lib/db';
import { getSessionAgent } from '@/lib/current-agent';
import { contactChannels, tenantLines } from '@/lib/channels';

// GET /api/channels — números y cuentas del cliente (etiquetas y filtro de la bandeja).
// Con ?contactId= suma por dónde se le puede responder a ese contacto.
export async function GET(request: Request) {
  const session = await getSessionAgent();
  if (!session) return NextResponse.json({ error: 'No autenticado' }, { status: 401 });

  try {
    const lines = await tenantLines(session.tenant_id);
    const contactId = new URL(request.url).searchParams.get('contactId');
    if (!contactId) return NextResponse.json({ lines });

    const { data: contact, error } = await supabaseAdmin
      .from('contacts').select('id, phone, whatsapp_number_id, telegram_chat_id')
      .eq('id', contactId).eq('tenant_id', session.tenant_id).maybeSingle();
    if (error) throw new Error(error.message);
    if (!contact) return NextResponse.json({ error: 'Contacto no encontrado' }, { status: 404 });
    return NextResponse.json({ lines, options: await contactChannels(session.tenant_id, contact, lines) });
  } catch (err) {
    console.error('[channels]', (err as Error).message);
    return NextResponse.json({ error: 'No se pudieron leer los canales' }, { status: 500 });
  }
}
