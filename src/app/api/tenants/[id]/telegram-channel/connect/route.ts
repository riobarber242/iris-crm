import { NextResponse } from 'next/server';
import { supabaseAdmin } from '@/lib/db';
import { logActivity, ACTIVITY } from '@/lib/activity-log';
import { inspectChannel, requireChannelAdmin } from '@/lib/telegram/channel';
import { warnChannelChanged } from '@/lib/telegram/channel-publish';

// Conecta un canal (o cambia el que había): { chat_id, title }. `title` es el nombre que se
// mostró al confirmar. Se vuelve a preguntar todo a Telegram: nada de lo que mande la
// pantalla se guarda sin comprobar.
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const fail = (error: string, status: number) => NextResponse.json({ error }, { status });
  const { id: tenantId } = await params;
  const access = await requireChannelAdmin(tenantId);
  if ('denied' in access) return access.denied;

  const body = await request.json().catch(() => null);
  const chatId = body?.chat_id;
  if (!Number.isSafeInteger(chatId) || chatId >= 0) return fail('Falta elegir el canal.', 400);

  try {
    const info = await inspectChannel(access.config, chatId);
    if (info.title !== body.title) return fail(`El canal ahora se llama "${info.title}". Buscalo de nuevo y confirmá.`, 409);

    const { data, error } = await supabaseAdmin.rpc('fn_set_telegram_channel', {
      p_tenant_id: tenantId, p_chat_id: info.chat_id, p_title: info.title, p_username: info.username,
      p_actor_id: access.session.sub, p_actor_name: access.session.name,
    });
    if (error) return fail(`No se pudo guardar el canal: ${error.message}`, 500);
    if (!data?.ok) return fail(data?.error ?? 'No se pudo conectar el canal.', 409);

    await logActivity({
      session: access.session, tenantId, action: ACTIVITY.CHANNEL_CONFIGURED,
      objectType: 'telegram_channel', objectId: data.channel_id, details: { canal: info.title },
    });
    await warnChannelChanged(tenantId, { id: data.channel_id, title: info.title });
    return NextResponse.json({ channel: { chat_id: info.chat_id, title: info.title, username: info.username } });
  } catch (err) {
    return fail((err as Error).message, 409);
  }
}
