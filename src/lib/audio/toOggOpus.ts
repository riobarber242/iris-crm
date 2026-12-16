import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ffmpegPath from 'ffmpeg-static';

// Menos que el timeout del navegador (30 s), para que el motivo llegue al chat.
const TIMEOUT_MS = 20_000;

// Recodifica cualquier audio (webm, mp4/m4a, mp3, ogg…) a OGG/Opus mono de 32 kbps,
// el formato de las notas de voz de WhatsApp.
//
// Antes solo se cambiaba el contenedor (-c:a copy). Eso fallaba con AAC/MP3, y con
// el Opus de 128 kbps de Chrome Meta rechazaba algunos audios con 131053 aunque el
// archivo fuera válido y otros idénticos pasaran.
export async function toOggOpus(input: Buffer): Promise<Buffer> {
  if (!ffmpegPath) throw new Error('[toOggOpus] ffmpeg-static no disponible');

  // Archivo y no stdin: los mp4/m4a suelen traer el índice (moov) al final y
  // ffmpeg necesita poder volver atrás para leerlos.
  const inputPath = join(tmpdir(), `iris-audio-${randomUUID()}`);
  try {
    await writeFile(inputPath, input);
    return await encode(ffmpegPath as unknown as string, inputPath);
  } finally {
    await unlink(inputPath).catch(() => {});
  }
}

function encode(bin: string, inputPath: string): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const proc = spawn(bin, [
      '-hide_banner', '-loglevel', 'error', '-nostdin',
      '-i', inputPath,
      '-map', '0:a:0', '-map_metadata', '-1',
      // Arranca en 0 y rellena los huecos que deja el reloj del grabador.
      '-af', 'aresample=async=1:first_pts=0',
      '-c:a', 'libopus', '-b:a', '32k', '-application', 'voip',
      '-ac', '1', '-ar', '48000',
      '-f', 'ogg', 'pipe:1',
    ], { stdio: ['ignore', 'pipe', 'pipe'] });

    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; proc.kill('SIGKILL'); }, TIMEOUT_MS);

    proc.stdout.on('data', (d) => out.push(d as Buffer));
    proc.stderr.on('data', (d) => err.push(d as Buffer));
    proc.on('error', (e) => { clearTimeout(timer); reject(e); });
    proc.on('close', (code) => {
      clearTimeout(timer);
      if (timedOut) reject(new Error(`[toOggOpus] ffmpeg superó ${TIMEOUT_MS / 1000} s`));
      else if (code === 0 && out.length > 0) resolve(Buffer.concat(out));
      else reject(new Error(`[toOggOpus] ffmpeg code=${code}: ${Buffer.concat(err).toString()}`));
    });
  });
}
