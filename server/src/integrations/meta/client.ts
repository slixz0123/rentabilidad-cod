// Cliente de solo lectura para Meta Marketing API (Ads Insights).
// Basado en documentación oficial: /act_{id}/insights con level, time_increment, time_range, action_attribution_windows,
// action_report_time, use_account_attribution_setting; paginación por paging.next; reportes asíncronos (AdReportRun).
// La versión de Graph API NO se fija en código: META_GRAPH_VERSION.
import { AuthError, RateLimitError, type FetchLike, sleep } from '../common';
import { payloadHash } from '../../domain/util';

export interface MetaAttributionConfig {
  action_attribution_windows?: string[];        // p.ej. ["7d_click","1d_view"]; omitido => default de Meta
  use_account_attribution_setting?: boolean;
  action_report_time?: 'impression' | 'conversion' | 'mixed';
}

export const INSIGHT_FIELDS = [
  'account_id', 'account_currency', 'campaign_id', 'campaign_name', 'adset_id', 'adset_name', 'ad_id', 'ad_name', 'date_start', 'date_stop',
  'spend', 'impressions', 'reach', 'frequency', 'clicks', 'inline_link_clicks', 'ctr', 'cpc', 'cpm',
  'actions', 'action_values', 'cost_per_action_type', 'video_play_actions', 'video_thruplay_watched_actions',
];

// Códigos de throttling documentados por Meta (rate limiting de app/cuenta/BUC).
const THROTTLE_CODES = new Set([4, 17, 32, 613, 80000, 80001, 80002, 80003, 80004, 80005, 80006, 80008, 80009, 80014]);

export interface MetaClientOptions { baseUrl: string; version: string; accessToken: string; fetch?: FetchLike; onUsage?: (h: Record<string, string>) => void }

export class MetaClient {
  private f: FetchLike;
  constructor(private o: MetaClientOptions) {
    if (!o.version) throw new Error('META_GRAPH_VERSION no configurada (usar la versión vigente soportada por Meta, p.ej. v27.0).');
    if (!o.accessToken) throw new AuthError('Token de Meta no configurado (secret_ref del integration).');
    this.f = o.fetch ?? (globalThis.fetch as unknown as FetchLike);
  }

