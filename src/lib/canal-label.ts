// Origen de una carga en pantalla: "Telegram · Iris Club", "WhatsApp" o "Sin dato".
export function canalLabel(canal: string | null | undefined, cuenta: string | null | undefined): string {
  const nombre = canal === 'telegram' ? 'Telegram' : canal === 'whatsapp' ? 'WhatsApp' : null;
  if (!nombre) return 'Sin dato';
  return cuenta ? `${nombre} · ${cuenta}` : nombre;
}
