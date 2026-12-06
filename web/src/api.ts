// Cliente API. La API key del usuario de la app vive en sessionStorage; los tokens de proveedores NUNCA llegan al navegador.
export const getKey = () => sessionStorage.getItem('apiKey') ?? '';
export const setKey = (k: string) => (k ? sessionStorage.setItem('apiKey', k) : sessionStorage.removeItem('apiKey'));

export class ApiError extends Error { constructor(public status: number, message: string, public body?: any) { super(message); } }

export async function api<T = any>(path: string, init: RequestInit = {}): Promise<T> {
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
  const r = await fetch(`/api/v1${path}`, { headers: { Authorization: `Bearer ${getKey()}` } });
  if (!r.ok) throw new ApiError(r.status, 'Error al exportar');
  const blob = await r.blob();
  const name = /filename="([^"]+)"/.exec(r.headers.get('content-disposition') ?? '')?.[1] ?? 'export';
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; a.click(); URL.revokeObjectURL(a.href);
}