  private url(path: string, params: Record<string, unknown> = {}) {
    const u = new URL(`${this.o.baseUrl}/${this.o.version}/${path.replace(/^\//, '')}`);
    for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null) u.searchParams.set(k, typeof v === 'string' ? v : JSON.stringify(v));
    return u.toString();
  }

  async request(url: string, method = 'GET'): Promise<any> {
    // El token viaja en header Authorization (no en la URL, para que no quede en logs).
    const r = await this.f(url, { method, headers: { Authorization: `Bearer ${this.o.accessToken}` } });
    const usage: Record<string, string> = {};
    for (const h of ['x-business-use-case-usage', 'x-ad-account-usage', 'x-app-usage']) { const v = r.headers.get(h); if (v) usage[h] = v; }
    if (Object.keys(usage).length) this.o.onUsage?.(usage);
    const body = await r.json().catch(() => ({}));
    if (!r.ok || body?.error) {
      const e = body?.error ?? {};
      if (e.code === 190 || r.status === 401) throw new AuthError(`Meta: token inválido o vencido (code ${e.code ?? r.status}).`);
      if (r.status === 429 || THROTTLE_CODES.has(e.code) || e.is_transient) {
        let waitMs = 60_000;
        try {
          const buc = JSON.parse(usage['x-business-use-case-usage'] ?? '{}');
          const mins = Math.max(0, ...Object.values(buc).flat().map((x: any) => Number(x?.estimated_time_to_regain_access ?? 0)));
          if (mins > 0) waitMs = mins * 60_000;
        } catch { /* header ausente o no parseable */ }
        throw new RateLimitError(`Meta throttling (code ${e.code ?? r.status}): ${e.message ?? ''}`, waitMs);
      }
      throw new Error(`Meta API error ${r.status} code ${e.code ?? '?'}: ${e.message ?? 'desconocido'}`);
    }
    return body;
  }

  async getAccount(adAccountId: string) {
    return this.request(this.url(`act_${adAccountId.replace(/^act_/, '')}`, { fields: 'name,currency,timezone_name,account_status' }));
  }

  private insightParams(since: string, until: string, attr: MetaAttributionConfig) {
    return {
      level: 'ad', time_increment: '1', time_range: { since, until }, fields: INSIGHT_FIELDS.join(','), limit: '500',
      action_attribution_windows: attr.action_attribution_windows, use_account_attribution_setting: attr.use_account_attribution_setting === undefined ? undefined : String(attr.use_account_attribution_setting),
      action_report_time: attr.action_report_time,
    };
  }

  /** Consulta síncrona paginada (rangos cortos). */
  async *insights(adAccountId: string, since: string, until: string, attr: MetaAttributionConfig): AsyncGenerator<any[]> {
    let next: string | null = this.url(`act_${adAccountId.replace(/^act_/, '')}/insights`, this.insightParams(since, until, attr));
    while (next) {
      const page: any = await this.request(next);
      yield page.data ?? [];
      next = page.paging?.next ?? null;
    }
  }

  /** Reporte asíncrono (AdReportRun) para rangos largos: POST insights -> polling -> lectura paginada. */
  async *insightsAsync(adAccountId: string, since: string, until: string, attr: MetaAttributionConfig, pollMs = 5000, maxPolls = 120): AsyncGenerator<any[]> {
    const run = await this.request(this.url(`act_${adAccountId.replace(/^act_/, '')}/insights`, this.insightParams(since, until, attr)), 'POST');
    const id = run.report_run_id ?? run.id;
    for (let i = 0; i < maxPolls; i++) {
      const st = await this.request(this.url(id, { fields: 'async_status,async_percent_completion' }));
      if (st.async_status === 'Job Completed') break;
      if (st.async_status === 'Job Failed' || st.async_status === 'Job Skipped') throw new Error(`Reporte asíncrono de Meta falló: ${st.async_status}`);
      if (i === maxPolls - 1) throw new Error('Reporte asíncrono de Meta: tiempo de espera agotado');
      await sleep(pollMs);
    }
    let next: string | null = this.url(`${id}/insights`, { limit: '500' });
    while (next) {
      const page: any = await this.request(next);
      yield page.data ?? [];
      next = page.paging?.next ?? null;
    }
  }
}

export const attributionHash = (a: MetaAttributionConfig) => payloadHash({
  windows: a.action_attribution_windows ?? 'default', account: a.use_account_attribution_setting ?? false, report_time: a.action_report_time ?? 'default',
}).slice(0, 16);

const num = (v: any) => (v === undefined || v === null || v === '' ? null : Number(v));
const sumActions = (list: any[] | undefined, types: string[]) => {
  if (!Array.isArray(list)) return null;
  const xs = list.filter((a) => types.includes(a.action_type));
  return xs.length ? xs.reduce((s, a) => s + Number(a.value ?? 0), 0) : 0;
};

export interface ParseOptions { conversationActionTypes: string[]; conversionValueActionTypes: string[]; videoViewActionType: string }

/** Convierte una fila de Ads Insights al formato canónico. */
export function parseInsightRow(row: any, opts: ParseOptions) {
  return {
    adAccountId: String(row.account_id), currency: row.account_currency, date: row.date_start,
    campaignExternalId: String(row.campaign_id), campaignName: row.campaign_name, adsetExternalId: String(row.adset_id), adsetName: row.adset_name,
    adExternalId: String(row.ad_id), adName: row.ad_name,
    spend: Number(row.spend ?? 0), impressions: Number(row.impressions ?? 0), reach: num(row.reach), frequency: num(row.frequency), clicks: num(row.clicks),
    inlineLinkClicks: num(row.inline_link_clicks), ctr: num(row.ctr), cpc: num(row.cpc), cpm: num(row.cpm),
    video3s: sumActions(row.actions, [opts.videoViewActionType]),           // 3-second video plays = actions:video_view
    videoPlays: sumActions(row.video_play_actions, ['video_view']),
    thruplays: sumActions(row.video_thruplay_watched_actions, ['video_view']),
    metaConversations: sumActions(row.actions, opts.conversationActionTypes),
    metaConversionValue: sumActions(row.action_values, opts.conversionValueActionTypes),
    actions: row.actions ?? null, actionValues: row.action_values ?? null, costPerActionType: row.cost_per_action_type ?? null, raw: row,
  };
}
