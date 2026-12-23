import { NextResponse, type NextRequest } from 'next/server';
import { createServerClient } from '@supabase/ssr';
import { resolveLoginRedirectPath } from '@/lib/loginRoleResolution';
import { isDemoBlockedApi, isDemoBlockedRoute } from '@/lib/demoConfig';
import {
  PASSWORD_RECOVERY_COOKIE,
  PASSWORD_RECOVERY_RESET_PATH,
  workspaceBlockedDuringRecovery,
} from '@/lib/auth/passwordRecovery';
import {
  bulkRegenerateUnauthorizedJson,
  isBulkRegeneratePath,
} from '@/lib/bulkContractRegenerateAuth';
import {
  companyAdminUnauthorizedJson,
  isCompanyAdminApiPath,
} from '@/lib/companyAdminApiAuth';
import { adminApiAnonymousJson, isAdminApiAnonymousJsonPath } from '@/lib/security/adminApiAnonymous';

export async function middleware(request: NextRequest) {
  let response = NextResponse.next({
    request: {
      headers: request.headers,
    },
  });

  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL || '';
  const supabaseAnonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || '';

  const isDevPreview = request.nextUrl.hostname.includes("aistudio") || 
                       request.nextUrl.hostname.includes("run.app") ||
                       process.env.NODE_ENV === "development";

  const isDemoAllowed = !supabaseUrl || !supabaseAnonKey;
  const isDemoMode = isDemoAllowed && request.cookies.get('demo_mode')?.value === 'true';

  let user = null;
  let userData = null;

  if (supabaseUrl && supabaseAnonKey) {
    const supabase = createServerClient(supabaseUrl, supabaseAnonKey, {
      cookies: {
        getAll() {
          return request.cookies.getAll();
        },
        setAll(cookiesToSet) {
          cookiesToSet.forEach(({ name, value }) => request.cookies.set(name, value));
          response = NextResponse.next({
            request: { headers: request.headers },
          });
          cookiesToSet.forEach(({ name, value, options }) =>
            response.cookies.set(name, value, options)
          );
        },
      },
    });

    try {
      const { data } = await supabase.auth.getUser();
      user = data.user;
      
      if (user) {
        const { data: ud } = await supabase
          .from('users')
          .select('role, status, is_demo')
          .eq('id', user.id)
          .single();
        userData = ud;
      }
    } catch (e) {
      console.error('Middleware auth check error', e);
    }
  }

  const url = request.nextUrl.clone();

  const isRecoveryLock = request.cookies.get(PASSWORD_RECOVERY_COOKIE)?.value === '1';

  // 1. PUBLIC ROUTES (landing + auth + validação + assinatura pública + demo)
  // Assinatura eletrônica: /sign e /api/sign são públicos (protegidos só pelo token).
  // Deployment Protection da Vercel (SSO) NÃO deve bloquear estas rotas no Preview.
  const isLanding = url.pathname === '/';
  const isDemoPage = url.pathname === '/demo';
  const publicRoutes = [
    '/login',
    '/esqueci-senha',
    '/redefinir-senha',
    '/auth/callback',
    '/verify-email',
    '/api/payments/webhook',
    '/api/finance/asaas/company-webhook',
    '/api/finance/inter/webhook/internal',
    '/api/master/corporate-finance/asaas/webhook',
    '/api/cron',
    '/api/build-info',
    '/validar',
    '/api/validar',
    '/validar-recibo',
    '/api/validar-recibo',
    '/api/company-lookup',
    '/sign',
    '/sign/sale',
    '/api/sign',
    '/api/sign/sale',
    '/verify',
    '/api/verify',
    '/portal-cliente',
    '/api/portal-cliente',
  ];
  const isCompanyExportApi = /^\/api\/master\/companies\/[^/]+\/exports(\/|$)/.test(
    url.pathname,
  );
  const isC6BankSlipWebhook =
    url.pathname === '/api/banking/c6/webhook' ||
    /^\/api\/banking\/c6\/webhook\/[A-Za-z0-9_-]{43}$/.test(url.pathname);
  const isPublicRoute =
    isLanding ||
    isDemoPage ||
    isCompanyExportApi ||
    isC6BankSlipWebhook ||
    publicRoutes.some((route) => url.pathname === route || url.pathname.startsWith(`${route}/`));

  if (isRecoveryLock && workspaceBlockedDuringRecovery(url.pathname, true)) {
    url.pathname = PASSWORD_RECOVERY_RESET_PATH;
    return NextResponse.redirect(url);
  }

  if (!user && isAdminApiAnonymousJsonPath(url.pathname)) {
    return NextResponse.json(adminApiAnonymousJson(), { status: 401 });
  }

  // Regeneração em massa e APIs admin de empresas: nunca públicas. Anônimo recebe 401 JSON.
  if (isBulkRegeneratePath(url.pathname)) {
    if (!user) {
      return NextResponse.json(bulkRegenerateUnauthorizedJson(), { status: 401 });
    }
  } else if (isCompanyAdminApiPath(url.pathname)) {
    if (!user) {
      return NextResponse.json(companyAdminUnauthorizedJson(), { status: 401 });
    }
  } else if (isPublicRoute) {
    if (user || isDemoMode) {
      if (isLanding) {
        url.pathname = resolveLoginRedirectPath(userData?.role);
        return NextResponse.redirect(url);
      }
      if (url.pathname === '/login') {
        if (isRecoveryLock) {
          return response;
        }
        url.pathname = resolveLoginRedirectPath(userData?.role);
        return NextResponse.redirect(url);
      }
    }
    if (isDevPreview && url.pathname === '/login') {
      url.pathname = '/map';
      return NextResponse.redirect(url);
    }
    return response;
  }

  // 2. PROTECTED ROUTES - NO SESSION
  if (!user && !isDemoMode && !isDevPreview) {
    url.pathname = '/login';
    return NextResponse.redirect(url);
  }

  if (user && userData && String(userData.status || 'ACTIVE').toUpperCase() === 'INACTIVE') {
    url.pathname = '/login';
    url.searchParams.set('inactive', '1');
    return NextResponse.redirect(url);
  }

  // 3. DEMO USER — sem Master/SaaS/integrações de produção
  if (user && userData?.is_demo === true) {
    if (isDemoBlockedRoute(url.pathname)) {
      url.pathname = '/dashboard';
      return NextResponse.redirect(url);
    }

    if (isDemoBlockedApi(url.pathname, request.method)) {
      return NextResponse.json(
        {
          error: 'Esta ação não está disponível no ambiente de demonstração.',
          code: 'DEMO_READ_ONLY',
        },
        { status: 403 },
      );
    }
  }

  // 4. BROKER / CORRETOR — Mapa GIS + Minhas Vendas (consulta); demais módulos bloqueados
  const brokerRole = String(userData?.role || '').toUpperCase();
  const isBroker = brokerRole === 'BROKER' || brokerRole === 'CORRETOR';
  if (isBroker) {
    const blockedRoutes = [
      '/dashboard',
      '/customers',
      '/finance',
      '/charges',
      '/contracts',
      '/settings',
      '/companies',
      '/crm',
      '/logs',
      '/plans',
      '/users',
      '/owners',
      '/saas-finance',
      '/billing',
      '/offline-sync',
      '/reports',
      '/legacy-contracts',
    ];
    const isBlocked = blockedRoutes.some((r) => url.pathname.startsWith(r));
    if (isBlocked) {
      url.pathname = '/map';
      return NextResponse.redirect(url);
    }
  }

  // 5. OWNER — somente módulos liberados por empreendimento
  const isOwner = brokerRole === 'OWNER';
  if (isOwner) {
    const ownerBlockedRoutes = [
      '/customers',
      '/dashboard/brokers',
      '/settings',
      '/users',
      '/owners',
      '/companies',
      '/crm',
      '/logs',
      '/plans',
      '/saas-finance',
      '/billing',
      '/offline-sync',
      '/reports',
      '/master',
    ];
    const isOwnerBlocked = ownerBlockedRoutes.some((r) => url.pathname.startsWith(r));
    if (isOwnerBlocked) {
      url.pathname = '/dashboard';
      return NextResponse.redirect(url);
    }

    const isOwnerApiWrite =
      url.pathname.startsWith('/api/') &&
      ['POST', 'PUT', 'PATCH', 'DELETE'].includes(request.method.toUpperCase());
    if (isOwnerApiWrite) {
      return NextResponse.json(
        {
          error:
            'Perfil OWNER possui acesso somente leitura. Esta ação não é permitida.',
          code: 'OWNER_READ_ONLY',
        },
        { status: 403 },
      );
    }
  }

  // 6. HARDENING HEADERS
  response.headers.set('X-XSS-Protection', '1; mode=block');
  response.headers.set('X-Frame-Options', 'DENY');
  response.headers.set('X-Content-Type-Options', 'nosniff');
  response.headers.set('Referrer-Policy', 'strict-origin-when-cross-origin');
  
  return response;
}

export const config = {
  matcher: [
    '/((?!_next/static|_next/image|favicon.ico|api/data-migration/legacy-contracts|.*\\.(?:svg|png|jpg|jpeg|gif|webp)$).*)',
  ],
};
