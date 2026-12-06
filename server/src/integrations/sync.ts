// Orquestación de sincronizaciones: polling incremental + reconciliación; webhooks nunca son la única fuente.
import crypto from 'node:crypto';
import type { Db } from '../db/pool';
import { one, q } from '../db/pool';
import { config, readSecret } from '../config';
import { getBiz, ingestAdInsight, ingestConversation, ingestOrder, recordSourceEvent, type Biz } from '../domain/ingest';
import { MetaClient, attributionHash, parseInsightRow, type MetaAttributionConfig } from './meta/client';
import { AuthError, RateLimitError, UnsupportedError, type FetchLike, getPath } from './common';
import { DropiConfiguredApiAdapter, DropiImportAdapter, EflowImportAdapter, EflowOfficialApiAdapter, type DropiAdapter, type EflowAdapter } from './adapters';
import { mapConversation, mapOrder, type RestSourceConfig } from './rest/configured';
import { recomputeAttributions } from '../reconciliation/attribution';

export interface Integration { id: string; business_id: string; provider: string; adapter_kind: string; status: string; config: any; secret_ref: string | null; last_success_at: string | null }

async function startRun(db: Db, integ: Integration, entity: string, cursor: string | null) {
  const r = await one<any>(db, `INSERT INTO integration_sync_run (integration_id, entity, sync_cursor) VALUES ($1,$2,$3) RETURNING id`, [integ.id, entity, cursor]);
  await q(db, 'UPDATE integration SET last_attempt_at=now() WHERE id=$1', [integ.id]);
  return r.id as string;
}
async function finishRun(db: Db, integ: Integration, runId: string, st: { status: string; received: number; created: number; updated: number; failed: number; error?: string | null; nextCursor?: string | null }) {
  await q(db, `UPDATE integration_sync_run SET status=$2, records_received=$3, records_created=$4, records_updated=$5, records_failed=$6, error=$7, next_cursor=$8, finished_at=now() WHERE id=$1`,
    [runId, st.status, st.received, st.created, st.updated, st.failed, st.error ?? null, st.nextCursor ?? null]);
  if (st.status === 'SUCCESS') await q(db, `UPDATE integration SET last_success_at=now(), last_error=NULL, status='CONNECTED' WHERE id=$1`, [integ.id]);
  else if (st.status === 'PARTIAL') await q(db, `UPDATE integration SET last_success_at=now(), last_error=$2, status='PARTIAL' WHERE id=$1`, [integ.id, st.error ?? null]);
  else if (st.status === 'FAILED') await q(db, `UPDATE integration SET last_error=$2, status=$3 WHERE id=$1`, [integ.id, st.error ?? null, /token|autentic|credencial/i.test(st.error ?? '') ? 'PENDING_AUTHORIZATION' : 'ERROR']);
}

const isoDate = (d: Date) => d.toISOString().slice(0, 10);
const addDays = (s: string, n: number) => isoDate(new Date(Date.parse(s) + n * 86400e3));
const todayIn = (tz: string) => new Intl.DateTimeFormat('en-CA', { timeZone: tz }).format(new Date());

