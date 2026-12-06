import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify';
import multipart from '@fastify/multipart';
import fstatic from '@fastify/static';
import path from 'node:path';
import fs from 'node:fs';
import { z } from 'zod';
import { pool, one, q, tx } from '../db/pool';
import { migrate } from '../db/migrate';
import { config, envToBusinessEnv, readSecret } from '../config';
import { sha256, normStatusKey } from '../domain/util';
import { approveAlias, audit, getBiz, linkOrders, rebuildOrderProjection, type Biz } from '../domain/ingest';
import { resolveIssue, sweepQuality } from '../domain/quality';
import { applyDerivedCosts } from '../finance/costEngine';
import { campaignsReport, composition, expectedProfit, funnel, logisticsReport, productsReport, summary, type Filter } from '../analytics/core';
import { evaluateAlerts, ensureDefaultRules } from '../analytics/alerts';
import { buildExport } from '../analytics/export';
import { commitBatch, createPreview, IMPORT_KINDS } from '../integrations/imports/imports';
import { dropiAdapter, eflowAdapter, receiveWebhook, syncDropi, syncEflow, syncMeta, verifyWebhook, type Integration } from '../integrations/sync';
import { MetaClient } from '../integrations/meta/client';
import { enqueue } from '../jobs/queue';
import { runScenario, sensitivityGrid, type ScenarioInput } from '../../../shared/calculator';
import { METRICS } from '../../../shared/definitions';
import { NORMALIZED_STATUSES } from '../../../shared/statuses';

type Role = 'OWNER' | 'ADMIN' | 'ANALYST' | 'LOGISTICS' | 'VIEWER';
const PERMS: Record<string, Role[]> = {
  read: ['OWNER', 'ADMIN', 'ANALYST', 'LOGISTICS', 'VIEWER'],
  'logistics.write': ['OWNER', 'ADMIN', 'LOGISTICS'],
  'mapping.write': ['OWNER', 'ADMIN', 'ANALYST'],
  'import.write': ['OWNER', 'ADMIN', 'ANALYST'],
  'integration.write': ['OWNER', 'ADMIN'],
  'settings.write': ['OWNER', 'ADMIN'],
};
interface Ctx { user: { id: string; email: string; role: Role }; biz: Biz }
declare module 'fastify' { interface FastifyRequest { ctx: Ctx } }

// Rate limiting simple por API key (token bucket en memoria; usar Redis en despliegues multi-réplica).
const buckets = new Map<string, { tokens: number; at: number }>();
function allow(key: string, perMin = 240) {
  const now = Date.now();
  const b = buckets.get(key) ?? { tokens: perMin, at: now };
  b.tokens = Math.min(perMin, b.tokens + ((now - b.at) / 60000) * perMin); b.at = now;
  if (b.tokens < 1) { buckets.set(key, b); return false; }
  b.tokens -= 1; buckets.set(key, b); return true;
}

function filterFrom(qs: any, biz: Biz): Filter {
  const s = z.object({
    from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(), to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    cohort: z.enum(['created', 'confirmed', 'dispatched', 'delivered']).default('created'),
    basis: z.enum(['settled', 'collected', 'delivered']).default('settled'),
    estimated: z.enum(['0', '1']).default('0'), productId: z.string().uuid().optional(), campaignId: z.string().uuid().optional(),
  }).parse(qs ?? {});
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: biz.timezone }).format(new Date());
  const from = s.from ?? new Intl.DateTimeFormat('en-CA', { timeZone: biz.timezone }).format(new Date(Date.now() - 29 * 86400e3));
  return { from, to: s.to ?? today, cohort: s.cohort, basis: s.basis, includeEstimatedAttribution: s.estimated === '1', productId: s.productId, campaignId: s.campaignId };
}

