import { NextRequest, NextResponse } from 'next/server';
import { supabaseAdmin } from '@/lib/db';
import { getSessionAgent } from '@/lib/current-agent';
import { sendWhatsAppDocument } from '@/lib/meta/client';
import { motivoDeFallo } from '@/lib/meta-error';
import { insertMessage } from '@/lib/messages';
import { sendTelegramMedia } from '@/lib/telegram/send';
import { ChannelError, resolveReplyAccount } from '@/lib/channels';
import { logAudioFailure, type AudioFailure } from '@/lib/audio/failures';
import { fileProblem, fileType, MAX_FILE_CAPTION } from '@/lib/chat-files';

export const maxDuration = 60;

// Paso 2 de "Adjuntar": manda por WhatsApp o Telegram un archivo que el
// navegador ya subió a Storage (ver ./upload).
export async function POST(req: NextRequest) {
  try {
    const session = await getSessionAgent();
    if (!session) return NextResponse.json({ error: 'No autenticado' }, { status: 401 });
    const tenantId = session.tenant_id;

    const body = await req.json().catch(() => ({}));
    const { contactId, path } = body;
    const filename = typeof body.filename === 'string' ? body.filename.trim().slice(-200) : '';
    const caption  = typeof body.caption === 'string' ? body.caption.trim() : '';
    // Solo archivos de ESTE contacto, con la ruta que armó el paso 1.
    const prefix = `operator-files/${contactId}/`;
    if (typeof contactId !== 'string' || typeof path !== 'string' || !filename
      || !path.startsWith(prefix) || !/^[a-f0-9-]{36}\.[a-z0-9]{1,10}$/.test(path.slice(prefix.length))) {
      return NextResponse.json({ error: 'Faltan datos del archivo. Volvé a adjuntarlo.' }, { status: 400 });
    }
    if (caption.length > MAX_FILE_CAPTION) {
      return NextResponse.json({ error: `El texto junto a un archivo puede tener hasta ${MAX_FILE_CAPTION} caracteres. Mandalo aparte.` }, { status: 400 });
    }

    const { data: contact, error: contactError } = await supabaseAdmin
      .from('contacts').select('id, phone, whatsapp_number_id, telegram_chat_id').eq('id', contactId).eq('tenant_id', tenantId).maybeSingle();
    if (contactError) return NextResponse.json({ error: 'No se pudo leer el contacto en la base. Reintentá.' }, { status: 500 });
    if (!contact) return NextResponse.json({ error: 'Contacto no encontrado.' }, { status: 404 });
    const accountId = await resolveReplyAccount(tenantId, contact, body.via); // null = WhatsApp

    // Se baja también para WhatsApp: confirma que la subida terminó y cuánto pesa de verdad.
    const storage = supabaseAdmin.storage.from('comprobantes');
    const { data: blob, error: downloadError } = await storage.download(path);
    if (downloadError || !blob) {
      console.error('[messages/file] No se pudo leer lo subido:', downloadError?.message);
      return NextResponse.json({ error: 'El archivo no terminó de subir. Volvé a adjuntarlo.' }, { status: 400 });
    }
    const problem = fileProblem(filename, blob.size, !!accountId);
    if (problem) return NextResponse.json({ error: problem }, { status: 400 });

    const { mime } = fileType(filename);
    const url = storage.getPublicUrl(path).data.publicUrl;
    const content = { _type: 'document', url, filename, mime, caption };
    const logFailure = (f: Pick<AudioFailure, 'stage' | 'channel' | 'error_code' | 'http_status' | 'error_message'>) => logAudioFailure({
      tenant_id: tenantId, contact_id: contactId, agent_id: session.sub, agent_name: session.name,
      media_type: 'document', mime, size_bytes: blob.size, user_agent: req.headers.get('user-agent'), ...f,
    });

    if (accountId) {
      const { saved, unsaved, failure } = await sendTelegramMedia({
        session, contactId, accountId, type: 'document', content,
        payload: { document: Buffer.from(await blob.arrayBuffer()), filename, mime, caption },
      });
      if (unsaved || failure) {
        await logFailure({ channel: 'telegram', stage: unsaved ? 'guardado' : 'envio_telegram', error_message: unsaved ?? failure });
      }
      if (unsaved) return NextResponse.json({ error: 'No se pudo guardar el archivo y no se envió. Reintentá.' }, { status: 500 });
      return NextResponse.json(failure ? { ...saved, error: `No se pudo enviar el archivo. ${failure}` } : saved, { status: failure ? 207 : 201 });
    }

    // El wamid se guarda en la fila: sin él, los tildes no avanzan (ver messages/image).
    let wamid: string | null = null;
    let failure: { error_code: number | null; error_title: string | null; error_message: string } | null = null;
    try {
      wamid = await sendWhatsAppDocument(contact.phone, { url, filename, caption }, tenantId, contact.whatsapp_number_id);
    } catch (err: any) {
      const meta = err?.response?.data?.error;
      failure = {
        error_code: Number.isInteger(meta?.code) ? meta.code : null,
        error_title: meta?.type ?? null,
        error_message: meta?.error_data?.details ?? meta?.message ?? err?.message ?? 'Error desconocido',
      };
      await logFailure({ stage: 'envio_meta', http_status: err?.response?.status ?? null, error_code: failure.error_code, error_message: failure.error_message });
    }

    const { data: saved, error: dbError } = await insertMessage({
      contact_id: contactId, role: 'human', content: JSON.stringify(content), status: failure ? 'failed' : 'sent', tenant_id: tenantId,
      whatsapp_message_id: wamid,
      ...(failure ?? {}),
    });
    if (dbError) {
      await logFailure({ stage: 'guardado', error_message: dbError.message });
      return NextResponse.json({ error: failure
        ? 'WhatsApp rechazó el archivo y además no se pudo guardar en el chat.'
        : 'El archivo se envió por WhatsApp, pero no se pudo guardar en el chat. No lo reenvíes.' }, { status: 500 });
    }
    if (failure) {
      const reason = motivoDeFallo(failure.error_code, failure.error_title, failure.error_message);
      return NextResponse.json({ ...saved, error: `No se pudo enviar el archivo. ${reason ?? ''}`.trim() }, { status: 207 });
    }
    return NextResponse.json(saved, { status: 201 });
  } catch (err) {
    if (err instanceof ChannelError) return NextResponse.json({ error: err.message }, { status: 409 });
    console.error('[messages/file POST] Error inesperado:', err);
    return NextResponse.json({ error: 'Error interno enviando el archivo. Fijate si aparece en el chat antes de reintentar.' }, { status: 500 });
  }
}