// ---------------------------------------------------------------- META
export async function syncMeta(db: Db, integ: Integration, opts: { fetch?: FetchLike; since?: string; until?: string } = {}) {
  const biz = await getBiz(db, integ.business_id);
  const cfg = integ.config ?? {};
  const accounts: string[] = cfg.ad_account_ids ?? [];
  if (!accounts.length) throw new Error('Meta: no hay ad_account_ids configurados.');
  const attr: MetaAttributionConfig = cfg.attribution ?? {};
  const hash = attributionHash(attr);
  const parseOpts = {
    conversationActionTypes: cfg.conversation_action_types ?? ['onsite_conversion.messaging_conversation_started_7d'],
    conversionValueActionTypes: cfg.conversion_value_action_types ?? ['purchase', 'offsite_conversion.fb_pixel_purchase'],
    videoViewActionType: cfg.video_view_action_type ?? 'video_view',
  };
  const client = new MetaClient({ baseUrl: config.metaGraphBaseUrl, version: cfg.graph_version ?? config.metaGraphVersion, accessToken: readSecret(integ.secret_ref) ?? '', fetch: opts.fetch,
    onUsage: (u) => q(db, `UPDATE integration SET capabilities = capabilities || jsonb_build_object('last_usage_headers', $2::jsonb, 'usage_at', now()) WHERE id=$1`, [integ.id, JSON.stringify(u)]).catch(() => undefined) });
  const totals = { received: 0, created: 0, updated: 0, failed: 0 };
  const runId = await startRun(db, integ, 'ad_insight_daily', integ.last_success_at);
  try {
    for (const acct of accounts) {
      const info = await client.getAccount(acct);
      const tz = info.timezone_name ?? null;
      const until = opts.until ?? todayIn(tz ?? biz.timezone);
      // Recarga rolling de N días: Meta puede corregir conversiones atribuidas posteriormente.
      const rolling = Number(cfg.rolling_days ?? 7);
      const since = opts.since ?? (integ.last_success_at ? addDays(until, -rolling) : addDays(until, -Number(cfg.initial_backfill_days ?? 30)));
      const days = (Date.parse(until) - Date.parse(since)) / 86400e3;
      const gen = days > Number(cfg.async_threshold_days ?? 31) ? client.insightsAsync(acct, since, until, attr) : client.insights(acct, since, until, attr);
      for await (const page of gen) {
        for (const row of page) {
          totals.received++;
          try {
            const p = parseInsightRow(row, parseOpts);
            const r = await ingestAdInsight(db, biz, { ...p, accountTimezone: tz, attributionConfig: { ...attr, parse: parseOpts }, attributionConfigHash: hash, currency: p.currency ?? info.currency });
            if (r === 'created') totals.created++; else if (r === 'updated') totals.updated++;
          } catch (e) { totals.failed++; }
        }
      }
    }
    if (!biz.settings?.primary_attribution_hash) await q(db, `UPDATE business SET settings = settings || jsonb_build_object('primary_attribution_hash', $2::text) WHERE id=$1`, [biz.id, hash]);
    await finishRun(db, integ, runId, { status: totals.failed ? 'PARTIAL' : 'SUCCESS', ...totals, error: totals.failed ? `${totals.failed} filas con error` : null });
    await recomputeAttributions(db, await getBiz(db, biz.id));
    return totals;
  } catch (e: any) {
    await finishRun(db, integ, runId, { status: 'FAILED', ...totals, error: e.message });
    throw e;
  }
}

// ---------------------------------------------------------------- Dropi / eFlow
export function dropiAdapter(integ: Integration, currency: string, f?: FetchLike): DropiAdapter {
  if (integ.adapter_kind === 'DropiConfiguredApiAdapter') return new DropiConfiguredApiAdapter(integ.config.rest as RestSourceConfig, readSecret(integ.secret_ref), currency, f);
  return new DropiImportAdapter();
}
export function eflowAdapter(integ: Integration, currency: string, f?: FetchLike): EflowAdapter {
  if (integ.adapter_kind === 'EflowOfficialApiAdapter') return new EflowOfficialApiAdapter(integ.config.rest as RestSourceConfig, readSecret(integ.secret_ref), currency, f);
  return new EflowImportAdapter((integ.adapter_kind as any) ?? 'EflowCsvImportAdapter');
}

async function drain<T>(db: Db, integ: Integration, entity: string, fetchPage: (cursor: string | null) => Promise<{ supported: boolean; data?: T[]; nextCursor?: string | null; reason?: string }>,
  handle: (x: T) => Promise<boolean>) {
  const runId = await startRun(db, integ, entity, null);
  const t = { received: 0, created: 0, updated: 0, failed: 0 };
  let cursor: string | null = null; let pages = 0;
  try {
    do {
      const r = await fetchPage(cursor);
      if (!r.supported) { await finishRun(db, integ, runId, { status: 'UNSUPPORTED', ...t, error: r.reason }); return { unsupported: r.reason }; }
      for (const x of r.data ?? []) { t.received++; try { (await handle(x)) ? t.created++ : t.updated++; } catch { t.failed++; } }
      cursor = r.nextCursor ?? null;
      if (++pages > 10000) throw new Error('Paginación sin fin detectada');
    } while (cursor);
    await finishRun(db, integ, runId, { status: t.failed ? 'PARTIAL' : 'SUCCESS', ...t, error: t.failed ? `${t.failed} registros con error` : null });
    return t;
  } catch (e: any) { await finishRun(db, integ, runId, { status: 'FAILED', ...t, error: e.message, nextCursor: cursor }); throw e; }
}

export async function syncDropi(db: Db, integ: Integration, opts: { fetch?: FetchLike; from?: string; to?: string } = {}) {
  const biz = await getBiz(db, integ.business_id);
  const ad = dropiAdapter(integ, biz.currency, opts.fetch);
  const lookback = Number(integ.config?.reconcile_lookback_days ?? 45); // pedidos abiertos cambian de estado durante semanas
  const range = { from: opts.from ?? addDays(isoDate(new Date()), -lookback), to: opts.to ?? new Date().toISOString() };
  return drain(db, integ, 'orders', (c) => ad.listOrders(range, c), async (o) => (await ingestOrder(db, biz, o)).created);
}

