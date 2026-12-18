// Reporte de fallas de audio que el servidor no puede ver (micrófono, red,
// timeout, respuesta cortada por Vercel). Si la falla fue por falta de conexión el
// reporte tampoco saldría, así que se encola en localStorage y se reintenta.

export type ClientAudioFailure = {
  contactId: string;
  stage: 'grabacion' | 'red' | 'respuesta';
  message: string;
  channel?: 'telegram';
  httpStatus?: number;
  mime?: string;
  size?: number;
};

type Queued = ClientAudioFailure & { occurredAt: string };

const KEY = 'iris:audio-failures';
const MAX = 20;
let flushing = false;

function read(): Queued[] {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? '[]');
    return Array.isArray(v) ? v : [];
  } catch { return []; }
}

function write(items: Queued[]) {
  try { localStorage.setItem(KEY, JSON.stringify(items.slice(-MAX))); } catch { /* sin storage */ }
}

export function reportAudioFailure(f: ClientAudioFailure) {
  write([...read(), { ...f, occurredAt: new Date().toISOString() }]);
  void flushAudioFailures();
}

export async function flushAudioFailures() {
  if (flushing) return;
  flushing = true;
  try {
    for (let item = read()[0]; item; item = read()[0]) {
      const res = await fetch('/api/messages/audio/failure', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(item),
      });
      // 401 / 5xx: queda en la cola para más tarde. Otro 4xx no se arregla
      // reintentando (p. ej. contacto de otra cuenta): se descarta.
      if (res.status === 401 || res.status >= 500) break;
      write(read().slice(1));
    }
  } catch { /* sin red: queda en la cola */ } finally {
    flushing = false;
  }
}
