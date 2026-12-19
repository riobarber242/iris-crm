import { NextResponse } from 'next/server';
import { callTelegram, TelegramApiError } from '@/lib/telegram/client';
import { countScheduled } from '@/lib/telegram/channel-publish';
import { channelReason, channelToken, inspectChannel, requireChannelAdmin, tenantChannels, type ChannelInfo } from '@/lib/telegram/channel';

type Candidate = { title: string; addedBy: string | null };

// Busca a qué canales se puede conectar. No conecta nada.
//   { username } → ese canal público.
//   {}           → los canales donde agregaron al bot en las últimas 24 h (públicos o
//                  privados) más los que este cliente ya usó.
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const fail = (error: string, status: number) => NextResponse.json({ error }, { status });
  const { id: tenantId } = await params;
  const access = await requireChannelAdmin(tenantId);
  if ('denied' in access) return access.denied;
  const { config } = access;

  const typed = String((await request.json().catch(() => null))?.username ?? '').trim();
  try {
    if (typed) {
      const name = typed.match(/^(?:https?:\/\/)?(?:t\.me\/|@)?([A-Za-z][A-Za-z0-9_]{3,31})\/?$/)?.[1];
      if (!name) return fail('Escribí el @nombre del canal. Si es privado, usá "Buscar canales".', 400);
      return NextResponse.json({ channels: [{ ...(await inspectChannel(config, `@${name}`)), added_by: null }], problems: [], scheduled: await countScheduled(tenantId) });
    }

    // Los últimos 100 avisos. Telegram los guarda 24 h y leerlos así no los gasta.
    const updates = await callTelegram<any[]>(channelToken(config), 'getUpdates', {
      offset: -100, limit: 100, timeout: 0, allowed_updates: ['my_chat_member'],
    });
    const candidates = new Map<number, Candidate>(
      (await tenantChannels(tenantId)).map((c) => [Number(c.chat_id), { title: c.title, addedBy: null }]),
    );
    for (const { my_chat_member: m } of updates) {
      if (m?.chat?.type !== 'channel') continue;
      candidates.delete(m.chat.id); // vale el último aviso de cada canal
      if (m.new_chat_member?.status !== 'administrator') continue;
      const addedBy = [m.from?.first_name, m.from?.last_name].filter(Boolean).join(' ') || null;
      candidates.set(m.chat.id, { title: m.chat.title ?? 'Canal', addedBy });
    }

    const channels: (ChannelInfo & { added_by: string | null })[] = [];
    const problems: { title: string; error: string }[] = [];
    await Promise.all([...candidates].slice(-20).map(async ([chatId, c]) => {
      try {
        channels.push({ ...(await inspectChannel(config, chatId)), added_by: c.addedBy });
      } catch (err) {
        problems.push({ title: c.title, error: (err as Error).message });
      }
    }));
    return NextResponse.json({ channels, problems, scheduled: await countScheduled(tenantId) });
  } catch (err) {
    return fail(err instanceof TelegramApiError ? channelReason(err) : (err as Error).message, 409);
  }
}
