import { randomUUID } from 'crypto';
import { NextResponse } from 'next/server';
import { supabaseAdmin } from '@/lib/db';
import { CHANNEL_BUCKET, requireChannelStaff } from '@/lib/telegram/channel';
import { PHOTO_TYPES, photoProblem } from '@/lib/telegram/channel-post';

// Permiso para subir UNA foto directo a Storage (Vercel corta los pedidos de más de 4,5 MB).
export async function POST(request: Request) {
  const access = await requireChannelStaff();
  if ('denied' in access) return access.denied;

  const body = await request.json().catch(() => null);
  const type = String(body?.type ?? '');
  const problem = photoProblem(type, Number(body?.size));
  if (problem) return NextResponse.json({ error: problem }, { status: 400 });

  const path = `${access.session.tenant_id}/${randomUUID()}.${PHOTO_TYPES[type]}`;
  const { data, error } = await supabaseAdmin.storage.from(CHANNEL_BUCKET).createSignedUploadUrl(path);
  if (error || !data) {
    console.error('[canal] No se pudo firmar la subida:', error?.message);
    return NextResponse.json({ error: 'No se pudo preparar la subida de la foto. Probá de nuevo.' }, { status: 500 });
  }
  return NextResponse.json({ path, token: data.token });
}
