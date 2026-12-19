// Espacios que ocupan la barra de estado, la de navegación y el notch. Los valores son
// las variables --sat/--sar/--sab/--sal de globals.css: valen 0 donde no hay nada que
// esquivar, así que ahí todo se ve igual que sin ellas.

// Padding de una ventana emergente (y, x en px) sin quedar debajo de las barras.
export const safePad = (y: number, x = y, bottom = y) =>
  `calc(${y}px + var(--sat)) calc(${x}px + var(--sar)) calc(${bottom}px + var(--sab)) calc(${x}px + var(--sal))`;

// Lo mismo en números, para lo que se posiciona por código.
export function safeInsets(): { top: number; right: number; bottom: number } {
  const css = getComputedStyle(document.documentElement);
  const px = (name: string) => parseFloat(css.getPropertyValue(name)) || 0;
  return { top: px('--sat'), right: px('--sar'), bottom: px('--sab') };
}
