import { NextResponse } from 'next/server';
import { supabaseAdmin } from '@/lib/db';
import { CHANNEL_BUCKET, type Channel } from './channel';
import { buttonLink, canReschedule, postProblem } from './channel-post';
import { UNCERTAIN, type PostRow } from './channel-publish';

// Lo que comparten las rutas de /api/canal: leer lo que manda la pantalla y armar la respuesta.

const STUCK_MS = 2 * 60_000; // más de lo que tarda un envío: nadie la está mandando

export const fail = (error: string, status: number) => NextResponse.json({ error }, { status });

type Draft = Pick<PostRow, 'text' | 'photo_path' | 'button_text' | 'button_url'>;

// `current`: la foto que ya tenía, al editar. Queda si la pantalla no manda photoPath.
export function readDraft(body: any, tenantId: string, current: string | null): Draft | { problem: string } {
  const str = (v: unknown) => (typeof v === 'string' ? v.replace(/\u0000/g, '') : '');
  const photo_path = body?.photoPath === undefined ? current : str(body.photoPath) || null;
  const text = str(body?.text).trim();
  const button = str(body?.buttonText).trim();
  const buttonUrl = str(body?.buttonUrl);
  const problem = postProblem({ text, hasPhoto: !!photo_path, buttonText: button, buttonUrl });
  if (problem) return { problem };
  // Solo fotos subidas por este mismo cliente.
  if (photo_path && !(photo_path.startsWith(`${tenantId}/`) && /^[0-9a-f-]{36}\.(jpg|png|webp)$/.test(photo_path.slice(tenantId.length + 1)))) {
    return { problem: 'Esa foto no es válida. Elegila de nuevo.' };
  }
  return { text, photo_path, button_text: button || null, button_url: button ? buttonLink(buttonUrl) : null };
}

// Se cortó a mitad de camino: no se sabe si salió.
const isStuck = (row: PostRow) => row.status === 'enviando' && Date.now() - new Date(row.started_at ?? row.created_at).getTime() > STUCK_MS;

// Lo programado se cancela, no se elimina; y lo que está saliendo se deja terminar.
export const isDeletable = (row: PostRow) => row.status !== 'programada' && (row.status !== 'enviando' || isStuck(row));

export function toView(row: PostRow, channels: Channel[], photos: Map<string, string>) {
  const channel = channels.find((c) => c.id === row.channel_id);
  const stuck = isStuck(row);
  const place = channel && (channel.username ?? `c/${String(channel.chat_id).replace(/^-100/, '')}`);
  return {
    id: row.id, text: row.text, button_text: row.button_text, button_url: row.button_url,
    has_photo: !!row.photo_path, photo_url: row.photo_path ? photos.get(row.photo_path) ?? null : null,
    status: stuck ? 'a_revisar' : row.status, error: stuck ? UNCERTAIN : row.error,
    at: row.scheduled_at ? row.published_at ?? row.updated_at : row.created_at,
    by: row.created_by_name, edited_by: row.updated_by !== row.created_by ? row.updated_by_name : null,
    channel: channel?.title ?? 'Canal', channel_removed: !!channel?.removed_at,
    scheduled_at: row.scheduled_at, version: row.updated_at, editable: canReschedule(row),
    deletable: isDeletable(row), in_channel: !!row.telegram_message_id,
    link: row.telegram_message_id && place ? `https://t.me/${place}/${row.telegram_message_id}` : null,
  };
}

export async function signedPhotos(rows: PostRow[]): Promise<Map<string, string>> {
  const paths = [...new Set(rows.flatMap((r) => r.photo_path ?? []))];
  if (!paths.length) return new Map();
  const { data, error } = await supabaseAdmin.storage.from(CHANNEL_BUCKET).createSignedUrls(paths, 3600);
  if (error) console.warn('[canal] No se pudieron firmar las fotos:', error.message);
  return new Map((data ?? []).flatMap((d: { path: string | null; signedUrl: string }) => (d.path && d.signedUrl ? [[d.path, d.signedUrl] as [string, string]] : [])));
}
