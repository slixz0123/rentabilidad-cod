// Contratos de adaptadores (patrón Adapter) e implementaciones sustituibles.
import { ConfiguredRestSource, mapConversation, mapOrder, type RestSourceConfig } from './rest/configured';
import { unsupported, type FetchLike, type Supported } from './common';
import type { CanonicalConversation, CanonicalOrder } from '../domain/ingest';

export interface DateRange { from: string; to: string }

// ---------------------------------------------------------------- eFlow
export interface EflowAdapter {
  kind: string;
  listConversations(range: DateRange, cursor: string | null): Promise<Supported<CanonicalConversation[]>>;
  listOrders(range: DateRange, cursor: string | null): Promise<Supported<CanonicalOrder[]>>;
  getOrder(id: string): Promise<Supported<CanonicalOrder>>;
  listProducts(): Promise<Supported<any[]>>;
  listCampaignAttribution(range: DateRange): Promise<Supported<any[]>>;
  listWebhookEvents(cursor: string | null): Promise<Supported<any[]>>;
  healthCheck(): Promise<{ ok: boolean; detail: string }>;
}

/** Usar SOLO con documentación API oficial entregada por eFlow para la cuenta. */
export class EflowOfficialApiAdapter implements EflowAdapter {
  kind = 'EflowOfficialApiAdapter';
  private src: ConfiguredRestSource;
  constructor(private cfg: RestSourceConfig, token: string | null, private currency: string, f?: FetchLike) { this.src = new ConfiguredRestSource('eFlow', cfg, token, f); }
  async listConversations(range: DateRange, cursor: string | null): Promise<Supported<CanonicalConversation[]>> {
    const r = await this.src.list('conversations', range, cursor);
    return r.supported ? { supported: true, data: r.data.map((x) => mapConversation(x, this.cfg.field_map, 'EFLOW')), nextCursor: r.nextCursor } : r;
  }
  async listOrders(range: DateRange, cursor: string | null): Promise<Supported<CanonicalOrder[]>> {
    const r = await this.src.list('orders', range, cursor);
    return r.supported ? { supported: true, data: r.data.map((x) => mapOrder(x, this.cfg.field_map, 'EFLOW', this.currency)), nextCursor: r.nextCursor } : r;
  }
  async getOrder(id: string): Promise<Supported<CanonicalOrder>> {
    const r = await this.src.get('order', id);
    return r.supported ? { supported: true, data: mapOrder(r.data, this.cfg.field_map, 'EFLOW', this.currency) } : r;
  }
  async listProducts() { return this.src.list('products', null, null); }
  async listCampaignAttribution(range: DateRange) { return this.src.list('campaign_attribution', range, null); }
  async listWebhookEvents() { return unsupported('Los eventos webhook se reciben en /webhooks/eflow y se leen del archivo de payloads.'); }
  healthCheck() { return this.src.health(); }
}

/** Modo sin API: los datos llegan por webhook oficial y/o importaciones CSV/XLSX. */
export class EflowImportAdapter implements EflowAdapter {
  constructor(public kind: 'EflowWebhookAdapter' | 'EflowCsvImportAdapter' | 'EflowManualImportAdapter') {}
  private no = async () => unsupported(`${this.kind}: datos se cargan desde Importaciones${this.kind === 'EflowWebhookAdapter' ? ' o webhooks' : ''}; no hay API consultable.`);
  listConversations = this.no as any; listOrders = this.no as any; getOrder = this.no as any; listProducts = this.no as any; listCampaignAttribution = this.no as any;
  async listWebhookEvents() { return this.kind === 'EflowWebhookAdapter' ? { supported: true as const, data: [] } : unsupported('Sin webhooks configurados'); }
  async healthCheck() { return { ok: true, detail: `${this.kind}: sin conexión API (por diseño)` }; }
}

// ---------------------------------------------------------------- Dropi
export interface DropiAdapter {
  kind: string;
  listOrders(range: DateRange, cursor: string | null): Promise<Supported<CanonicalOrder[]>>;
  getOrder(id: string): Promise<Supported<CanonicalOrder>>;
  listProducts(): Promise<Supported<any[]>>;
  healthCheck(): Promise<{ ok: boolean; detail: string }>;
}

/** Usar SOLO con endpoints/host/autenticación verificados en la documentación oficial de Dropi para la cuenta y país. */
export class DropiConfiguredApiAdapter implements DropiAdapter {
  kind = 'DropiConfiguredApiAdapter';
  private src: ConfiguredRestSource;
  constructor(private cfg: RestSourceConfig, token: string | null, private currency: string, f?: FetchLike) { this.src = new ConfiguredRestSource('Dropi', cfg, token, f); }
  async listOrders(range: DateRange, cursor: string | null): Promise<Supported<CanonicalOrder[]>> {
    const r = await this.src.list('orders', range, cursor);
    return r.supported ? { supported: true, data: r.data.map((x) => mapOrder(x, this.cfg.field_map, 'DROPI', this.currency)), nextCursor: r.nextCursor } : r;
  }
  async getOrder(id: string): Promise<Supported<CanonicalOrder>> {
    const r = await this.src.get('order', id);
    return r.supported ? { supported: true, data: mapOrder(r.data, this.cfg.field_map, 'DROPI', this.currency) } : r;
  }
  async listProducts() { return this.src.list('products', null, null); }
  healthCheck() { return this.src.health(); }
}

export class DropiImportAdapter implements DropiAdapter {
  kind = 'DropiCsvImportAdapter';
  private no = async () => unsupported('Dropi en modo importación: cargar exportaciones de pedidos y Wallet en Importaciones.');
  listOrders = this.no as any; getOrder = this.no as any; listProducts = this.no as any;
  async healthCheck() { return { ok: true, detail: 'Modo importación (sin API)' }; }
}