export async function buildServer() {
  const app = Fastify({ logger: { level: process.env.LOG_LEVEL ?? 'info', redact: ['req.headers.authorization', 'req.query.token'] }, bodyLimit: 25 * 1024 * 1024 });
  await app.register(multipart, { limits: { fileSize: 25 * 1024 * 1024 } });

  // Raw body para verificar firmas de webhooks.
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => {
    (req as any).rawBody = body;
    try { done(null, body ? JSON.parse(body as string) : {}); } catch (e: any) { e.statusCode = 400; done(e, undefined); }
  });

  app.addHook('onSend', async (_req, reply) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('X-Frame-Options', 'DENY');
    reply.header('Referrer-Policy', 'no-referrer');
    reply.header('Content-Security-Policy', "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'");
  });

  const auth = (perm: keyof typeof PERMS) => async (req: FastifyRequest, reply: FastifyReply) => {
    const h = req.headers.authorization ?? '';
    const key = h.startsWith('Bearer ') ? h.slice(7) : '';
    if (!key) return reply.code(401).send({ error: 'No autenticado' });
    if (!allow(sha256(key))) return reply.code(429).send({ error: 'Demasiadas solicitudes' });
    const u = await one<any>(pool, 'SELECT id, email, role, business_id FROM app_user WHERE api_key_hash=$1 AND active', [sha256(key)]);
    if (!u) return reply.code(401).send({ error: 'Credencial inválida' });
    if (!PERMS[perm].includes(u.role)) return reply.code(403).send({ error: `Rol ${u.role} sin permiso ${perm}` });
    const biz = await getBiz(pool, u.business_id);
    req.ctx = { user: { id: u.id, email: u.email, role: u.role }, biz };
  };
  const R = auth('read');

  app.setErrorHandler((err: any, req, reply) => {
    if (err instanceof z.ZodError) return reply.code(400).send({ error: 'Parámetros inválidos', details: err.issues });
    req.log.error({ err: err.message }, 'request error');
    reply.code(err.statusCode && err.statusCode < 500 ? err.statusCode : 500).send({ error: err.statusCode && err.statusCode < 500 ? err.message : 'Error interno', detail: err.statusCode ? undefined : err.message });
  });

  app.get('/healthz', async () => { await pool.query('SELECT 1'); return { ok: true, env: config.appEnv }; });

  // ------------------------------------------------------------ contexto
  app.get('/api/v1/me', { preHandler: R }, async (req) => {
    const { biz, user } = req.ctx;
    const b = await one<any>(pool, 'SELECT id, name, country, currency, timezone, locale, environment FROM business WHERE id=$1', [biz.id]);
    const integrations = await q<any>(pool, 'SELECT provider, adapter_kind, status, last_success_at, last_attempt_at, last_error FROM integration WHERE business_id=$1', [biz.id]);
    return { user, business: b, is_demo: b.environment === 'DEMO', integrations };
  });
  app.get('/api/v1/definitions', { preHandler: R }, async () => ({ metrics: METRICS, statuses: NORMALIZED_STATUSES }));

  // ------------------------------------------------------------ analítica
  app.get('/api/v1/summary', { preHandler: R }, async (req) => summary(pool, req.ctx.biz, filterFrom(req.query, req.ctx.biz)));
  app.get('/api/v1/funnel', { preHandler: R }, async (req) => funnel(pool, req.ctx.biz, filterFrom(req.query, req.ctx.biz)));
  app.get('/api/v1/products/report', { preHandler: R }, async (req) => productsReport(pool, req.ctx.biz, filterFrom(req.query, req.ctx.biz)));
  app.get('/api/v1/campaigns', { preHandler: R }, async (req) => campaignsReport(pool, req.ctx.biz, filterFrom(req.query, req.ctx.biz)));
  app.get('/api/v1/composition', { preHandler: R }, async (req) => composition(pool, req.ctx.biz, filterFrom(req.query, req.ctx.biz)));
  app.get('/api/v1/forecast', { preHandler: R }, async (req) => expectedProfit(pool, req.ctx.biz, filterFrom(req.query, req.ctx.biz)));
  app.get('/api/v1/logistics', { preHandler: R }, async (req) => {
    const qs: any = req.query ?? {};
    const r = await logisticsReport(pool, req.ctx.biz, { ...filterFrom({ from: qs.from, to: qs.to, cohort: qs.cohort, productId: qs.productId }, req.ctx.biz), carrier: qs.carrier, city: qs.city, province: qs.province, status: qs.status, minAttempts: qs.minAttempts ? Number(qs.minAttempts) : undefined, aging: qs.aging, limit: qs.limit, offset: qs.offset });
    if (!['OWNER', 'ADMIN', 'LOGISTICS'].includes(req.ctx.user.role)) r.rows.forEach((x: any) => { x.customer = x.customer ? '••••' : null; });
    return r;
  });
  app.get('/api/v1/snapshots', { preHandler: R }, async (req) => q(pool, 'SELECT snapshot_date, captured_at, metrics FROM daily_business_snapshot WHERE business_id=$1 ORDER BY snapshot_date DESC, captured_at DESC LIMIT 120', [req.ctx.biz.id]));

  app.post('/api/v1/calculator', { preHandler: R }, async (req) => {
    const n = z.number().finite();
    const inp = z.object({ price: n, productCostSuccess: n, productCostFailNet: n, shippingSuccess: n, failureLogisticsCost: n, recoveriesOnFail: n, codFee: n, taxesOnDelivery: n,
      otherCostsSuccess: n, deliveryRate: n.min(0).max(1), cpa: n, redeliveryShareOfFailures: n.min(0).max(1), redeliverySuccess: n.min(0).max(1), redeliveryCost: n, redeliveryExtraFailCost: n }).parse(req.body) as ScenarioInput;
    const rates = [0.4, 0.5, 0.6, 0.7, 0.8, 0.9];
    const cpas = [4, 6, 8, 10, 12, 15, 20];
    return { result: runScenario(inp), sensitivity: { rates, cpas, grid: sensitivityGrid(inp, rates, cpas) } };
  });

  // ------------------------------------------------------------ pedidos
  app.get('/api/v1/orders/:id', { preHandler: R }, async (req) => {
    const id = z.string().uuid().parse((req.params as any).id);
    const bid = req.ctx.biz.id;
    const o = await one<any>(pool, 'SELECT * FROM orders WHERE id=$1 AND business_id=$2', [id, bid]);
    if (!o) throw Object.assign(new Error('No encontrado'), { statusCode: 404 });
    const [refs, items, events, shipments, costs, settlements, attribution, sale] = await Promise.all([
      q(pool, 'SELECT source_system, external_id, external_updated_at FROM order_external_reference WHERE order_id=$1', [id]),
      q(pool, 'SELECT it.*, p.name product_name, p.sku FROM order_item it LEFT JOIN product p ON p.id=it.product_id WHERE order_id=$1', [id]),
      q(pool, 'SELECT source_system, source_status, normalized_status, event_time, received_at FROM logistics_event WHERE order_id=$1 ORDER BY event_time', [id]),
      q(pool, 'SELECT s.*, (SELECT json_agg(a ORDER BY a.delivery_attempt_number) FROM shipment_attempt a WHERE a.shipment_id=s.id) attempts FROM shipment s WHERE order_id=$1 ORDER BY shipment_sequence', [id]),
      q(pool, 'SELECT cost_type, amount, is_actual, is_estimated, recovered_amount, source, source_reference, superseded_by, incurred_at, notes FROM order_cost WHERE order_id=$1 ORDER BY incurred_at', [id]),
      q(pool, 'SELECT * FROM cod_settlement WHERE order_id=$1', [id]),
      one(pool, 'SELECT a.*, ad.name ad_name, ad.external_id ad_external_id FROM order_attribution a LEFT JOIN ad ON ad.id=a.chosen_ad_id WHERE order_id=$1', [id]),
      q(pool, 'SELECT id, order_kind, created_at_source, status_normalized FROM orders WHERE economic_sale_id=$1 ORDER BY created_at_source', [o.economic_sale_id]),
    ]);
    return { order: o, refs, items, events, shipments, costs, settlements, attribution, economic_sale: sale };
  });
  app.post('/api/v1/orders/:id/link', { preHandler: auth('logistics.write') }, async (req) => {
    const id = z.string().uuid().parse((req.params as any).id);
    const b = z.object({ root_order_id: z.string().uuid(), relation: z.enum(['REDELIVERY', 'DUPLICATE']) }).parse(req.body);
    await tx((c) => linkOrders(c, req.ctx.biz.id, id, b.root_order_id, b.relation, req.ctx.user.email));
    return { ok: true };
  });

  // ------------------------------------------------------------ productos y mapeos
  app.get('/api/v1/products', { preHandler: R }, async (req) => q(pool, 'SELECT * FROM product WHERE business_id=$1 ORDER BY name', [req.ctx.biz.id]));
  app.post('/api/v1/products', { preHandler: auth('mapping.write') }, async (req) => {
    const b = z.object({ sku: z.string().min(1), name: z.string().min(1), default_unit_cost: z.number().nonnegative().nullable().optional(), product_cost_recoverable_on_return: z.boolean().optional() }).parse(req.body);
    const p = await one<any>(pool, `INSERT INTO product (business_id, sku, name, default_unit_cost, cost_source, product_cost_recoverable_on_return) VALUES ($1,$2,$3,$4,'manual',COALESCE($5,true))
      ON CONFLICT (business_id, sku) DO UPDATE SET name=EXCLUDED.name, default_unit_cost=EXCLUDED.default_unit_cost, product_cost_recoverable_on_return=COALESCE($5, product.product_cost_recoverable_on_return) RETURNING *`,
      [req.ctx.biz.id, b.sku, b.name, b.default_unit_cost ?? null, b.product_cost_recoverable_on_return ?? null]);
    const orders = await q<any>(pool, 'SELECT DISTINCT order_id FROM order_item WHERE product_id=$1', [p.id]);
    for (const o of orders) await applyDerivedCosts(pool, o.order_id);
    await sweepQuality(pool, req.ctx.biz.id);
    await audit(pool, req.ctx.biz.id, req.ctx.user.email, 'product.upsert', 'product', p.id, null, b);
    return p;
  });
  app.get('/api/v1/mappings/pending', { preHandler: R }, async (req) => {
    const bid = req.ctx.biz.id;
    const skus = await q(pool, `SELECT a.*, p.name suggested_name, (SELECT count(*) FROM order_item i WHERE i.sku_alias_id=a.id)::int affected_items
      FROM sku_alias a LEFT JOIN product p ON p.id=a.suggested_product_id WHERE a.business_id=$1 AND a.status='PENDING' ORDER BY affected_items DESC`, [bid]);
    const statuses = await q(pool, `SELECT source_system, upper(trim(source_status)) source_status, count(*)::int events FROM logistics_event WHERE business_id=$1 AND normalized_status IS NULL GROUP BY 1,2 ORDER BY 3 DESC`, [bid]);
    const statusMappings = await q(pool, 'SELECT * FROM status_mapping WHERE business_id=$1 ORDER BY source_system, source_status', [bid]);
    return { skus, statuses, status_mappings: statusMappings, normalized_statuses: NORMALIZED_STATUSES };
  });
  app.post('/api/v1/mappings/sku/:id/approve', { preHandler: auth('mapping.write') }, async (req) => {
    const id = z.string().uuid().parse((req.params as any).id);
    const b = z.object({ product_id: z.string().uuid() }).parse(req.body);
    await tx((c) => approveAlias(c, req.ctx.biz.id, id, b.product_id, req.ctx.user.email));
    return { ok: true };
  });
  app.post('/api/v1/mappings/sku/:id/reject', { preHandler: auth('mapping.write') }, async (req) => {
    const id = z.string().uuid().parse((req.params as any).id);
    await q(pool, `UPDATE sku_alias SET status='REJECTED', reviewed_by=$3, reviewed_at=now() WHERE id=$1 AND business_id=$2`, [id, req.ctx.biz.id, req.ctx.user.email]);
    return { ok: true };
  });
  app.put('/api/v1/status-mappings', { preHandler: auth('mapping.write') }, async (req) => {
    const b = z.object({ source_system: z.string().min(1), source_status: z.string().min(1), normalized_status: z.enum(NORMALIZED_STATUSES) }).parse(req.body);
    const bid = req.ctx.biz.id; const key = normStatusKey(b.source_status);
    const affected = await tx(async (c) => {
      await q(c, `INSERT INTO status_mapping (business_id, source_system, source_status, normalized_status) VALUES ($1,$2,$3,$4)
        ON CONFLICT (business_id, source_system, source_status) DO UPDATE SET normalized_status=EXCLUDED.normalized_status`, [bid, b.source_system, key, b.normalized_status]);
      const rows = await q<any>(c, `UPDATE logistics_event SET normalized_status=$4 WHERE business_id=$1 AND source_system=$2 AND upper(trim(regexp_replace(source_status,'\\s+',' ','g')))=$3 RETURNING order_id`, [bid, b.source_system, key, b.normalized_status]);
      const ids = [...new Set(rows.map((r) => r.order_id))];
      for (const id of ids) { await rebuildOrderProjection(c, req.ctx.biz, id); await applyDerivedCosts(c, id); }
      await resolveIssue(c, bid, 'UNKNOWN_LOGISTIC_STATUS', 'status', `${b.source_system}:${key}`);
      await audit(c, bid, req.ctx.user.email, 'status_mapping.upsert', 'status_mapping', key, null, b);
      return ids.length;
    });
    return { ok: true, orders_recomputed: affected };
  });

  app.get('/api/v1/ad-product-mappings', { preHandler: R }, async (req) => q(pool, `SELECT m.*, p.name product_name, ad.name ad_name, ad.external_id ad_external_id, c.name campaign_name
    FROM ad_product_mapping m LEFT JOIN product p ON p.id=m.product_id LEFT JOIN ad ON ad.id=m.ad_id LEFT JOIN campaign c ON c.id=m.campaign_id WHERE m.business_id=$1 ORDER BY m.created_at DESC`, [req.ctx.biz.id]));
  app.get('/api/v1/ads', { preHandler: R }, async (req) => q(pool, `SELECT ad.id, ad.external_id, ad.name, c.id campaign_id, c.name campaign_name,
      (SELECT count(*) FROM ad_product_mapping m WHERE m.ad_id=ad.id OR (m.ad_id IS NULL AND m.campaign_id=ad.campaign_id))::int mappings
    FROM ad JOIN campaign c ON c.id=ad.campaign_id WHERE ad.business_id=$1 ORDER BY c.name, ad.name`, [req.ctx.biz.id]));
  app.post('/api/v1/ad-product-mappings', { preHandler: auth('mapping.write') }, async (req) => {
    const b = z.object({ ad_id: z.string().uuid().nullable().optional(), campaign_id: z.string().uuid().nullable().optional(), product_id: z.string().uuid().nullable().optional(),
      allocation_method: z.enum(['deterministic_single_product', 'eflow_attributed_product', 'landing_page_sku', 'utm_or_referral', 'manual_mapping', 'proportional_orders', 'proportional_revenue', 'unallocated']),
      allocation_weight: z.number().min(0).max(1).nullable().optional(), valid_from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), valid_to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
      confidence: z.number().min(0).max(1).optional() }).parse(req.body);
    if (!b.ad_id && !b.campaign_id) throw Object.assign(new Error('Debe indicar anuncio o campaña'), { statusCode: 400 });
    const fixed = !['proportional_orders', 'proportional_revenue', 'unallocated'].includes(b.allocation_method);
    if (fixed && !b.product_id) throw Object.assign(new Error('Método determinístico requiere producto'), { statusCode: 400 });
    if (fixed) {
      const overlap = await one<any>(pool, `SELECT COALESCE(sum(COALESCE(allocation_weight,1)),0)::float8 w FROM ad_product_mapping WHERE business_id=$1 AND ad_id IS NOT DISTINCT FROM $2 AND campaign_id IS NOT DISTINCT FROM $3
        AND allocation_method NOT IN ('proportional_orders','proportional_revenue','unallocated') AND valid_from <= COALESCE($5::date,'9999-12-31') AND COALESCE(valid_to,'9999-12-31') >= $4::date`,
        [req.ctx.biz.id, b.ad_id ?? null, b.campaign_id ?? null, b.valid_from, b.valid_to ?? null]);
      if (overlap.w + (b.allocation_weight ?? 1) > 1.000001) throw Object.assign(new Error(`Los pesos superarían 100% (${((overlap.w + (b.allocation_weight ?? 1)) * 100).toFixed(1)}%) para el periodo. Cierre el mapeo anterior (valid_to) primero.`), { statusCode: 409 });
    }
    const r = await one(pool, `INSERT INTO ad_product_mapping (business_id, ad_id, campaign_id, product_id, allocation_method, allocation_weight, valid_from, valid_to, confidence, mapping_source, reviewed_by)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'manual',$10) RETURNING *`, [req.ctx.biz.id, b.ad_id ?? null, b.campaign_id ?? null, b.product_id ?? null, b.allocation_method,
      fixed ? (b.allocation_weight ?? 1) : null, b.valid_from, b.valid_to ?? null, b.confidence ?? 1, req.ctx.user.email]);
    await audit(pool, req.ctx.biz.id, req.ctx.user.email, 'ad_product_mapping.create', 'ad_product_mapping', (r as any).id, null, b);
    return r;
  });
  app.post('/api/v1/ad-product-mappings/:id/close', { preHandler: auth('mapping.write') }, async (req) => {
    const id = z.string().uuid().parse((req.params as any).id);
    const b = z.object({ valid_to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) }).parse(req.body);
    await q(pool, 'UPDATE ad_product_mapping SET valid_to=$3 WHERE id=$1 AND business_id=$2', [id, req.ctx.biz.id, b.valid_to]);
    await audit(pool, req.ctx.biz.id, req.ctx.user.email, 'ad_product_mapping.close', 'ad_product_mapping', id, null, b);
    return { ok: true };
  });

  // ------------------------------------------------------------ liquidaciones
  app.get('/api/v1/settlements', { preHandler: R }, async (req) => {
    const f = filterFrom(req.query, req.ctx.biz);
    const bid = req.ctx.biz.id, tz = req.ctx.biz.timezone;
    const rows = await q(pool, `SELECT s.*, (SELECT string_agg(x.source_system||':'||x.external_id, ', ') FROM order_external_reference x WHERE x.order_id=s.order_id) order_refs
      FROM cod_settlement s WHERE s.business_id=$1 AND (s.settled_at AT TIME ZONE $2)::date BETWEEN $3 AND $4 ORDER BY s.settled_at DESC LIMIT 2000`, [bid, tz, f.from, f.to]);
    const totals = await one(pool, `SELECT COALESCE(sum(amount_gross) FILTER (WHERE movement_type='COD_SETTLEMENT'),0)::float8 settled_gross, COALESCE(sum(fees),0)::float8 fees,
      COALESCE(sum(amount_net),0)::float8 net, count(*) FILTER (WHERE order_id IS NULL)::int unlinked FROM cod_settlement WHERE business_id=$1 AND (settled_at AT TIME ZONE $2)::date BETWEEN $3 AND $4`, [bid, tz, f.from, f.to]);
    const pending = await q(pool, `SELECT s.root_order_id, s.delivered_at, s.cod_amount, s.carrier, (SELECT string_agg(x.external_id, ', ') FROM order_external_reference x WHERE x.order_id=s.root_order_id) refs
      FROM v_sale s WHERE s.business_id=$1 AND s.delivered_at IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM cod_settlement st JOIN orders x ON x.id=st.order_id WHERE x.economic_sale_id=s.sale_id AND st.movement_type='COD_SETTLEMENT') ORDER BY s.delivered_at LIMIT 500`, [bid]);
    const reconciliation = await one(pool, `SELECT COALESCE(sum(s.cod_amount),0)::float8 delivered_expected, COALESCE(sum(m.collected),0)::float8 collected, COALESCE(sum(m.settled),0)::float8 settled,
      count(*) FILTER (WHERE m.settlement_count>0 AND abs(m.settled - s.cod_amount) > 0.01)::int amount_mismatches
      FROM v_sale s JOIN v_sale_money m ON m.sale_id=s.sale_id WHERE s.business_id=$1 AND s.delivered_at IS NOT NULL AND (s.delivered_at AT TIME ZONE $2)::date BETWEEN $3 AND $4`, [bid, tz, f.from, f.to]);
    return { filter: f, totals, reconciliation, rows, delivered_without_settlement: pending };
  });

  // ------------------------------------------------------------ importaciones
  app.get('/api/v1/imports', { preHandler: R }, async (req) => ({
    kinds: Object.fromEntries(Object.entries(IMPORT_KINDS).map(([k, v]) => [k, { label: v.label, fields: v.fields }])),
    history: await q(pool, 'SELECT id, kind, filename, status, rows_total, rows_ok, rows_duplicate, rows_error, created_by, created_at, committed_at FROM import_batch WHERE business_id=$1 ORDER BY created_at DESC LIMIT 100', [req.ctx.biz.id]),
  }));
  app.post('/api/v1/imports/preview', { preHandler: auth('import.write') }, async (req) => {
    const parts = req.parts();
    let kind = '', mapping: any = null, filename = '', buf: Buffer | null = null;
    for await (const p of parts) {
      if (p.type === 'file') { filename = p.filename; buf = await p.toBuffer(); }
      else if (p.fieldname === 'kind') kind = String(p.value);
      else if (p.fieldname === 'mapping' && p.value) mapping = JSON.parse(String(p.value));
    }
    if (!buf || !/\.(csv|xlsx)$/i.test(filename)) throw Object.assign(new Error('Archivo CSV o XLSX requerido'), { statusCode: 400 });
    return createPreview(pool, req.ctx.biz.id, kind, filename, buf, mapping, req.ctx.user.email);
  });
  app.post('/api/v1/imports/:id/commit', { preHandler: auth('import.write') }, async (req) => {
    const id = z.string().uuid().parse((req.params as any).id);
    try { return await commitBatch(pool, req.ctx.biz.id, id, req.ctx.user.email); }
    catch (e: any) { throw Object.assign(e, { statusCode: 409 }); }
  });

  // ------------------------------------------------------------ alertas y calidad
  app.get('/api/v1/alerts', { preHandler: R }, async (req) => {
    await ensureDefaultRules(pool, req.ctx.biz.id);
    return {
      open: await q(pool, 'SELECT * FROM alert WHERE business_id=$1 AND resolved_at IS NULL ORDER BY severity DESC, triggered_at DESC', [req.ctx.biz.id]),
      recent_resolved: await q(pool, 'SELECT * FROM alert WHERE business_id=$1 AND resolved_at IS NOT NULL ORDER BY resolved_at DESC LIMIT 50', [req.ctx.biz.id]),
      rules: await q(pool, 'SELECT * FROM alert_rule WHERE business_id=$1 ORDER BY rule_type', [req.ctx.biz.id]),
    };
  });
  app.put('/api/v1/alert-rules/:type', { preHandler: auth('settings.write') }, async (req) => {
    const b = z.object({ threshold: z.number().finite(), enabled: z.boolean() }).parse(req.body);
    await q(pool, 'UPDATE alert_rule SET threshold=$3, enabled=$4 WHERE business_id=$1 AND rule_type=$2', [req.ctx.biz.id, (req.params as any).type, b.threshold, b.enabled]);
    return { ok: true };
  });
  app.post('/api/v1/alerts/evaluate', { preHandler: R }, async (req) => ({ fired: await evaluateAlerts(pool, req.ctx.biz) }));
  app.get('/api/v1/quality', { preHandler: R }, async (req) => {
    const bid = req.ctx.biz.id;
    const byType = await q(pool, 'SELECT issue_type, count(*)::int n FROM data_quality_issue WHERE business_id=$1 AND resolved_at IS NULL GROUP BY 1 ORDER BY 2 DESC', [bid]);
    const issues = await q(pool, 'SELECT * FROM data_quality_issue WHERE business_id=$1 AND resolved_at IS NULL ORDER BY detected_at DESC LIMIT 500', [bid]);
    const comp = await one<any>(pool, `SELECT count(*)::int total,
      count(*) FILTER (WHERE EXISTS (SELECT 1 FROM data_quality_issue i JOIN orders o ON o.id::text=i.entity_key WHERE i.resolved_at IS NULL AND i.entity_type='order' AND o.economic_sale_id=s.sale_id)
        OR EXISTS (SELECT 1 FROM order_item it WHERE it.order_id=s.root_order_id AND it.product_id IS NULL))::int with_issues
      FROM v_sale s WHERE s.business_id=$1`, [bid]);
    return { completeness_pct: comp.total ? ((comp.total - comp.with_issues) / comp.total) * 100 : null, sales_total: comp.total, sales_with_issues: comp.with_issues, by_type: byType, issues };
  });
  app.post('/api/v1/quality/sweep', { preHandler: R }, async (req) => { await sweepQuality(pool, req.ctx.biz.id); return { ok: true }; });

  // ------------------------------------------------------------ integraciones
  app.get('/api/v1/integrations', { preHandler: R }, async (req) => {
    const rows = await q<any>(pool, 'SELECT id, provider, adapter_kind, status, config, secret_ref, verification, capabilities, last_success_at, last_attempt_at, last_error FROM integration WHERE business_id=$1', [req.ctx.biz.id]);
    const runs = await q(pool, `SELECT r.*, i.provider FROM integration_sync_run r JOIN integration i ON i.id=r.integration_id WHERE i.business_id=$1 ORDER BY started_at DESC LIMIT 50`, [req.ctx.biz.id]);
    const dead = await q(pool, `SELECT queue, count(*)::int n FROM job WHERE status='DEAD' GROUP BY 1`);
    return { integrations: rows.map((r) => ({ ...r, secret_configured: !!readSecret(r.secret_ref) })), runs, dead_letter: dead };
  });
  app.put('/api/v1/integrations/:provider', { preHandler: auth('integration.write') }, async (req) => {
    const provider = z.enum(['META', 'DROPI', 'EFLOW', 'SETTLEMENTS']).parse((req.params as any).provider);
    const b = z.object({ adapter_kind: z.string().min(1), config: z.record(z.string(), z.any()).default({}), secret_ref: z.string().regex(/^[A-Z0-9_]+$/).nullable().optional(),
      status: z.enum(['CONNECTED', 'DISCONNECTED', 'PARTIAL', 'ERROR', 'PENDING_AUTHORIZATION']).optional() }).parse(req.body);
    const before = await one(pool, 'SELECT adapter_kind, config, secret_ref, status FROM integration WHERE business_id=$1 AND provider=$2', [req.ctx.biz.id, provider]);
    const r = await one(pool, `INSERT INTO integration (business_id, provider, adapter_kind, config, secret_ref, status) VALUES ($1,$2,$3,$4,$5,COALESCE($6,'PENDING_AUTHORIZATION'))
      ON CONFLICT (business_id, provider) DO UPDATE SET adapter_kind=EXCLUDED.adapter_kind, config=EXCLUDED.config, secret_ref=EXCLUDED.secret_ref, status=COALESCE($6, integration.status) RETURNING id, provider, adapter_kind, status`,
      [req.ctx.biz.id, provider, b.adapter_kind, JSON.stringify(b.config), b.secret_ref ?? null, b.status ?? null]);
    await audit(pool, req.ctx.biz.id, req.ctx.user.email, 'integration.update', 'integration', provider, before, { ...b, secret_ref: b.secret_ref ? '(ref)' : null });
    return r;
  });
  app.put('/api/v1/integrations/EFLOW/verification', { preHandler: auth('integration.write') }, async (req) => {
    const b = z.record(z.string(), z.any()).parse(req.body);
    await q(pool, `INSERT INTO integration (business_id, provider, adapter_kind, verification) VALUES ($1,'EFLOW','EflowCsvImportAdapter',$2)
      ON CONFLICT (business_id, provider) DO UPDATE SET verification=$2`, [req.ctx.biz.id, JSON.stringify({ ...b, updated_by: req.ctx.user.email, updated_at: new Date().toISOString() })]);
    return { ok: true };
  });
  app.post('/api/v1/integrations/:provider/test', { preHandler: auth('integration.write') }, async (req) => {
    const provider = (req.params as any).provider;
    const integ = await one<Integration>(pool, 'SELECT * FROM integration WHERE business_id=$1 AND provider=$2', [req.ctx.biz.id, provider]);
    if (!integ) throw Object.assign(new Error('Integración no configurada'), { statusCode: 404 });
    try {
      if (provider === 'META') {
        const c = new MetaClient({ baseUrl: config.metaGraphBaseUrl, version: integ.config?.graph_version ?? config.metaGraphVersion, accessToken: readSecret(integ.secret_ref) ?? '' });
        const out = [];
        for (const a of integ.config?.ad_account_ids ?? []) out.push(await c.getAccount(a));
        return { ok: true, accounts: out.map((a: any) => ({ id: a.id, name: a.name, currency: a.currency, timezone: a.timezone_name })) };
      }
      const h = provider === 'DROPI' ? await dropiAdapter(integ, req.ctx.biz.currency).healthCheck() : await eflowAdapter(integ, req.ctx.biz.currency).healthCheck();
      return h;
    } catch (e: any) {
      await q(pool, `UPDATE integration SET last_error=$2, last_attempt_at=now() WHERE id=$1`, [integ.id, e.message]);
      return { ok: false, detail: e.message };
    }
  });
  app.post('/api/v1/integrations/:provider/sync', { preHandler: auth('integration.write') }, async (req) => {
    const provider = (req.params as any).provider;
    const integ = await one<Integration>(pool, 'SELECT * FROM integration WHERE business_id=$1 AND provider=$2', [req.ctx.biz.id, provider]);
    if (!integ) throw Object.assign(new Error('Integración no configurada'), { statusCode: 404 });
    const inline = (req.query as any)?.inline === '1';
    const queue = provider === 'META' ? 'meta.sync' : provider === 'DROPI' ? 'dropi.sync' : 'eflow.sync';
    if (!inline) return { enqueued: await enqueue(queue, { integrationId: integ.id }, { dedupeKey: `${integ.id}:manual` }) };
    try {
      const r = provider === 'META' ? await syncMeta(pool, integ) : provider === 'DROPI' ? await syncDropi(pool, integ) : await syncEflow(pool, integ);
      return { ok: true, result: r };
    } catch (e: any) { return { ok: false, error: e.message }; }
  });

  // ------------------------------------------------------------ configuración
  app.get('/api/v1/settings', { preHandler: R }, async (req) => one(pool, 'SELECT name, country, currency, timezone, locale, environment, settings FROM business WHERE id=$1', [req.ctx.biz.id]));
  app.put('/api/v1/settings', { preHandler: auth('settings.write') }, async (req) => {
    const ratio = z.object({ numerator: z.enum(['video_3s_views', 'impressions', 'thruplays', 'video_plays', 'reach', 'clicks', 'inline_link_clicks']),
      denominator: z.enum(['video_3s_views', 'impressions', 'thruplays', 'video_plays', 'reach', 'clicks', 'inline_link_clicks']), label: z.string().min(3) });
    const b = z.object({
      name: z.string().min(1).optional(), country: z.string().length(2).optional(), currency: z.string().length(3).optional(), timezone: z.string().optional(), locale: z.string().optional(),
      settings: z.object({
        product_cost_incurred_on: z.enum(['incurred_on_dispatch', 'incurred_on_delivery', 'incurred_on_supplier_charge']).optional(),
        missing_cost_policy: z.enum(['null', 'partial']).optional(),
        shipping_estimates: z.object({ outbound: z.number().nonnegative().optional(), return: z.number().nonnegative().optional(), redelivery: z.number().nonnegative().optional() }).nullable().optional(),
        manual_delivery_rate: z.number().min(0).max(1).nullable().optional(), forecast_min_sample: z.number().int().positive().optional(),
        probabilistic_window_hours: z.number().int().positive().optional(), money_tolerance: z.number().nonnegative().optional(),
        hub_rate_definition: ratio.nullable().optional(), hub_rate_business_meaning: z.string().max(500).nullable().optional(),
        hook_rate_definition: ratio.optional(), hold_rate_definition: ratio.optional(), primary_attribution_hash: z.string().nullable().optional(), phone_country_code: z.string().regex(/^\d{1,4}$/).optional(),
      }).partial().optional(),
    }).parse(req.body);
    if (b.timezone) { try { new Intl.DateTimeFormat('en', { timeZone: b.timezone }); } catch { throw Object.assign(new Error('Zona horaria inválida'), { statusCode: 400 }); } }
    const before = await one(pool, 'SELECT name, currency, timezone, settings FROM business WHERE id=$1', [req.ctx.biz.id]);
    await q(pool, `UPDATE business SET name=COALESCE($2,name), country=COALESCE($3,country), currency=COALESCE($4,currency), timezone=COALESCE($5,timezone), locale=COALESCE($6,locale),
      settings = settings || COALESCE($7::jsonb, '{}'::jsonb) WHERE id=$1`, [req.ctx.biz.id, b.name ?? null, b.country ?? null, b.currency ?? null, b.timezone ?? null, b.locale ?? null, b.settings ? JSON.stringify(b.settings) : null]);
    if (b.settings?.product_cost_incurred_on || b.settings?.shipping_estimates !== undefined) {
      const orders = await q<any>(pool, 'SELECT id FROM orders WHERE business_id=$1', [req.ctx.biz.id]);
      // Cambio de política: se recalculan costos derivados (las filas reales nunca se tocan).
      await q(pool, `DELETE FROM order_cost WHERE business_id=$1 AND source='derived' AND is_estimated AND cost_type <> 'PRODUCT_COST'`, [req.ctx.biz.id]);
      if (b.settings?.product_cost_incurred_on) await q(pool, `DELETE FROM order_cost WHERE business_id=$1 AND source='derived' AND cost_type='PRODUCT_COST'`, [req.ctx.biz.id]);
      for (const o of orders) await applyDerivedCosts(pool, o.id);
    }
    await audit(pool, req.ctx.biz.id, req.ctx.user.email, 'settings.update', 'business', req.ctx.biz.id, before, b);
    return { ok: true };
  });
  app.post('/api/v1/fixed-costs', { preHandler: auth('settings.write') }, async (req) => {
    const b = z.object({ category: z.string().min(1), amount: z.number().nonnegative(), period_start: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), period_end: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), notes: z.string().optional() }).parse(req.body);
    return one(pool, `INSERT INTO fixed_cost (business_id, category, amount, currency, period_start, period_end, notes, idempotency_key) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
      ON CONFLICT (business_id, idempotency_key) DO NOTHING RETURNING *`, [req.ctx.biz.id, b.category, b.amount, req.ctx.biz.currency, b.period_start, b.period_end, b.notes ?? null, `manual:${b.category}:${b.period_start}:${b.period_end}:${b.amount}`]);
  });
  app.get('/api/v1/fixed-costs', { preHandler: R }, async (req) => q(pool, 'SELECT * FROM fixed_cost WHERE business_id=$1 ORDER BY period_start DESC', [req.ctx.biz.id]));
  app.get('/api/v1/audit', { preHandler: auth('settings.write') }, async (req) => q(pool, 'SELECT * FROM audit_log WHERE business_id=$1 ORDER BY at DESC LIMIT 300', [req.ctx.biz.id]));

  // ------------------------------------------------------------ exportaciones
  app.get('/api/v1/export/:report', { preHandler: R }, async (req, reply) => {
    const report = z.enum(['orders', 'products', 'campaigns', 'logistics', 'settlements', 'daily_pnl', 'data_quality', 'summary']).parse((req.params as any).report);
    const format = z.enum(['csv', 'xlsx']).default('csv').parse((req.query as any)?.format);
    const biz = req.ctx.biz; const f = filterFrom(req.query, biz);
    let rows: any[] = [];
    if (report === 'summary') rows = (await summary(pool, biz, f)).metrics.map((m) => ({ metric: m.key, label: m.label, value: m.value, denominator: m.denominator, formula: m.formula, source: m.source, quality: m.quality.join(' | ') }));
    if (report === 'products') rows = (await productsReport(pool, biz, f)).rows;
    if (report === 'campaigns') rows = (await campaignsReport(pool, biz, f)).campaigns.flatMap((c: any) => c.adsets.flatMap((s: any) => s.ads.map((a: any) => ({ campaign: c.name, adset: s.name, ad: a.name, ad_external_id: a.external_id, meta: a.meta_reported, real: a.reconciled_actual }))));
    if (report === 'logistics' || report === 'orders') rows = (await logisticsReport(pool, biz, { ...f, limit: 5000 })).rows;
    if (report === 'settlements') rows = await q(pool, `SELECT * FROM cod_settlement WHERE business_id=$1 AND (settled_at AT TIME ZONE $2)::date BETWEEN $3 AND $4 ORDER BY settled_at`, [biz.id, biz.timezone, f.from, f.to]);
    if (report === 'data_quality') rows = await q(pool, 'SELECT issue_type, entity_type, entity_key, details, detected_at FROM data_quality_issue WHERE business_id=$1 AND resolved_at IS NULL', [biz.id]);
    if (report === 'daily_pnl') {
      for (let d = Date.parse(f.from); d <= Date.parse(f.to) && rows.length < 92; d += 86400e3) {
        const day = new Date(d).toISOString().slice(0, 10);
        const s = await summary(pool, biz, { ...f, from: day, to: day });
        rows.push({ date: day, ...Object.fromEntries(s.contribution.lines.map((l) => [l.label, l.amount])), contribution_profit: s.contribution.value, complete: s.contribution.complete, warnings: s.contribution.warnings.join(' | ') });
      }
    }
    if (!['OWNER', 'ADMIN', 'LOGISTICS'].includes(req.ctx.user.role)) rows.forEach((r) => { if ('customer' in r) r.customer = r.customer ? '••••' : null; });
    const out = await buildExport(format, { name: report, rows }, { timezone: biz.timezone, filters: f });
    reply.header('Content-Type', out.contentType).header('Content-Disposition', `attachment; filename="${report}_${f.from}_${f.to}.${out.ext}"`);
    return reply.send(out.body);
  });

  // ------------------------------------------------------------ webhooks (sin sesión; verificación por firma/token)
  app.post('/webhooks/:provider/:businessId', async (req, reply) => {
    const { provider, businessId } = req.params as any;
    if (!['DROPI', 'EFLOW'].includes(String(provider).toUpperCase()) || !/^[0-9a-f-]{36}$/.test(businessId)) return reply.code(404).send();
    if (!allow(`wh:${businessId}`, 1200)) return reply.code(429).send();
    const integ = await one<Integration>(pool, 'SELECT * FROM integration WHERE business_id=$1 AND provider=$2', [businessId, String(provider).toUpperCase()]);
    if (!integ) return reply.code(404).send();
    const v = verifyWebhook(integ.config?.rest, readSecret(integ.config?.webhook_secret_ref), (req as any).rawBody ?? '', req.headers as any, req.query as any);
    if (!v.ok) return reply.code(401).send({ error: v.reason });
    const ev = await receiveWebhook(pool, integ, req.body);
    if (!ev.duplicate) await enqueue('source_event.process', { eventId: ev.id }, { dedupeKey: ev.id });
    return reply.code(202).send({ received: true, duplicate: ev.duplicate });
  });

  // ------------------------------------------------------------ frontend estático
  const dist = path.resolve(__dirname, '../../../web/dist');
  if (fs.existsSync(dist)) {
    await app.register(fstatic, { root: dist, prefix: '/' });
    app.setNotFoundHandler((req, reply) => (req.url.startsWith('/api') || req.url.startsWith('/webhooks') ? reply.code(404).send({ error: 'No encontrado' }) : reply.sendFile('index.html')));
  }
  return app;
}

/** Arranque: impide mezclar ambientes (APP_ENV debe coincidir con business.environment de TODA la base). */
export async function assertEnvironment() {
  const want = envToBusinessEnv(config.appEnv);
  const bad = await q<any>(pool, 'SELECT id, environment FROM business WHERE environment <> $1', [want]);
  if (bad.length) throw new Error(`La base contiene negocios de ambiente ${bad[0].environment} y APP_ENV=${config.appEnv}. Use bases separadas por ambiente.`);
  if (config.appEnv === 'production' && !process.env.PII_HASH_KEY) throw new Error('PII_HASH_KEY es obligatoria en producción.');
}

if (require.main === module) {
  (async () => {
    await migrate();
    await assertEnvironment();
    const app = await buildServer();
    await app.listen({ port: config.port, host: '0.0.0.0' });
  })().catch((e) => { console.error(e); process.exit(1); });
}
