import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import { verifySession, COOKIE_NAME } from '@/lib/session';
import { isPathBlockedFor } from '@/lib/plan';

// Paths reachable WITHOUT a session.
// ⚠️ CRÍTICO: /api/webhook (Meta) y /api/cron (Vercel) los llaman sistemas
// externos SIN cookie. Tienen que quedar públicos o el bot deja de funcionar.
const PUBLIC_PREFIXES = [
  '/login',
  '/api/auth',            // login/logout/me manejan su propia auth
  '/api/webhook',         // webhook de WhatsApp (Meta) — externo, sin cookie
  '/api/cron',            // cron de Vercel — externo, sin cookie
  '/api/admin/seed-auth', // bootstrap del admin, gateado por su propio secret
  '/api/health',          // healthcheck para monitoreo externo — sin cookie
  '/privacidad',          // política de privacidad — pública (URL para apps de Meta)
  '/info',                // páginas explicativas para compartirle al cliente (sin login)
];

// Solo admin: administración de tenants y servicios (datos globales del sistema).
const ADMIN_ONLY_PREFIXES = ['/admin', '/api/tenants', '/servicios', '/api/admin/services', '/api/admin/onboarding'];

// Solo staff interno (admin + agent). El rol 'operator' NO entra acá:
//  - Dashboard y sus métricas.
//  - Gestión de operadores (/agentes + /api/agents).
//  - Configuración del bot (/mi-bot).
// Nota: /api/settings/bot-enabled y /api/settings/offline-mode quedan FUERA
// a propósito porque el header los lee para todos los roles; solo bloqueamos
// la página /mi-bot y los endpoints de edición del bot
// (/api/agent/config, /api/settings/offline-msg).
//
// /configuracion NO está acá a propósito: el operator puede entrar para usar
// "Cambiar contraseña". La página oculta server-side las secciones de cuenta
// para el operator, así que solo ve su tarjeta de contraseña.
const STAFF_PREFIXES = [
  '/dashboard',
  '/api/dashboard_stats',
  '/api/dashboard_charts',
  '/api/dashboard_metric',
  '/agentes',
  '/api/agents',
  '/fichas',          // caja de fichas: admin + agent (el operator no entra)
  '/api/fichas',
  '/mi-bot',
  '/api/settings/offline-msg',
  '/api/agent/config',
  '/canal',           // canal de promos de Telegram; además, solo clientes habilitados
  '/api/canal',
  '/api/settings/telegram-auto-invite',
  '/api/settings/telegram-offline',
  '/api/comprobantes/resumen-canal', // montos de todo el negocio, por canal
];

// Campañas: admin + agent siempre; operator solo con can_see_campaigns.
const CAMPAIGNS_PREFIXES = ['/campanas', '/api/campaigns'];

// Top Clientes: admin + agent siempre; operator solo con can_see_top_clients.
const LEADS_PREFIXES = ['/top-clientes'];

// Destino del rewrite para las secciones fuera del plan del cliente. NO tiene
// que existir nunca como page ni como route: al no matchear nada, Next sirve su
// 404 estándar, así que la sección se comporta igual que una URL inventada
// (mismo status, mismo cuerpo). A propósito NO devolvemos 403 ni un "esto es
// Premium": un 403 confirma que la ruta existe y está bloqueada.
const NOT_FOUND_PATH = '/_no-existe';

function matchesPrefix(pathname: string, prefixes: string[]): boolean {
  return prefixes.some((p) => pathname === p || pathname.startsWith(p + '/'));
}

// Página de aterrizaje por rol (los operators no tienen dashboard).
function homeFor(role: string): string {
  return role === 'operator' ? '/conversaciones' : '/dashboard';
}

export async function middleware(req: NextRequest) {
  const { pathname } = req.nextUrl;

  if (matchesPrefix(pathname, PUBLIC_PREFIXES)) {
    return NextResponse.next();
  }

  const isApi   = pathname.startsWith('/api/');
  const session = await verifySession(req.cookies.get(COOKIE_NAME)?.value);

  // Sin sesión válida → 401 para API, redirect a /login para páginas
  if (!session) {
    if (isApi) return NextResponse.json({ error: 'No autenticado' }, { status: 401 });
    const url = req.nextUrl.clone();
    url.pathname = '/login';
    return NextResponse.redirect(url);
  }

  const { role } = session;

  // ── Gate por PLAN ───────────────────────────────────────────────────────────
  // Va ANTES que los permisos por rol a propósito: si la sección no está en el
  // plan del cliente, no tiene que existir para NINGUNO de sus roles. Si el rol
  // se evaluara primero, un operador de un cliente Lite recibiría el redirect
  // del gate de rol y con eso ya sabría que la ruta existe.
  //
  // El plan sale del token (el Edge runtime no puede consultar la base por
  // request). Los tokens viejos no lo traen y se tratan como 'premium', así que
  // los clientes actuales no pierden nada mientras rotan sus sesiones; el guard
  // server-side de cada página/handler (PR4) lee la base y es el autoritativo.
  if (isPathBlockedFor(session.plan, pathname)) {
    const url = req.nextUrl.clone();
    url.pathname = NOT_FOUND_PATH;
    return NextResponse.rewrite(url);
  }

  // Helper: deniega según sea API (403) o página (redirect al home del rol).
  function deny(message: string) {
    if (isApi) return NextResponse.json({ error: message }, { status: 403 });
    const url = req.nextUrl.clone();
    url.pathname = homeFor(role);
    return NextResponse.redirect(url);
  }

  // Solo admin (administración de tenants).
  if (matchesPrefix(pathname, ADMIN_ONLY_PREFIXES) && role !== 'admin') {
    return deny('Requiere rol admin');
  }

  // Staff interno (admin + agent): los operators no entran.
  if (matchesPrefix(pathname, STAFF_PREFIXES) && role === 'operator') {
    return deny('No autorizado');
  }

  // Campañas: operator solo si tiene el flag habilitado.
  if (matchesPrefix(pathname, CAMPAIGNS_PREFIXES) && role === 'operator' && !session.can_see_campaigns) {
    return deny('No autorizado');
  }

  // Top Clientes: operator solo si tiene el flag habilitado.
  if (matchesPrefix(pathname, LEADS_PREFIXES) && role === 'operator' && !session.can_see_top_clients) {
    return deny('No autorizado');
  }

  return NextResponse.next();
}

// Corre en todo menos archivos estáticos y assets de Next.
export const config = {
  matcher: ['/((?!_next/static|_next/image|favicon.ico|.*\\..*).*)'],
};
