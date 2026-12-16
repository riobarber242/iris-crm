// Plantillas que se pueden mandar desde el chat (reabrir la ventana de 24 h).
// Data pura, sin imports de servidor: lo usan el modal y la API.

export type ChatTemplate = {
  id:       string;
  name:     string;
  language: string;
  body:     string;
  // false = el cuerpo pide datos además del nombre, y el modal no los puede cargar
  // (en Campañas sí se escriben).
  sendable: boolean;
};

// Variables distintas del cuerpo, en orden: "{{1}} … {{2}}" → ['1', '2'].
export function templatePlaceholders(body: string): string[] {
  return [...new Set([...body.matchAll(/\{\{\s*([^{}]+?)\s*\}\}/g)].map((m) => m[1]))];
}

// Desde el chat solo sabemos completar {{1}} = nombre del contacto.
export function isChatSendable(body: string): boolean {
  return templatePlaceholders(body).every((p) => p === '1');
}

export function renderWithName(body: string, nombre: string): string {
  return body.replace(/\{\{\s*1\s*\}\}/g, () => nombre);
}
