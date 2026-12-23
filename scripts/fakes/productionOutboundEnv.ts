/**
 * Ambiente Production fictício para testes com rede simulada (fetch/mocks).
 * Abre o guarda de efeito externo (lib/homolog/executionEnvironment) sem nenhuma credencial real:
 * as chaves são marcadores no formato novo do Supabase e não são aceitas por projeto algum.
 */

const FIXTURE_PRODUCTION_ENV = {
  VERCEL_ENV: 'production',
  NEXT_PUBLIC_SUPABASE_URL: 'https://aezktedncttwpqeunjej.supabase.co',
  NEXT_PUBLIC_SUPABASE_ANON_KEY: 'sb_publishable_fixture_tests_only',
  SUPABASE_SERVICE_ROLE_KEY: 'sb_secret_fixture_tests_only',
} as const;

/** Aplica o ambiente fictício e devolve a função que restaura os valores anteriores. */
export function applyFixtureProductionOutboundEnv(): () => void {
  const previous: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(FIXTURE_PRODUCTION_ENV)) {
    previous[key] = process.env[key];
    process.env[key] = value;
  }
  const previousPrivateUrl = process.env.SUPABASE_URL;
  delete process.env.SUPABASE_URL;
  return () => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    if (previousPrivateUrl !== undefined) process.env.SUPABASE_URL = previousPrivateUrl;
  };
}
