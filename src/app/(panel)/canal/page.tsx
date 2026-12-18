export const dynamic = 'force-dynamic';

import { notFound } from 'next/navigation';
import { SectionCard } from '@/components/ui/SectionCard';
import CanalClient from '@/components/CanalClient';
import { getSessionAgent } from '@/lib/current-agent';
import { channelStaff } from '@/lib/telegram/channel';

export default async function CanalPage() {
  if (!(await channelStaff(await getSessionAgent()))) notFound();

  return (
    <SectionCard title="Canal" description="Publicaciones en el canal de promos de Telegram.">
      <CanalClient />
    </SectionCard>
  );
}
