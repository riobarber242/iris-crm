import { randomUUID } from 'crypto';
import { NextRequest, NextResponse } from 'next/server';
import { supabaseAdmin } from '@/lib/db';
import { getSessionAgent } from '@/lib/current-agent';
import { fileProblem, fileType } from '@/lib/chat-files';
import { ChannelError, resolveReplyAccount } from '@/lib/channels';

// Paso 1 de "Adjuntar": da permiso para subir UN archivo directo a Storage.
// No pasa por acá porque Vercel corta los pedidos de más de 4,5 MB.
export async function POST(req: NextRequest) {
  const session = await getSessionAgent();
  if (!session) return NextResponse.json({ error: 'No autenticado' }, { status: 401 });

  const { contactId, filename, size, via } = await req.json().catch(() => ({}));
  if (typeof contactId !== 'string' || typeof filename !== 'string' || typeof size !== 'number') {
    return NextResponse.json({ error: 'Faltan datos del archivo.' }, { status: 400 });
  }

  const { data: contact, error } = await supabaseAdmin
    .from('contacts').select('id, phone, whatsapp_number_id, telegram_chat_id').eq('id', contactId).eq('tenant_id', session.tenant_id).maybeSingle();
  if (error) return NextResponse.json({ error: 'No se pudo leer el contacto en la base. Reintentá.' }, { status: 500 });
  if (!contact) return NextResponse.json({ error: 'Contacto no encontrado.' }, { status: 404 });

  let accountId: string | null; // null = WhatsApp
  try {
    accountId = await resolveReplyAccount(session.tenant_id, contact, via);
  } catch (err) {
    if (err instanceof ChannelError) return NextResponse.json({ error: err.message }, { status: 409 });
    console.error('[messages/file] No se pudo elegir el canal:', (err as Error).message);
    return NextResponse.json({ error: 'No se pudo leer el contacto en la base. Reintentá.' }, { status: 500 });
  }

  const problem = fileProblem(filename, size, !!accountId);
  if (problem) return NextResponse.json({ error: problem }, { status: 400 });

  const { ext, mime } = fileType(filename);
  const path = `operator-files/${contactId}/${randomUUID()}.${ext}`;
  const { data, error: signError } = await supabaseAdmin.storage.from('comprobantes').createSignedUploadUrl(path);
  if (signError || !data) {
    console.error('[messages/file] No se pudo firmar la subida:', signError?.message);
    return NextResponse.json({ error: 'No se pudo preparar la subida del archivo. Reintentá.' }, { status: 500 });
  }
  return NextResponse.json({ path, token: data.token, mime });
}
