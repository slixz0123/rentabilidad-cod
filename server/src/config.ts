// Configuración desde variables de entorno backend. Nunca se exponen secretos al navegador.
export type AppEnv = 'demo' | 'staging' | 'production' | 'test';

function req(name: string, fallback?: string): string {
  const v = process.env[name] ?? fallback;
  if (v === undefined || v === '') throw new Error(`Variable de entorno requerida: ${name}`);
  return v;
}

export const config = {
  appEnv: (process.env.APP_ENV ?? 'demo') as AppEnv,
  databaseUrl: req('DATABASE_URL', process.env.APP_ENV === 'test' ? 'postgres://app:app@localhost:5432/cod_test' : undefined),
  port: Number(process.env.PORT ?? 8080),
  // Clave para HMAC de teléfonos (matching sin almacenar el número). Obligatoria fuera de demo/test.
  piiHashKey: process.env.PII_HASH_KEY ?? (['demo', 'test'].includes(process.env.APP_ENV ?? 'demo') ? 'demo-only-not-secret' : ''),
  metaGraphVersion: process.env.META_GRAPH_VERSION ?? '',
  metaGraphBaseUrl: process.env.META_GRAPH_BASE_URL ?? 'https://graph.facebook.com',
  rawPayloadRetentionDays: Number(process.env.RAW_PAYLOAD_RETENTION_DAYS ?? 180),
};

/** Mapa APP_ENV -> business.environment. Impide mezclar demo con producción en la misma base. */
export const envToBusinessEnv = (e: AppEnv) => (e === 'production' ? 'PRODUCTION' : e === 'staging' ? 'STAGING' : 'DEMO');

/** Lee un secreto por nombre de referencia (variable de entorno o secret manager montado como env). */
export function readSecret(ref: string | null | undefined): string | null {
  if (!ref) return null;
  if (!/^[A-Z0-9_]+$/.test(ref)) throw new Error('secret_ref inválido');
  return process.env[ref] ?? null;
}
