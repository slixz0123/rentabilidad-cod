// Lector REST configurable para proveedores SIN especificación pública verificable (Dropi API tradicional, eFlow IA).
// NO contiene endpoints: rutas, parámetros, autenticación y mapeo de campos los ingresa el administrador
// a partir de la documentación oficial de SU cuenta, y debe certificarlo (verified_against_docs=true) antes de ejecutar.
import { AuthError, RateLimitError, type FetchLike, getPath, unsupported, type Supported } from '../common';
import type { CanonicalConversation, CanonicalOrder } from '../../domain/ingest';

export interface EndpointConfig {
  path: string; method?: 'GET' | 'POST'; params?: Record<string, string>;
  date_from_param?: string; date_to_param?: string; date_format?: 'iso' | 'date';
  page_param?: string; page_size_param?: string; page_size?: number; first_page?: number;
  cursor_param?: string; next_cursor_path?: string; data_path?: string;
}
export interface RestSourceConfig {
  base_url: string;
  auth: { header_name: string; prefix?: string };
  endpoints: Partial<Record<'orders' | 'order' | 'conversations' | 'products' | 'campaign_attribution' | 'health', EndpointConfig>>;
  field_map: Record<string, string>;
  verified_against_docs: boolean; verified_by?: string; verified_at?: string; docs_reference?: string;
  webhook?: { signature_header?: string; signature_algo?: 'hmac-sha256'; signature_encoding?: 'hex' | 'base64'; token_param?: string; event_id_path?: string; event_type_path?: string };
}

