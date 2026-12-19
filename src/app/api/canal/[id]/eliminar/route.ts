import { NextResponse } from 'next/server';
import { supabaseAdmin } from '@/lib/db';
import { logActivity, ACTIVITY } from '@/lib/activity-log';
import { callTelegram, TelegramApiError } from '@/lib/telegram/client';
import { channelReason, channelToken, isUncertain, requireChannelStaff, tenantChannels } from '@/lib/telegram/channel';
import { POST_COLS, type PostRow } from '@/lib/telegram/channel-publish';
import { fail, isDeletable } from '@/lib/telegram/channel-view';

// Elimina una publicación: { onlyHistory? } → { result }
//   'telegram'     se borró del canal y del historial
//   'ya_no_estaba' ya la habían borrado en Telegram: se sacó del historial
//   'historial'    se sacó solo del historial (no salió, o lo pidieron así)
// Si Telegram no deja borrarla: 409 con { error, onlyHistory: true } y no se toca nada.
//
// La fila no se borra: queda guardado quién la eliminó y cuándo.

type Ctx = { params: Promise<{ id: string }> };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const TWO_DAYS_MS = 48 * 60 * 60_000;

function refusal(err: TelegramApiError, row: PostRow): string {
  if (!/can't be deleted|not enough rights|administrator rights|ADMIN_REQUIRED|DELETE_FORBIDDEN/i.test(err.message)) return channelReason(err);
  return Date.now() - new Date(row.published_at ?? row.created_at).getTime() > TWO_DAYS_MS
    ? 'Telegram no deja que el bot la borre porque tiene más de 48 horas. Se puede borrar a mano desde el canal.'
    : 'Telegram no deja que el bot la borre: le falta permiso en el canal. Se puede borrar a mano desde el canal.';
}

export async function POST(request: Request, { params }: Ctx) {
  const access = await requireChannelStaff();
  if ('denied' in access) return access.denied;
  const { session, config } = access;
  const { id } = await params;
  if (!UUID.test(id)) return fail('No encontrada', 404);
  const onlyHistory = (await request.json().catch(() => null))?.onlyHistory === true;

  try {
    const { data, error } = await supabaseAdmin
      .from('telegram_channel_posts').select(`${POST_COLS}, deleted_at`).eq('id', id).eq('tenant_id', session.tenant_id).maybeSingle();
    if (error) throw new Error(error.message);
    if (!data) return fail('No encontrada', 404);
    if (data.deleted_at) return NextResponse.json({ result: 'historial' }); // ya la eliminaron: doble clic u otra persona
    const row = data as PostRow;
    if (!isDeletable(row)) return fail('Todavía está programada o saliendo. Si no la querés, cancelala en Programadas.', 409);

    // El canal donde SALIÓ, aunque ahora haya otro conectado.
    const channel = (await tenantChannels(session.tenant_id)).find((c) => c.id === row.channel_id);
    let result = 'historial';
    if (row.telegram_message_id && !onlyHistory) {
      if (!channel) throw new Error(`post=${id} sin canal`);
      let token: string;
      try { token = channelToken(config); } catch (err) { return NextResponse.json({ error: (err as Error).message, onlyHistory: true }, { status: 409 }); }
      try {
        await callTelegram(token, 'deleteMessage', { chat_id: channel.chat_id, message_id: row.telegram_message_id });
        result = 'telegram';
      } catch (err) {
        if (!(err instanceof TelegramApiError)) throw err;
        if (/message to delete not found|MESSAGE_ID_INVALID/i.test(err.message)) result = 'ya_no_estaba';
        else {
          console.error(`[canal] No se pudo borrar post=${id}: ${err.message}`);
          // Sin respuesta o "esperá": se reintenta. Repetir es seguro: si ya se borró, dice que no está.
          const retry = isUncertain(err) || err.code === 429;
          return NextResponse.json({ error: refusal(err, row), onlyHistory: !retry }, { status: retry ? 502 : 409 });
        }
      }
    }

    const { error: saveErr } = await supabaseAdmin.from('telegram_channel_posts')
      .update({ deleted_at: new Date().toISOString(), deleted_by: session.sub, deleted_by_name: session.name })
      .eq('id', id).eq('tenant_id', session.tenant_id).is('deleted_at', null);
    if (saveErr) {
      console.error(`[canal] No se pudo sacar del historial post=${id}:`, saveErr.message);
      return fail(`${result === 'telegram' ? 'Se borró del canal, pero no' : 'No'} se pudo sacar del historial. Tocá Eliminar de nuevo.`, 500);
    }
    await logActivity({
      session, action: ACTIVITY.CHANNEL_POST, objectType: 'telegram_channel_post', objectId: id,
      details: { estado: 'eliminada', donde: result, canal: channel?.title ?? null },
    });
    return NextResponse.json({ result });
  } catch (err) {
    console.error('[canal]', (err as Error).message);
    return fail('No se pudo eliminar. Probá de nuevo.', 500);
  }
}
