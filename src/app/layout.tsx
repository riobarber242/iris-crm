import './globals.css';
import type { Metadata, Viewport } from 'next';
import type { ReactNode } from 'react';
import { AuthProvider } from '@/components/AuthProvider';
import PWARegister from '@/components/PWARegister';
import SafeAreaFallback from '@/components/SafeAreaFallback';

export const metadata: Metadata = {
  title: 'Iris',
  description: 'Panel premium de Iris con asistente virtual y dashboard oscuro.',
  manifest: '/manifest.json',
  appleWebApp: {
    capable: true,
    statusBarStyle: 'black-translucent',
    title: 'IRIS',
  },
  icons: {
    apple: '/icon-192.png',
  },
};

export const viewport: Viewport = {
  themeColor: '#C8FF00',
  // La página ocupa toda la pantalla y deja ella el lugar de las barras (ver --sat en
  // globals.css). Sin esto el navegador informa que miden 0 aunque nos tapen.
  viewportFit: 'cover',
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="es">
      <head>
        <link rel="preconnect" href="https://fonts.googleapis.com" />
        <link rel="preconnect" href="https://fonts.gstatic.com" crossOrigin="anonymous" />
        <link
          href="https://fonts.googleapis.com/css2?family=DM+Sans:wght@400;500;700;800&display=swap"
          rel="stylesheet"
        />
      </head>
      <body>
        <SafeAreaFallback />
        <AuthProvider>
          <PWARegister />
          {children}
        </AuthProvider>
      </body>
    </html>
  );
}
