// Reglas de "Adjuntar" en el chat. Las usan el navegador (avisa antes de subir)
// y el servidor (que es el que decide).

export const MAX_FILE_MB = 20;
export const MAX_FILE_CAPTION = 1024; // tope de WhatsApp y de Telegram

// Lo único que WhatsApp acepta como documento. Telegram acepta cualquier archivo.
const WHATSAPP_MIME: Record<string, string> = {
  pdf:  'application/pdf',
  doc:  'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls:  'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt:  'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  txt:  'text/plain',
  csv:  'text/plain', // como text/csv WhatsApp lo rechaza
};
export const WHATSAPP_ACCEPT = `${Object.keys(WHATSAPP_MIME).map((e) => `.${e}`).join(',')},image/*`;

// ¿Sale como foto o como documento? WhatsApp no acepta imágenes como documento: van
// todas como foto. En Telegram las que no muestra como foto (gif, heic, svg…) van como
// documento, que siempre llega.
export function goesAsPhoto(mime: string, isTelegram: boolean): boolean {
  return isTelegram ? /^image\/(jpeg|png|webp)$/.test(mime) : mime.startsWith('image/');
}

function extOf(filename: string): string {
  return filename.match(/\.([a-z0-9]{1,10})$/i)?.[1].toLowerCase() ?? '';
}

// Tipo con el que se guarda y se manda. Sale de la extensión: el que informa el
// navegador cambia según el sistema operativo.
export function fileType(filename: string): { ext: string; mime: string } {
  const ext = extOf(filename);
  return { ext: ext || 'bin', mime: WHATSAPP_MIME[ext] ?? 'application/octet-stream' };
}

// null = se puede mandar; si no, el motivo para mostrar.
export function fileProblem(filename: string, size: number, isTelegram: boolean): string | null {
  if (!size) return 'El archivo está vacío.';
  if (size > MAX_FILE_MB * 1024 * 1024) return `El archivo pesa ${(size / 1024 / 1024).toFixed(1)} MB y el máximo es ${MAX_FILE_MB} MB.`;
  if (!isTelegram && !WHATSAPP_MIME[extOf(filename)]) {
    return 'WhatsApp solo acepta fotos, PDF, Word, Excel, PowerPoint y texto (txt o csv).';
  }
  return null;
}
