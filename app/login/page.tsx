'use client';

import { Suspense, useState, useEffect, useCallback } from 'react';
import { Mail, Lock, Loader2, AlertCircle, Eye, EyeOff } from 'lucide-react';
import Image from 'next/image';
import { resolveLoginRedirectPath } from '@/lib/loginRoleResolution';
import { DemoLoginPrefill } from '@/components/login/DemoLoginPrefill';
import { LoginShowcase } from '@/components/login/LoginShowcase';
import { useRouter } from 'next/navigation';
import { supabase, isSupabaseConfigured } from '@/lib/supabase';
import {
  PASSWORD_RECOVERY_REQUEST_PATH,
  PASSWORD_RECOVERY_RESET_PATH,
  hasPasswordRecoveryLock,
  isRecoveryLinkError,
  looksLikeRecoveryCallback,
} from '@/lib/auth/passwordRecovery';

export default function LoginPage() {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const router = useRouter();

  const applyDemoEmail = useCallback((demoEmail: string) => {
    setEmail(demoEmail);
  }, []);

  /** Campos sempre vazios ao montar /login (e ao voltar via bfcache). Preserva prefill ?demo=1. */
  useEffect(() => {
    const resetLoginFields = () => {
      const isDemo =
        typeof window !== 'undefined' &&
        new URLSearchParams(window.location.search).get('demo') === '1';
      setPassword('');
      setShowPassword(false);
      setError(null);
      if (!isDemo) {
        setEmail('');
      }
    };

    resetLoginFields();

    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted) resetLoginFields();
    };
    window.addEventListener('pageshow', onPageShow);
    return () => window.removeEventListener('pageshow', onPageShow);
  }, []);

  // Synchronize state avoiding infinite loops between client and middleware
  useEffect(() => {
    // Check demo/dev mode first
    const isDevPreview = typeof window !== 'undefined' && 
                         (window.location.hostname.includes("aistudio") || 
                          window.location.hostname.includes("run.app") ||
                          process.env.NODE_ENV === "development");

    if (isDevPreview) {
       router.push('/map');
       return;
    }

    if (!isSupabaseConfigured) return;

    const initializeAuth = async () => {
      const search = new URLSearchParams(window.location.search);
      const hash = window.location.hash || '';
      if (isRecoveryLinkError(search, hash) || looksLikeRecoveryCallback(search, hash)) {
        window.location.replace(
          `${PASSWORD_RECOVERY_RESET_PATH}${window.location.search}${window.location.hash}`,
        );
        return;
      }
      const { data: { user }, error } = await supabase.auth.getUser();
      if (user && hasPasswordRecoveryLock()) {
        window.location.href = PASSWORD_RECOVERY_RESET_PATH;
        return;
      }
      if (user) {
        // We have a VALID, server-confirmed session on client but somehow landed on login.
        const { data: userData } = await supabase
          .from('users')
          .select('role')
          .eq('id', user.id)
          .maybeSingle();
        window.location.href = resolveLoginRedirectPath(userData?.role);
      } else if (error) {
        // We have a stale session in localStorage that middleware rejected, wipe it to break the loop.
        await supabase.auth.signOut();
        // Also clear our manual caches just in case
        try {
           localStorage.removeItem('active_tenant');
           sessionStorage.clear();
        } catch (e) {}
      }
    };
    initializeAuth();
  }, []);

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    console.log('ENV CHECK:', {
       url: process.env.NEXT_PUBLIC_SUPABASE_URL ? 'EXISTS' : 'MISSING',
       key_length: process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY?.length || 0,
       isConfigured: isSupabaseConfigured
    });

    if (!isSupabaseConfigured) {
      setError('Variáveis de ambiente do Supabase não configuradas no .env');
      return;
    }
    
    setLoading(true);
    setError(null);
    console.log('LOGIN START - Initiating auth process...');
    
    try {
      // 1. Force Clean Authentication: Clear everything before attempt
      await supabase.auth.signOut();
      try {
         localStorage.clear(); // Complete wipe
         sessionStorage.clear();
      } catch (e) {}

      const cleanEmail = email.trim().toLowerCase();
      console.log('LOGIN ATTEMPT - User:', cleanEmail);
      
      // 2. Strict Supabase Authentication
      const { data, error: authError } = await supabase.auth.signInWithPassword({
        email: cleanEmail,
        password: password,
      });

      if (authError) {
        console.error('Erro detalhado do Auth:', authError);
        setError(authError.message);
        setLoading(false);
        return;
      }

      // 73: Check result for redirection
      if (data?.user) {
        console.log('LOGIN SUCCESS. Checking role for redirection...');
        // Need to check the role
        const { data: userData } = await supabase
          .from('users')
          .select('role, status')
          .eq('id', data.user.id)
          .single();

        if ((userData?.status || 'ACTIVE').toUpperCase() === 'INACTIVE') {
          await supabase.auth.signOut();
          setError('Usuário inativo. Contate o administrador da empresa.');
          setLoading(false);
          return;
        }

        await supabase
          .from('users')
          .update({ last_login_at: new Date().toISOString() })
          .eq('id', data.user.id)
          .then(({ error: loginTrackErr }) => {
            if (loginTrackErr) {
              console.warn('[login] last_login_at não atualizado', loginTrackErr.message);
            }
          });

        window.location.href = resolveLoginRedirectPath(userData?.role);
      }
    } catch (err: any) {
      console.error('LOGIN EXCEPTION:', err);
      setError(err.message || 'Ocorreu um erro inesperado no login.');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="min-h-[100dvh] w-full bg-[#F4F6FA] [color-scheme:light] lg:grid lg:grid-cols-[55fr_45fr]">
      <LoginShowcase />

      <main className="relative -mt-5 flex min-h-[calc(100dvh-14rem+1.25rem)] flex-col rounded-t-3xl bg-[#F4F6FA] px-5 pb-6 pt-8 sm:-mt-6 sm:min-h-[calc(100dvh-18rem+1.5rem)] sm:px-10 md:min-h-[calc(58dvh+1.5rem)] lg:mt-0 lg:min-h-[100dvh] lg:rounded-none lg:px-12 lg:py-10">
        <div className="mx-auto flex w-full max-w-[420px] flex-1 flex-col justify-center">
          <div className="mb-8 flex flex-col items-center text-center">
            <Image
              src="/login/svlotes-logo.webp"
              alt="SV LOTES — Gestão Imobiliária Inteligente"
              width={1024}
              height={1024}
              priority
              sizes="(min-width: 640px) 136px, 104px"
              className="mb-6 h-[104px] w-[104px] rounded-2xl shadow-[0_10px_30px_-14px_rgba(11,31,58,0.55)] sm:h-[136px] sm:w-[136px]"
            />
            <h1 className="text-2xl font-bold tracking-tight text-[#0B1F3A] sm:text-[1.75rem]">
              Bem-vindo ao SV LOTES
            </h1>
            <p className="mt-2 text-sm text-[#475569] sm:text-base">
              Acesse sua plataforma de gestão imobiliária.
            </p>
          </div>

          {error && (
            <div
              role="alert"
              className="mb-6 flex items-start gap-2 rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-700"
            >
              <AlertCircle className="mt-0.5 h-4 w-4 flex-shrink-0" />
              <span>{error}</span>
            </div>
          )}

          {!isSupabaseConfigured ? (
            <div className="mb-6 space-y-4">
              <div className="rounded-xl border border-[#F97316]/30 bg-[#F97316]/5 p-4 text-center">
                <p className="mb-2 text-sm font-bold text-[#0B1F3A]">Modo Visualização (AI Studio)</p>
                <p className="mb-4 text-xs text-[#475569]">
                  As variáveis do Supabase não estão configuradas neste ambiente de preview.
                </p>
                <button
                  onClick={() => {
                    document.cookie = "demo_mode=true; path=/; max-age=3600";
                    window.location.href = '/dashboard';
                  }}
                  className="w-full rounded-lg bg-[#F97316] py-2 text-sm font-bold text-white transition-colors hover:bg-[#EA580C]"
                >
                  Entrar em modo demonstração
                </button>
              </div>
            </div>
          ) : (
            <form onSubmit={handleLogin} className="space-y-5" autoComplete="off">
              <Suspense fallback={null}>
                <DemoLoginPrefill onDemoMode={applyDemoEmail} />
              </Suspense>
              <div className="space-y-1.5">
                <label htmlFor="login-email" className="text-sm font-semibold text-[#0B1F3A]">
                  E-mail corporativo
                </label>
                <div className="relative">
                  <Mail className="pointer-events-none absolute left-3.5 top-1/2 h-5 w-5 -translate-y-1/2 text-[#94A3B8]" />
                  <input
                    id="login-email"
                    type="email"
                    name="workspace_email"
                    autoComplete="off"
                    spellCheck={false}
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    className="w-full rounded-lg border border-[#CBD5E1] bg-white py-3 pl-11 pr-4 text-[#0B1F3A] placeholder:text-[#94A3B8] transition-colors focus:border-[#F97316] focus:outline-none focus:ring-2 focus:ring-[#F97316]/25"
                    placeholder="nome@suaempresa.com.br"
                    required
                  />
                </div>
              </div>

              <div className="space-y-1.5">
                <div className="flex items-center justify-between">
                  <label htmlFor="login-password" className="text-sm font-semibold text-[#0B1F3A]">
                    Senha
                  </label>
                  <a
                    href={PASSWORD_RECOVERY_REQUEST_PATH}
                    className="text-sm font-medium text-[#123B68] hover:text-[#F97316] hover:underline"
                  >
                    Esqueci minha senha
                  </a>
                </div>
                <div className="relative">
                  <Lock className="pointer-events-none absolute left-3.5 top-1/2 h-5 w-5 -translate-y-1/2 text-[#94A3B8]" />
                  <input
                    id="login-password"
                    type={showPassword ? "text" : "password"}
                    name="workspace_password"
                    autoComplete="new-password"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    className="w-full rounded-lg border border-[#CBD5E1] bg-white py-3 pl-11 pr-11 text-[#0B1F3A] placeholder:text-[#94A3B8] transition-colors focus:border-[#F97316] focus:outline-none focus:ring-2 focus:ring-[#F97316]/25"
                    placeholder="••••••••"
                    required
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword(!showPassword)}
                    aria-label={showPassword ? 'Ocultar senha' : 'Mostrar senha'}
                    className="absolute right-3 top-1/2 -translate-y-1/2 rounded text-[#64748B] transition-colors hover:text-[#F97316] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#F97316]"
                  >
                    {showPassword ? <EyeOff className="h-5 w-5" /> : <Eye className="h-5 w-5" />}
                  </button>
                </div>
              </div>

              <button
                type="submit"
                disabled={loading}
                className="flex w-full items-center justify-center gap-2 rounded-lg bg-[#F97316] py-3 font-semibold text-white shadow-[0_6px_16px_-6px_rgba(249,115,22,0.6)] transition-colors hover:bg-[#EA580C] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#F97316] focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-60"
              >
                {loading ? <Loader2 className="h-5 w-5 animate-spin" /> : 'Acessar o sistema'}
              </button>
            </form>
          )}
        </div>

        <footer className="mx-auto mt-10 w-full max-w-[420px] border-t border-[#E2E8F0] pt-5 text-center text-xs text-[#475569]">
          SV LOTES — Gestão Imobiliária Inteligente.
        </footer>
      </main>
    </div>
  );
}
