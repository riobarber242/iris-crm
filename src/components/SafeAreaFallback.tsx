'use client';

import { useEffect } from 'react';
import { safeInsets } from '@/lib/safe-area';

// Red de seguridad para Android con la app instalada: hay navegadores que dibujan la app
// debajo de las barras del celular pero informan que miden 0. Se nota porque la ventana
// ocupa la pantalla ENTERA. Solo ahí se usan medidas estándar; si el navegador informa las
// suyas, o si ya deja el lugar por su cuenta, no hace nada.
const STATUS_BAR = '32px';
const NAV_BAR = '48px'; // tres botones; con gestos es menos

export default function SafeAreaFallback() {
  useEffect(() => {
    if (!/Android/i.test(navigator.userAgent) || !window.matchMedia('(display-mode: standalone)').matches) return;
    const root = document.documentElement.style;
    const check = () => {
      root.removeProperty('--sat');
      root.removeProperty('--sab');
      const portrait = window.innerHeight > window.innerWidth;
      if (!portrait || window.innerHeight < window.screen.height - 8) return;
      const { top, bottom } = safeInsets();
      if (top > 0) return;
      root.setProperty('--sat', STATUS_BAR);
      if (!bottom) root.setProperty('--sab', NAV_BAR);
    };
    check();
    // Las medidas pueden llegar un rato después de abrir.
    const timers = [300, 1500].map((ms) => setTimeout(check, ms));
    // Con el teclado abierto cambia solo el alto: no se vuelve a decidir.
    let width = window.innerWidth;
    const onResize = () => { if (window.innerWidth !== width) { width = window.innerWidth; check(); } };
    window.addEventListener('resize', onResize);
    return () => { timers.forEach(clearTimeout); window.removeEventListener('resize', onResize); };
  }, []);
  return null;
}
