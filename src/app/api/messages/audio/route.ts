import { NextRequest, NextResponse } from 'next/server';
import { supabaseAdmin } from '@/lib/db';
import { getSessionAgent } from '@/lib/current-agent';
import { sendWhatsAppAudio } from '@/lib/meta/client';
import { motivoDeFallo } from '@/lib/meta-error';
import { toOggOpus } from '@/lib/audio/toOggOpus';
import { logAudioFailure, type AudioFailure, type AudioFailureStage } from '@/lib/audio/failures';
import { insertMessage } from '@/lib/messages';
import { sendTelegramMedia } from '@/lib/telegram/send';
import { ChannelError, resolveReplyAccount } from '@/lib/channels';

// Convertir y subir el archivo puede pasar el límite por defecto de la función.
export const maxDuration = 60;

export async function POST(req: NextRequest) {
  // Contexto de la falla: se va completando a medida que avanza el request.
  const ctx: Partial<AudioFailure> = { user_agent: req.headers.get('user-agent') };

  // Registra la falla y responde con el motivo que ve el operador. `detail` es el
  // error técnico: queda en la tabla y en el log, no en el chat.
  async function fail(stage: AudioFailureStage, status: number, message: string, detail?: unknown) {
    const technical = detail instanceof Error ? detail.message : detail ? String(detail) : message;
    console.error(`[messages/audio] falla en ${stage}:`, detail ?? message);
    if (ctx.tenant_id) {
      await logAudioFailure({ ...ctx, tenant_id: ctx.tenant_id, stage, http_status: status, error_message: technical });
    }
    return NextResponse.json({ error: message }, { status });
  }

  try {
    const session = await getSessionAgent();
    if (!session) return NextResponse.json({ error: 'No autenticado' }, { status: 401 });
    ctx.tenant_id = session.tenant_id;
    ctx.agent_id = session.sub;
    ctx.agent_name = session.name;

    const form = await req.formData();
    const file = form.get('file') as File | null;
    const contactId = form.get('contactId') as string | null;

    if (!file || !contactId) {
      return fail('datos', 400, 'No llegó el audio al servidor. Volvé a grabarlo.', 'file y contactId requeridos');
    }
    ctx.mime = file.type;
    ctx.size_bytes = file.size;

    const { data: contact, error: contactError } = await supabaseAdmin
      .from('contacts')
      .select('id, phone, whatsapp_number_id, telegram_chat_id')
      .eq('id', contactId)
      .eq('tenant_id', session.tenant_id)
      .maybeSingle();

    if (contactError) {
      return fail('interno', 500, 'No se pudo leer el contacto en la base. Reintentá.', contactError.message);
    }
    if (!contact) {
      return fail('datos', 404, 'Contacto no encontrado.', `Contacto no encontrado: ${contactId}`);
    }
    ctx.contact_id = contactId;
    const accountId = await resolveReplyAccount(session.tenant_id, contact, form.get('via')); // null = WhatsApp
    if (accountId) ctx.channel = 'telegram';

    const baseMime = file.type.split(';')[0].trim();
    const rawBuffer = Buffer.from(await file.arrayBuffer());

    // Siempre se recodifica a ogg/opus, también si ya viene en ogg (ver toOggOpus).
    // Si falla, se corta con error visible: mandar el original no se entrega.
    let audioBuffer: Buffer;
    try {
      audioBuffer = await toOggOpus(rawBuffer);
    } catch (err) {
      return fail('conversion', 500, `No se pudo convertir el audio a un formato compatible con ${accountId ? 'Telegram' : 'WhatsApp'} (${baseMime || 'formato desconocido'}).`, err);
    }

    const path = `operator-audio/${contactId}/${Date.now()}.ogg`;

    const { error: uploadError } = await supabaseAdmin.storage
      .from('comprobantes')
      .upload(path, audioBuffer, { contentType: 'audio/ogg', upsert: true });

    if (uploadError) {
      return fail('subida', 500, `No se pudo subir el audio al almacenamiento: ${uploadError.message}`, uploadError.message);
    }

    const publicUrl = `${process.env.NEXT_PUBLIC_SUPABASE_URL}/storage/v1/object/public/comprobantes/${path}`;
    const content = JSON.stringify({ _type: 'audio', url: publicUrl });

    if (accountId) {
      const { saved, unsaved, failure } = await sendTelegramMedia({
        session, contactId, accountId, type: 'audio', content: { _type: 'audio', url: publicUrl }, payload: { voice: audioBuffer },
      });
      if (unsaved) return fail('guardado', 500, 'No se pudo guardar el audio y no se envió. Reintentá.', unsaved);
      if (failure) {
        await logAudioFailure({ ...ctx, tenant_id: session.tenant_id, stage: 'envio_telegram', error_message: failure });
        return NextResponse.json({ ...saved, error: `No se pudo enviar el audio. ${failure}` }, { status: 207 });
      }
      return NextResponse.json(saved, { status: 201 });
    }

    // Igual que en imagen: sin el wamid guardado, processStatus no puede matchear
    // la fila y el audio se queda en un solo tilde aunque Meta lo entregue.
    let wamid: string | null = null;
    let sendFailure: { error_code: number | null; error_title: string | null; error_message: string } | null = null;
    try {
      wamid = await sendWhatsAppAudio(contact.phone, publicUrl, session.tenant_id, contact.whatsapp_number_id);
    } catch (err: any) {
      const meta = err?.response?.data?.error;
      sendFailure = {
        error_code: Number.isInteger(meta?.code) ? meta.code : null,
        error_title: meta?.type ?? null,
        error_message: meta?.error_data?.details ?? meta?.message ?? err?.message ?? 'Error desconocido',
      };
      await logAudioFailure({
        ...ctx, tenant_id: session.tenant_id, stage: 'envio_meta',
        http_status: err?.response?.status ?? null,
        error_code: sendFailure.error_code, error_message: sendFailure.error_message,
      });
    }

    const { data: saved, error: dbError } = await insertMessage({
      contact_id: contactId, role: 'human', content, status: sendFailure ? 'failed' : 'sent', tenant_id: session.tenant_id,
      whatsapp_message_id: wamid,
      ...(sendFailure ?? {}),
    });

    if (dbError) {
      // Ojo con el texto: si Meta lo aceptó, el cliente lo recibe igual y
      // reintentar lo duplicaría.
      return fail('guardado', 500, sendFailure
        ? 'WhatsApp rechazó el audio y además no se pudo guardar en el chat.'
        : 'El audio se envió por WhatsApp, pero no se pudo guardar en el chat. No lo reenvíes.', dbError.message);
    }

    if (sendFailure) {
      const reason = motivoDeFallo(sendFailure.error_code, sendFailure.error_title, sendFailure.error_message);
      return NextResponse.json({ ...saved, error: `No se pudo enviar el audio. ${reason ?? ''}`.trim() }, { status: 207 });
    }
    return NextResponse.json(saved, { status: 201 });
  } catch (err) {
    if (err instanceof ChannelError) return fail('datos', 409, err.message);
    return fail('interno', 500, 'Error interno enviando el audio.', err);
  }
}
