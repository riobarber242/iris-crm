import { supabaseAdmin } from '@/lib/db';

export type AudioFailureStage =
  | 'grabacion' | 'red' | 'respuesta'                                             // navegador
  | 'datos' | 'conversion' | 'subida' | 'envio_meta' | 'guardado' | 'interno'     // servidor
  | 'rechazo_meta'                                                                // webhook
  | 'envio_telegram' | 'descarga';                                                // Telegram

export type AudioFailure = {
  tenant_id: string;
  stage: AudioFailureStage;
  // Solo los manda Telegram (que también registra fotos, videos y documentos). Los de
  // WhatsApp los completa la base: 'whatsapp' y 'audio'.
  channel?: 'telegram';
  media_type?: 'image' | 'audio' | 'video' | 'document';
  contact_id?: string | null;
  agent_id?: string | null;
  agent_name?: string | null;
  error_code?: number | null;
  http_status?: number | null;
  error_message?: string | null;
  mime?: string | null;
  size_bytes?: number | null;
  user_agent?: string | null;
  whatsapp_message_id?: string | null;
  occurred_at?: string;
};

// Guarda una falla de envío de audio (ver supabase-audio-send-failures.sql y, por el
// canal, supabase-telegram-media.sql).
// NUNCA lanza: si la tabla no está migrada o la base falla, solo avisa en el log.
// Devuelve si quedó registrada.
export async function logAudioFailure(f: AudioFailure): Promise<boolean> {
  try {
    const { error } = await supabaseAdmin.from('audio_send_failures').insert({
      ...f,
      error_message: f.error_message?.slice(0, 1000) ?? null,
      user_agent: f.user_agent?.slice(0, 400) ?? null,
    });
    // 23505 = Meta reenvió el mismo rechazo: ya estaba registrado.
    if (error && error.code !== '23505') {
      console.warn('[audio-failures] no se pudo registrar:', error.message);
      return false;
    }
    return true;
  } catch (err: any) {
    console.warn('[audio-failures] no se pudo registrar:', err?.message ?? err);
    return false;
  }
}