export async function syncEflow(db: Db, integ: Integration, opts: { fetch?: FetchLike; from?: string; to?: string } = {}) {
  const biz = await getBiz(db, integ.business_id);
  const ad = eflowAdapter(integ, biz.currency, opts.fetch);
  const range = { from: opts.from ?? addDays(isoDate(new Date()), -Number(integ.config?.reconcile_lookback_days ?? 14)), to: opts.to ?? new Date().toISOString() };
  const conv = await drain(db, integ, 'conversations', (c) => ad.listConversations(range, c), async (x) => (await ingestConversation(db, biz, x)).created);
  const ord = await drain(db, integ, 'orders', (c) => ad.listOrders(range, c), async (o) => (await ingestOrder(db, biz, o)).created);
  return { conversations: conv, orders: ord };
}

// ---------------------------------------------------------------- Webhooks
/** Verificación estricta: firma HMAC si el proveedor la documenta; si no, token secreto en la URL. Sin ninguna => rechazo. */
export function verifyWebhook(rest: RestSourceConfig | undefined, secret: string | null, rawBody: string, headers: Record<string, any>, query: Record<string, any>): { ok: boolean; reason?: string } {
  const wh = rest?.webhook;
  if (!wh || !secret) return { ok: false, reason: 'Webhook no configurado (sin firma ni token verificables)' };
  if (wh.signature_header) {
    const got = String(headers[wh.signature_header.toLowerCase()] ?? '').replace(/^sha256=/, '');
    const exp = crypto.createHmac('sha256', secret).update(rawBody).digest(wh.signature_encoding ?? 'hex');
    const a = Buffer.from(got), b = Buffer.from(exp);
    return a.length === b.length && crypto.timingSafeEqual(a, b) ? { ok: true } : { ok: false, reason: 'Firma inválida' };
  }
  if (wh.token_param) {
    const got = Buffer.from(String(query[wh.token_param] ?? '')), exp = Buffer.from(secret);
    return got.length === exp.length && crypto.timingSafeEqual(got, exp) ? { ok: true } : { ok: false, reason: 'Token inválido' };
  }
  return { ok: false, reason: 'Webhook sin método de verificación' };
}

export async function receiveWebhook(db: Db, integ: Integration, payload: any) {
  const wh = (integ.config?.rest as RestSourceConfig | undefined)?.webhook ?? {};
  const ev = await recordSourceEvent(db, integ.business_id, {
    source: integ.provider, eventType: String(getPath(payload, wh.event_type_path) ?? 'webhook'), payload,
    providerEventId: getPath(payload, wh.event_id_path) ? String(getPath(payload, wh.event_id_path)) : null,
    externalId: getPath(payload, integ.config?.rest?.field_map?.external_id) ?? null,
  });
  return ev;
}

/** Procesa un evento crudo persistido. Idempotente: reprocesar no duplica (la ingesta canónica es idempotente). */
export async function processSourceEvent(db: Db, eventId: string) {
  const ev = await one<any>(db, 'SELECT * FROM source_event WHERE id=$1', [eventId]);
  if (!ev || ev.process_status === 'PROCESSED') return;
  const integ = await one<Integration>(db, 'SELECT * FROM integration WHERE business_id=$1 AND provider=$2', [ev.business_id, ev.source_system]);
  const biz: Biz = await getBiz(db, ev.business_id);
  try {
    const fm = integ?.config?.rest?.field_map;
    if (!fm) throw new UnsupportedError('process', 'field_map no configurado');
    if (fm.conversation_id && getPath(ev.payload, fm.conversation_id) && !getPath(ev.payload, fm.cod_amount)) await ingestConversation(db, biz, mapConversation(ev.payload, fm, ev.source_system));
    else await ingestOrder(db, biz, mapOrder(ev.payload, fm, ev.source_system, biz.currency));
    await q(db, `UPDATE source_event SET process_status='PROCESSED', processed_at=now(), attempts=attempts+1, process_error=NULL WHERE id=$1`, [eventId]);
  } catch (e: any) {
    await q(db, `UPDATE source_event SET process_status=CASE WHEN attempts+1 >= 6 THEN 'DEAD' ELSE 'FAILED' END, attempts=attempts+1, process_error=$2 WHERE id=$1`, [eventId, e.message]);
    throw e;
  }
}

export { AuthError, RateLimitError };
