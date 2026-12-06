// Cliente API. La API key del usuario de la app vive en sessionStorage; los tokens de proveedores NUNCA llegan al navegador.
export const getKey = () => { try { return sessionStorage.getItem('apiKey') ?? (import.meta.env.VITE_STATIC_DEMO ? 'static' : ''); } catch { return import.meta.env.VITE_STATIC_DEMO ? 'static' : ''; } };
export const setKey = (k: string) => { try { if (k) sessionStorage.setItem('apiKey', k); else sessionStorage.removeItem('apiKey'); } catch { /* almacenamiento no disponible */ } };

export class ApiError extends Error { constructor(public status: number, message: string, public body?: any) { super(message); } }

// Vista previa estática (build con VITE_STATIC_DEMO=1): respuestas DEMO capturadas de la API real, solo lectura.
export const STATIC_DEMO = !!import.meta.env.VITE_STATIC_DEMO;
let fixtures: Promise<Record<string, any>> | null = null;
async function staticApi(path: string, init: RequestInit) {
  if ((init.method ?? 'GET') !== 'GET') throw new ApiError(405, 'Vista previa estática: las acciones están deshabilitadas. Ejecute la app para usarlas.');
  fixtures ??= fetch('./demo-data.json').then((r) => r.json());
  const f = await fixtures;
  if (path in f) return f[path];
  const base = path.split('?')[0];
  if (base in f) return f[base];
  const near = Object.keys(f).find((k) => k.split('?')[0] === base);
  if (near) return f[near];
  throw new ApiError(404, 'Vista previa estática: este dato no fue capturado. Ejecute la app para consultarlo.');
}

export async function api<T = any>(path: string, init: RequestInit = {}): Promise<T> {
  if (STATIC_DEMO) return staticApi(path, init) as Promise<T>;
  const headers: Record<string, string> = { Authorization: `Bearer ${getKey()}`, ...(init.headers as any) };
  if (init.body && !(init.body instanceof FormData)) headers['Content-Type'] = 'application/json';
  const r = await fetch(`/api/v1${path}`, { ...init, headers });
  if (r.status === 401) { setKey(''); location.hash = '#/login'; }
  const ct = r.headers.get('content-type') ?? '';
  const body = ct.includes('json') ? await r.json() : await r.text();
  if (!r.ok) throw new ApiError(r.status, (body as any)?.error ?? `HTTP ${r.status}`, body);
  return body as T;
}

export async function download(path: string) {
  if (STATIC_DEMO) throw new ApiError(405, 'Vista previa estática: la exportación está deshabilitada.');
  const r = await fetch(`/api/v1${path}`, { headers: { Authorization: `Bearer ${getKey()}` } });
  if (!r.ok) throw new ApiError(r.status, 'Error al exportar');
  const blob = await r.blob();
  const name = /filename="([^"]+)"/.exec(r.headers.get('content-disposition') ?? '')?.[1] ?? 'export';
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; a.click(); URL.revokeObjectURL(a.href);
}
