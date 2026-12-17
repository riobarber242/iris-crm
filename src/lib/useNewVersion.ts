'use client';
import { useEffect, useState } from 'react';
import { fetchWithTimeout } from './fetchWithTimeout';

// Versión con la que se compiló ESTA pestaña (ver next.config.ts).
const MY_VERSION = process.env.NEXT_PUBLIC_APP_VERSION;
const CHECK_MS = 5 * 60 * 1000;

// true cuando en producción ya hay otra versión que la de esta pestaña. Pregunta cada
// 5 minutos y al volver a la pestaña, nunca con la pestaña oculta.
export function useNewVersion(enabled: boolean): boolean {
  const [isNew, setIsNew] = useState(false);

  useEffect(() => {
    if (!enabled || isNew || !MY_VERSION || MY_VERSION === 'dev') return;
    let last = Date.now();

    async function check() {
      if (document.hidden || Date.now() - last < 60_000) return;
      last = Date.now();
      try {
        const res = await fetchWithTimeout('/api/health', { cache: 'no-store' }, 8000);
        const { version } = await res.json();
        if (res.ok && version && version !== MY_VERSION) setIsNew(true);
      } catch { /* sin red: se vuelve a intentar */ }
    }

    const timer = setInterval(check, CHECK_MS);
    document.addEventListener('visibilitychange', check);
    window.addEventListener('focus', check);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', check);
      window.removeEventListener('focus', check);
    };
  }, [enabled, isNew]);

  return isNew;
}