export function assertConfigured(c: RestSourceConfig | undefined, provider: string): asserts c is RestSourceConfig {
  if (!c?.base_url) throw new Error(`${provider}: falta base_url verificada en la configuración.`);
  if (!c.verified_against_docs) throw new Error(`${provider}: la configuración no ha sido verificada contra la documentación oficial de la cuenta. No se ejecutan llamadas.`);
  if (!/^https:\/\//.test(c.base_url)) throw new Error(`${provider}: base_url debe usar HTTPS.`);
}

export class ConfiguredRestSource {
  private f: FetchLike;
  constructor(private provider: string, private c: RestSourceConfig, private token: string | null, fetchImpl?: FetchLike) {
    assertConfigured(c, provider);
    if (!token) throw new AuthError(`${provider}: credencial no configurada (secret_ref).`);
    this.f = fetchImpl ?? (globalThis.fetch as unknown as FetchLike);
  }
  has(e: keyof RestSourceConfig['endpoints']) { return !!this.c.endpoints?.[e]?.path; }

  private async call(ep: EndpointConfig, extra: Record<string, string>) {
    const u = new URL(ep.path.replace(/^\//, ''), this.c.base_url.endsWith('/') ? this.c.base_url : `${this.c.base_url}/`);
    const params = { ...(ep.params ?? {}), ...extra };
    const method = ep.method ?? 'GET';
    if (method === 'GET') for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
    const r = await this.f(u.toString(), {
      method, headers: { [this.c.auth.header_name]: `${this.c.auth.prefix ?? ''}${this.token}`, Accept: 'application/json', ...(method === 'POST' ? { 'Content-Type': 'application/json' } : {}) },
      body: method === 'POST' ? JSON.stringify(params) : undefined,
    });
    if (r.status === 401 || r.status === 403) throw new AuthError(`${this.provider}: autenticación rechazada (${r.status}).`);
    if (r.status === 429) {
      const ra = Number(r.headers.get('retry-after') ?? 60);
      throw new RateLimitError(`${this.provider}: 429 rate limit`, (Number.isFinite(ra) ? ra : 60) * 1000);
    }
    if (!r.ok) throw new Error(`${this.provider}: HTTP ${r.status} en ${ep.path}`);
    return r.json();
  }

  async list(entity: keyof RestSourceConfig['endpoints'], range: { from: string; to: string } | null, cursor: string | null): Promise<Supported<any[]>> {
    const ep = this.c.endpoints?.[entity];
    if (!ep?.path) return unsupported(`Endpoint "${entity}" no configurado para ${this.provider}`);
    const extra: Record<string, string> = {};
    const fmt = (d: string) => (ep.date_format === 'date' ? d.slice(0, 10) : new Date(d).toISOString());
    if (range && ep.date_from_param) extra[ep.date_from_param] = fmt(range.from);
    if (range && ep.date_to_param) extra[ep.date_to_param] = fmt(range.to);
    if (ep.page_size_param) extra[ep.page_size_param] = String(ep.page_size ?? 100);
    if (ep.cursor_param && cursor) extra[ep.cursor_param] = cursor;
    if (ep.page_param) extra[ep.page_param] = cursor ?? String(ep.first_page ?? 1);
    const body = await this.call(ep, extra);
    const data = (ep.data_path ? getPath(body, ep.data_path) : body) ?? [];
    if (!Array.isArray(data)) throw new Error(`${this.provider}: data_path "${ep.data_path}" no apunta a una lista`);
    let next: string | null = null;
    if (ep.next_cursor_path) next = getPath(body, ep.next_cursor_path) ?? null;
    else if (ep.page_param && data.length >= (ep.page_size ?? 100)) next = String(Number(cursor ?? ep.first_page ?? 1) + 1);
    return { supported: true, data, nextCursor: next };
  }

  async get(entity: 'order', id: string): Promise<Supported<any>> {
    const ep = this.c.endpoints?.[entity];
    if (!ep?.path) return unsupported(`Endpoint "${entity}" no configurado`);
    const body = await this.call({ ...ep, path: ep.path.replace('{id}', encodeURIComponent(id)) }, {});
    return { supported: true, data: ep.data_path ? getPath(body, ep.data_path) : body };
  }

  async health(): Promise<{ ok: boolean; detail: string }> {
    const ep = this.c.endpoints?.health ?? this.c.endpoints?.orders;
    if (!ep) return { ok: false, detail: 'Sin endpoint para healthcheck' };
    try { await this.call({ ...ep, ...(ep.page_size_param ? {} : {}) }, ep.page_size_param ? { [ep.page_size_param]: '1' } : {}); return { ok: true, detail: 'OK' }; }
    catch (e: any) { return { ok: false, detail: e.message }; }
  }
}

// ---------------------------------------------------------------- mapeo configurable -> canónico
const str = (v: any) => (v === undefined || v === null || v === '' ? null : String(v));
const numOr = (v: any, d: number | null = null) => { if (v === undefined || v === null || v === '') return d; const n = Number(String(v).replace(',', '.')); return Number.isFinite(n) ? n : d; };

export function mapOrder(raw: any, m: Record<string, string>, source: string, currency: string): CanonicalOrder {
  const g = (k: string) => getPath(raw, m[k]);
  const ext = str(g('external_id'));
  if (!ext) throw new Error('Pedido sin external_id según field_map');
  const createdAt = str(g('created_at'));
  if (!createdAt || Number.isNaN(Date.parse(createdAt))) throw new Error(`Pedido ${ext}: created_at inválido`);
  const cod = numOr(g('cod_amount'));
  if (cod === null) throw new Error(`Pedido ${ext}: cod_amount inválido`);
  const itemsRaw = m.items_path ? getPath(raw, m.items_path) : [raw];
  const items = (Array.isArray(itemsRaw) ? itemsRaw : []).map((it: any, i: number) => ({
    externalLineId: str(getPath(it, m.item_line_id)) ?? `line-${i}`,
    product: { externalId: str(getPath(it, m.item_external_id)), sku: str(getPath(it, m.item_sku)), name: str(getPath(it, m.item_name)) },
    quantity: numOr(getPath(it, m.item_qty), 1)!, unitPrice: numOr(getPath(it, m.item_price), 0)!, unitCost: numOr(getPath(it, m.item_cost)),
  }));
  const costs: CanonicalOrder['costs'] = [];
  const ship = numOr(g('shipping_cost'));
  if (ship !== null) costs.push({ type: 'OUTBOUND_SHIPPING', amount: ship, isActual: true, incurredAt: createdAt, reference: `${ext}:shipping`, shipmentTracking: str(g('tracking')) });
  const ret = numOr(g('return_cost'));
  if (ret !== null && ret > 0) costs.push({ type: 'RETURN_SHIPPING', amount: ret, isActual: true, incurredAt: str(g('status_at')) ?? createdAt, reference: `${ext}:return` });
  const rel = str(g('related_order_id'));
  const aliasId = str(g('alias_external_id'));
  return {
    source, externalId: ext, createdAt, codAmount: cod, currency: str(g('currency')) ?? currency,
    status: str(g('status')), statusTime: str(g('status_at')), externalUpdatedAt: str(g('updated_at')),
    trackingNumber: str(g('tracking')), carrier: str(g('carrier')), phone: str(g('phone')), city: str(g('city')), province: str(g('province')),
    conversationExternalId: str(g('conversation_id')),
    attribution: str(g('ad_id')) || str(g('campaign_id')) ? { adExternalId: str(g('ad_id')), campaignExternalId: str(g('campaign_id')), method: `${source.toLowerCase()}_ad_id` } : null,
    relatedOrder: rel ? { source, externalId: rel, relation: (str(g('relation')) ?? 'REDELIVERY').toUpperCase().startsWith('DUP') ? 'DUPLICATE' : 'REDELIVERY' } : null,
    aliases: aliasId && m.alias_source ? [{ source: m.alias_source, externalId: aliasId }] : [],
    items, costs, raw,
  };
}

export function mapConversation(raw: any, m: Record<string, string>, source: string): CanonicalConversation {
  const g = (k: string) => getPath(raw, m[k]);
  const ext = str(g('conversation_id'));
  const started = str(g('started_at'));
  if (!ext || !started || Number.isNaN(Date.parse(started))) throw new Error('Conversación sin conversation_id/started_at válidos');
  return {
    source, externalId: ext, startedAt: started, phone: str(g('phone')), adExternalId: str(g('ad_id')), campaignExternalId: str(g('campaign_id')),
    product: str(g('sku')) || str(g('product_external_id')) || str(g('product_name')) ? { sku: str(g('sku')), externalId: str(g('product_external_id')), name: str(g('product_name')) } : null,
    referral: m.referral_path ? (getPath(raw, m.referral_path) ?? null) : null,
  };
}
