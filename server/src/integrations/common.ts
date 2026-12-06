// Tipos y utilidades comunes a adaptadores.
export class RateLimitError extends Error {
  constructor(message: string, public retryAfterMs: number) { super(message); }
}
export class AuthError extends Error {}
export class UnsupportedError extends Error {
  constructor(public operation: string, public reason: string) { super(`No soportado: ${operation} — ${reason}`); }
}
export type Supported<T> = { supported: true; data: T; nextCursor?: string | null } | { supported: false; reason: string };
export const unsupported = (reason: string): { supported: false; reason: string } => ({ supported: false, reason });

export type FetchLike = (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => Promise<{
  ok: boolean; status: number; headers: { get(name: string): string | null }; json(): Promise<any>; text(): Promise<string>;
}>;

/** Lee un valor por ruta con puntos: "a.b.0.c". */
export function getPath(obj: any, path: string | undefined | null): any {
  if (!path) return undefined;
  return path.split('.').reduce((o, k) => (o === null || o === undefined ? undefined : o[k]), obj);
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Backoff exponencial con jitter completo. */
export function backoffMs(attempt: number, baseMs = 2000, maxMs = 15 * 60e3) {
  const exp = Math.min(maxMs, baseMs * 2 ** attempt);
  return Math.round(exp / 2 + Math.random() * (exp / 2));
}
