// Pruebas de integración contra PostgreSQL real (base cod_test). Casos 5, 6, 8, 9, 10 + conectores.
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import { newBiz, pool, q, resetDb, STATUS } from './helpers';
import {
  addAdjustment, ingestAdInsight, ingestLogisticsEvent, ingestOrder, ingestSettlement, ingestConversation, linkOrders, type Biz, type CanonicalOrder,
} from '../server/src/domain/ingest';
import { loadSales, summary, countSales, composition } from '../server/src/analytics/core';
import { syncMeta, verifyWebhook, receiveWebhook, processSourceEvent, type Integration } from '../server/src/integrations/sync';
import { EflowImportAdapter, EflowOfficialApiAdapter } from '../server/src/integrations/adapters';
import { createPreview, commitBatch } from '../server/src/integrations/imports/imports';
import { AuthError, RateLimitError, type FetchLike } from '../server/src/integrations/common';
import { MetaClient } from '../server/src/integrations/meta/client';
import { applyDerivedCosts } from '../server/src/finance/costEngine';

const F = { from: '2026-01-01', to: '2026-01-31', cohort: 'created' as const, includeEstimatedAttribution: false, basis: 'settled' as const };
const order = (over: Partial<CanonicalOrder> = {}): CanonicalOrder => ({
  source: 'DROPI', externalId: 'D1', createdAt: '2026-01-05T15:00:00Z', codAmount: 40, currency: 'USD', phone: '0991234567',
  items: [{ externalLineId: '1', product: { sku: 'P1' }, quantity: 1, unitPrice: 40 }], ...over,
});
async function product(biz: Biz, sku = 'P1', cost: number | null = 12) {
  await q(pool, 'INSERT INTO product (business_id, sku, name, default_unit_cost) VALUES ($1,$2,$3,$4)', [biz.id, sku, `Producto ${sku}`, cost]);
}
async function ev(biz: Biz, orderId: string, status: string, at: string, tracking = 'G1') {
  return ingestLogisticsEvent(pool, biz, { orderId, source: 'DROPI', sourceStatus: status, eventTime: at, trackingNumber: tracking, payload: { status, at } });
}

beforeEach(async () => { await resetDb(); });
afterAll(async () => { await pool.end(); });

describe('Reentregas y unicidad de ventas', () => {
  it('Caso 5: dos intentos de entrega => pedidos generados = 1, intentos = 2', async () => {
    const biz = await newBiz(STATUS); await product(biz);
    const { orderId } = await ingestOrder(pool, biz, order());
    await ev(biz, orderId, 'DESPACHADO', '2026-01-06T10:00:00Z');
    await ev(biz, orderId, 'EN REPARTO', '2026-01-07T10:00:00Z');
    await ev(biz, orderId, 'NOVEDAD', '2026-01-07T14:00:00Z');
    await ev(biz, orderId, 'EN REPARTO', '2026-01-09T10:00:00Z');
    await ev(biz, orderId, 'ENTREGADO', '2026-01-09T12:00:00Z');
    const sales = await loadSales(pool, biz, F);
    const c = countSales(sales);
    expect(c.generated).toBe(1);
    expect(c.attempts).toBe(2);
    expect(c.delivered).toBe(1);
    expect(c.withReattempt).toBe(1);
  });

  it('reenvío como NUEVO pedido vinculado => misma venta económica, no suma ingresos', async () => {
    const biz = await newBiz(STATUS); await product(biz);
    await ingestOrder(pool, biz, order({ status: 'DEVUELTO', statusTime: '2026-01-08T00:00:00Z' }));
    await ingestOrder(pool, biz, order({ externalId: 'D2', createdAt: '2026-01-10T00:00:00Z', relatedOrder: { source: 'DROPI', externalId: 'D1', relation: 'REDELIVERY' }, status: 'ENTREGADO', statusTime: '2026-01-12T00:00:00Z' }));
    const s = await summary(pool, biz, F);
    expect(s.counts.generated).toBe(1);
    expect(s.counts.delivered).toBe(1);
    expect(s.revenues.delivered).toBe(40);
  });

  it('vinculación manual de duplicado accidental lo excluye de las ventas', async () => {
    const biz = await newBiz(STATUS); await product(biz);
    const a = await ingestOrder(pool, biz, order());
    const b = await ingestOrder(pool, biz, order({ externalId: 'D1-bis', createdAt: '2026-01-05T15:05:00Z' }));
    const dq = await q<any>(pool, `SELECT * FROM data_quality_issue WHERE issue_type='DUPLICATE_ORDER' AND resolved_at IS NULL`);
    expect(dq.length).toBe(1);
    expect((await loadSales(pool, biz, F)).length).toBe(2);
    await linkOrders(pool, biz.id, b.orderId, a.orderId, 'DUPLICATE', 'test');
    expect((await loadSales(pool, biz, F)).length).toBe(1);
  });
});

describe('Idempotencia', () => {
  it('Caso 6: webhook repetido se contabiliza una sola vez', async () => {
    const biz = await newBiz(STATUS); await product(biz);
    await q(pool, `INSERT INTO integration (business_id, provider, adapter_kind, config) VALUES ($1,'DROPI','DropiConfiguredApiAdapter',$2)`, [biz.id, JSON.stringify({
      rest: { webhook: { event_id_path: 'event_id' }, field_map: { external_id: 'order.id', created_at: 'order.created', cod_amount: 'order.total', status: 'order.status', status_at: 'order.updated', tracking: 'order.guide', item_sku: 'order.sku' } } })]);
    const integ = (await q<Integration>(pool, 'SELECT * FROM integration WHERE business_id=$1', [biz.id]))[0];
    const payload = { event_id: 'evt-1', order: { id: 'D9', created: '2026-01-05T10:00:00Z', total: 40, status: 'ENTREGADO', updated: '2026-01-07T10:00:00Z', guide: 'G9', sku: 'P1' } };
    const e1 = await receiveWebhook(pool, integ, payload);
    const e2 = await receiveWebhook(pool, integ, payload);
    expect(e2.duplicate).toBe(true);
    expect(e2.id).toBe(e1.id);
    await processSourceEvent(pool, e1.id);
    await processSourceEvent(pool, e1.id); // reprocesar no duplica
    await ingestSettlement(pool, biz, { orderExternalRef: 'D9', amountGross: 40, fees: 1.2, settledAt: '2026-01-12T00:00:00Z', source: 'IMPORT', reference: 'L1' });
    await ingestSettlement(pool, biz, { orderExternalRef: 'D9', amountGross: 40, fees: 1.2, settledAt: '2026-01-12T00:00:00Z', source: 'IMPORT', reference: 'L1' });
    expect((await q<any>(pool, 'SELECT count(*)::int n FROM orders'))[0].n).toBe(1);
    expect((await q<any>(pool, 'SELECT count(*)::int n FROM logistics_event'))[0].n).toBe(1);
    expect((await q<any>(pool, 'SELECT count(*)::int n FROM cod_settlement'))[0].n).toBe(1);
    expect((await q<any>(pool, `SELECT count(*)::int n FROM order_cost WHERE cost_type='COLLECTION_FEE'`))[0].n).toBe(1);
    const s = await summary(pool, biz, F);
    expect(s.revenues.settled).toBe(40);
  });

  it('CSV duplicado: segundo commit bloqueado; filas re-subidas con otro nombre no duplican', async () => {
    const biz = await newBiz(STATUS); await product(biz);
    await ingestOrder(pool, biz, order({ status: 'ENTREGADO', statusTime: '2026-01-07T00:00:00Z' }));
    const csv = Buffer.from('id pedido,valor,comision,fecha liquidacion,referencia\nD1,40,1.2,10/01/2026,MOV-1\nD1,40,1.2,10/01/2026,MOV-1\nX9,30,1,11/01/2026,MOV-2\n');
    const p1 = await createPreview(pool, biz.id, 'SETTLEMENTS', 'wallet.csv', csv, null, 'test');
    expect(p1.mapping.order_ref).toBe('id pedido');
    expect(p1.duplicates_in_file).toBe(1);
    const r1 = await commitBatch(pool, biz.id, p1.batch_id, 'test');
    expect(r1.created).toBe(1);
    expect(r1.orphan).toBe(1); // X9 no existe => movimiento no conciliado, visible
    const p2 = await createPreview(pool, biz.id, 'SETTLEMENTS', 'wallet.csv', csv, null, 'test');
    expect(p2.file_already_committed).not.toBeNull();
    await expect(commitBatch(pool, biz.id, p2.batch_id, 'test')).rejects.toThrow(/ya fue importado/);
    const p3 = await createPreview(pool, biz.id, 'SETTLEMENTS', 'wallet-copia.csv', Buffer.concat([csv, Buffer.from('\n')]), null, 'test');
    const r3 = await commitBatch(pool, biz.id, p3.batch_id, 'test');
    expect(r3.created).toBe(0);
    expect((await q<any>(pool, 'SELECT count(*)::int n FROM cod_settlement'))[0].n).toBe(2);
  });
});

describe('Dinero: proyectado vs entregado vs liquidado', () => {
  it('Caso 8: entregado sin liquidar => Delivered Revenue sube, Settled no', async () => {
    const biz = await newBiz(STATUS); await product(biz);
    await ingestOrder(pool, biz, order({ status: 'ENTREGADO', statusTime: '2026-01-07T00:00:00Z' }));
    await ingestSettlement(pool, biz, { orderExternalRef: 'OTRO', amountGross: 1, settledAt: '2026-01-07T00:00:00Z', source: 'IMPORT', reference: 'z' }); // existe fuente
    const s = await summary(pool, biz, F);
    expect(s.revenues.delivered).toBe(40);
    expect(s.metrics.find((m) => m.key === 'revenue_settled')!.value).toBe(0);
    expect(s.contribution.warnings.join(' ')).toMatch(/sin liquidación/);
  });

  it('liquidación recibida ANTES que el evento de entrega se concilia igual (eventos fuera de orden)', async () => {
    const biz = await newBiz(STATUS); await product(biz);
    const { orderId } = await ingestOrder(pool, biz, order());
    await ingestSettlement(pool, biz, { orderExternalRef: 'D1', amountGross: 40, fees: 1, settledAt: '2026-01-10T00:00:00Z', source: 'IMPORT', reference: 'L' });
    await ev(biz, orderId, 'ENTREGADO', '2026-01-08T00:00:00Z');
    await ev(biz, orderId, 'DESPACHADO', '2026-01-06T00:00:00Z'); // llega tarde
    const o = (await q<any>(pool, 'SELECT * FROM orders WHERE id=$1', [orderId]))[0];
    expect(o.status_normalized).toBe('DELIVERED');
    expect(new Date(o.dispatched_at).toISOString()).toBe('2026-01-06T00:00:00.000Z');
    const s = await summary(pool, biz, F);
    expect(s.revenues.settled).toBe(40);
  });

  it('Caso 9: reembolso posterior recalcula la utilidad histórica', async () => {
    const biz = await newBiz(STATUS); await product(biz);
    const { orderId } = await ingestOrder(pool, biz, order());
    await ev(biz, orderId, 'DESPACHADO', '2026-01-06T00:00:00Z');
    await ev(biz, orderId, 'ENTREGADO', '2026-01-08T00:00:00Z');
    await ingestSettlement(pool, biz, { orderExternalRef: 'D1', amountGross: 40, fees: 2, settledAt: '2026-01-10T00:00:00Z', source: 'IMPORT', reference: 'L' });
    const before = (await summary(pool, biz, F)).contribution.value!;
    expect(before).toBe(40 - 12 - 2); // sin flete configurado => sólo costos conocidos
    await addAdjustment(pool, biz, { orderId, type: 'REFUND', amount: -10, effectiveAt: '2026-02-15T00:00:00Z', source: 'manual', reference: 'R1' });
    const after = (await summary(pool, biz, F)).contribution.value!;
    expect(after).toBe(before - 10);
  });

  it('Caso 10: producto sin costo => utilidad NULL con advertencia; al cargar costo se completa', async () => {
    const biz = await newBiz(STATUS); await product(biz, 'P1', null);
    const { orderId } = await ingestOrder(pool, biz, order());
    await ev(biz, orderId, 'DESPACHADO', '2026-01-06T00:00:00Z');
    await ev(biz, orderId, 'ENTREGADO', '2026-01-08T00:00:00Z');
    let s = await summary(pool, biz, { ...F, basis: 'delivered' });
    expect(s.contribution.value).toBeNull();
    expect(s.contribution.warnings[0]).toMatch(/sin costo de producto/);
    expect((await q<any>(pool, `SELECT count(*)::int n FROM data_quality_issue WHERE issue_type='MISSING_PRODUCT_COST' AND resolved_at IS NULL`))[0].n).toBe(1);
    await q(pool, 'UPDATE product SET default_unit_cost=12');
    await applyDerivedCosts(pool, orderId);
    s = await summary(pool, biz, { ...F, basis: 'delivered' });
    expect(s.contribution.value).toBe(28);
  });

  it('costo real reemplaza al estimado sin duplicar; devolución recupera costo de producto', async () => {
    const biz = await newBiz(STATUS, { shipping_estimates: { outbound: 6, return: 4 } }); await product(biz);
    const { orderId } = await ingestOrder(pool, biz, order({ trackingNumber: 'G1' }));
    await ev(biz, orderId, 'DESPACHADO', '2026-01-06T00:00:00Z');
    await ingestOrder(pool, biz, order({ trackingNumber: 'G1', costs: [{ type: 'OUTBOUND_SHIPPING', amount: 5.25, isActual: true, incurredAt: '2026-01-06T00:00:00Z', reference: 'f', shipmentTracking: 'G1' }] }));
    await ev(biz, orderId, 'DEVUELTO', '2026-01-12T00:00:00Z');
    const sales = await loadSales(pool, biz, F);
    expect(sales[0].costs.OUTBOUND_SHIPPING).toBe(5.25);
    expect(sales[0].costs.RETURN_SHIPPING).toBe(4);
    expect(sales[0].recovered).toBe(12);
  });
});

describe('Regresiones', () => {
  it('devolución recupera costo de producto también cuando el costo es REAL (reportado por Dropi)', async () => {
    const biz = await newBiz(STATUS); await product(biz, 'P1', 99);
    const { orderId } = await ingestOrder(pool, biz, order({ items: [{ externalLineId: '1', product: { sku: 'P1' }, quantity: 1, unitPrice: 40, unitCost: 11 }] }));
    await ev(biz, orderId, 'DESPACHADO', '2026-01-06T00:00:00Z');
    await ev(biz, orderId, 'DEVUELTO', '2026-01-12T00:00:00Z');
    const c = (await q<any>(pool, `SELECT * FROM order_cost WHERE cost_type='PRODUCT_COST'`));
    expect(c.length).toBe(1);
    expect(c[0]).toMatchObject({ amount: 11, is_actual: true, recovered_amount: 11 });
  });
  it('composición cuadra aun con costos faltantes (parcial = costos conocidos)', async () => {
    const biz = await newBiz(STATUS); await product(biz, 'P1', 10); await product(biz, 'P2', null);
    const a = await ingestOrder(pool, biz, order());
    const b = await ingestOrder(pool, biz, order({ externalId: 'D2', phone: '0997777777', items: [{ externalLineId: '1', product: { sku: 'P2' }, quantity: 1, unitPrice: 40 }] }));
    for (const o of [a.orderId, b.orderId]) { await ev(biz, o, 'DESPACHADO', '2026-01-06T00:00:00Z', `G-${o}`); await ev(biz, o, 'ENTREGADO', '2026-01-08T00:00:00Z', `G-${o}`); }
    const c = await composition(pool, biz, { ...F, basis: 'delivered' });
    expect(c.value).toBeNull();
    expect(c.unreconciled_difference).toBe(0);
    expect(c.sum_of_lines).toBe(70);
  });
});

describe('Gasto Meta', () => {
  const ins = (biz: Biz, spend: number, raw: unknown, ad = 'A1') => ingestAdInsight(pool, biz, {
    adAccountId: 'act1', currency: 'USD', date: '2026-01-05', campaignExternalId: 'C1', adsetExternalId: 'S1', adExternalId: ad, attributionConfig: {}, attributionConfigHash: 'h',
    spend, impressions: 1000, raw,
  });
  it('corrección posterior de Meta crea versión nueva sin sumar dos veces', async () => {
    const biz = await newBiz();
    expect(await ins(biz, 50, { v: 1 })).toBe('created');
    expect(await ins(biz, 50, { v: 1 })).toBe('unchanged');
    expect(await ins(biz, 55, { v: 2 })).toBe('updated');
    const s = await summary(pool, biz, F);
    expect(s.adSpend.total).toBe(55);
    expect((await q<any>(pool, 'SELECT count(*)::int n FROM ad_insight_daily'))[0].n).toBe(2);
  });
  it('Caso 7 (integración): gasto total = asignado + no asignado', async () => {
    const biz = await newBiz(); await product(biz);
    await ins(biz, 850, { a: 1 }, 'A1'); await ins(biz, 150, { a: 2 }, 'A2');
    const ad = (await q<any>(pool, `SELECT id FROM ad WHERE external_id='A1'`))[0];
    const p = (await q<any>(pool, 'SELECT id FROM product'))[0];
    await q(pool, `INSERT INTO ad_product_mapping (business_id, ad_id, product_id, allocation_method, allocation_weight, valid_from, mapping_source) VALUES ($1,$2,$3,'deterministic_single_product',1,'2026-01-01','test')`, [biz.id, ad.id, p.id]);
    const s = await summary(pool, biz, F);
    expect(s.adSpend).toMatchObject({ total: 1000, allocated: 850, unallocated: 150, reconciliation: { ok: true, difference: 0 } });
  });
  it('atribución determinística por referral de conversación', async () => {
    const biz = await newBiz(STATUS); await product(biz);
    await ins(biz, 10, { a: 1 }, 'A1');
    await ingestConversation(pool, biz, { source: 'EFLOW', externalId: 'CV1', startedAt: '2026-01-05T14:00:00Z', adExternalId: 'A1', phone: '0991234567' });
    await ingestOrder(pool, biz, order({ source: 'EFLOW', conversationExternalId: 'CV1' }));
    const a = (await q<any>(pool, 'SELECT * FROM order_attribution'))[0];
    expect(a.attribution_level).toBe('A');
    const s = await summary(pool, biz, F);
    expect(s.metrics.find((m) => m.key === 'cpa_generated')!.value).toBe(10);
  });
});

describe('Conectores', () => {
  const mkFetch = (handler: (url: string, init?: any) => { status?: number; body: any; headers?: Record<string, string> }): FetchLike => async (url, init) => {
    const r = handler(url, init);
    return { ok: (r.status ?? 200) < 400, status: r.status ?? 200, headers: { get: (n: string) => r.headers?.[n.toLowerCase()] ?? null }, json: async () => r.body, text: async () => JSON.stringify(r.body) };
  };
  const row = (ad: string, date: string, spend: string) => ({ account_id: '123', account_currency: 'USD', campaign_id: 'c1', campaign_name: 'C', adset_id: 's1', adset_name: 'S', ad_id: ad, ad_name: ad,
    date_start: date, date_stop: date, spend, impressions: '1000', actions: [{ action_type: 'video_view', value: '250' }, { action_type: 'onsite_conversion.messaging_conversation_started_7d', value: '12' }],
    video_thruplay_watched_actions: [{ action_type: 'video_view', value: '60' }] });

  it('Meta: paginación + parseo de video y conversaciones + config de atribución', async () => {
    process.env.TEST_META_TOKEN = 'x';
    const biz = await newBiz();
    await q(pool, `INSERT INTO integration (business_id, provider, adapter_kind, status, secret_ref, config) VALUES ($1,'META','MetaInsightsAdapter','PENDING_AUTHORIZATION','TEST_META_TOKEN',$2)`,
      [biz.id, JSON.stringify({ ad_account_ids: ['123'], graph_version: 'vTEST', attribution: { action_attribution_windows: ['7d_click'] } })]);
    const integ = (await q<Integration>(pool, 'SELECT * FROM integration'))[0];
    const urls: string[] = [];
    const f = mkFetch((url, init) => {
      urls.push(url);
      expect(init.headers.Authorization).toBe('Bearer x');
      expect(url).not.toContain('access_token');
      if (url.includes('/act_123?')) return { body: { id: 'act_123', name: 'Cuenta', currency: 'USD', timezone_name: 'America/Guayaquil' } };
      if (url.includes('page=2')) return { body: { data: [row('a2', '2026-01-05', '7.50')], paging: {} } };
      return { body: { data: [row('a1', '2026-01-05', '10.00')], paging: { next: 'https://graph.test/vTEST/act_123/insights?page=2' } } };
    });
    const r = await syncMeta(pool, integ, { fetch: f, since: '2026-01-05', until: '2026-01-05' });
    expect(r.created).toBe(2);
    expect(urls.some((u) => u.includes('level=ad') && u.includes('time_increment=1') && u.includes('action_attribution_windows'))).toBe(true);
    const rows = await q<any>(pool, 'SELECT * FROM ad_insight_daily ORDER BY ad_external_id');
    expect(rows[0]).toMatchObject({ spend: 10, video_3s_views: 250, thruplays: 60, meta_conversations: 12, account_timezone: 'America/Guayaquil' });
    expect((await q<any>(pool, 'SELECT status FROM integration'))[0].status).toBe('CONNECTED');
  });

  it('Meta: throttling => RateLimitError con espera del header; token vencido => AuthError', async () => {
    const c429 = new MetaClient({ baseUrl: 'https://graph.test', version: 'vT', accessToken: 't', fetch: mkFetch(() => ({ status: 400, body: { error: { code: 80004, message: 'too many' } },
      headers: { 'x-business-use-case-usage': JSON.stringify({ '1': [{ type: 'ads_insights', estimated_time_to_regain_access: 3 }] }) } })) });
    await expect(c429.getAccount('1')).rejects.toSatisfy((e: any) => e instanceof RateLimitError && e.retryAfterMs === 180000);
    const c190 = new MetaClient({ baseUrl: 'https://graph.test', version: 'vT', accessToken: 't', fetch: mkFetch(() => ({ status: 400, body: { error: { code: 190, message: 'expired' } } })) });
    await expect(c190.getAccount('1')).rejects.toBeInstanceOf(AuthError);
    expect(() => new MetaClient({ baseUrl: 'x', version: '', accessToken: 't' })).toThrow(/META_GRAPH_VERSION/);
  });

  it('Dropi: estado desconocido => issue de calidad y estado normalizado NULL (original preservado)', async () => {
    const biz = await newBiz(STATUS); await product(biz);
    const { orderId } = await ingestOrder(pool, biz, order());
    await ev(biz, orderId, 'EN BODEGA RARA', '2026-01-06T00:00:00Z');
    const e = (await q<any>(pool, 'SELECT * FROM logistics_event'))[0];
    expect(e.source_status).toBe('EN BODEGA RARA');
    expect(e.normalized_status).toBeNull();
    expect((await q<any>(pool, `SELECT count(*)::int n FROM data_quality_issue WHERE issue_type='UNKNOWN_LOGISTIC_STATUS'`))[0].n).toBe(1);
  });

  it('eFlow: endpoint no configurado => "unsupported" (sin inventar rutas); sin verificación => no ejecuta', async () => {
    const imp = new EflowImportAdapter('EflowCsvImportAdapter');
    expect((await imp.listOrders({ from: 'a', to: 'b' }, null)).supported).toBe(false);
    const cfg: any = { base_url: 'https://api.ejemplo.test', auth: { header_name: 'Authorization', prefix: 'Bearer ' }, endpoints: { orders: { path: 'orders', data_path: 'data' } }, field_map: {}, verified_against_docs: false };
    expect(() => new EflowOfficialApiAdapter(cfg, 'tok', 'USD')).toThrow(/verificada/);
    const ok = new EflowOfficialApiAdapter({ ...cfg, verified_against_docs: true }, 'tok', 'USD', mkFetch(() => ({ body: { data: [] } })));
    const conv = await ok.listConversations({ from: '2026-01-01', to: '2026-01-02' }, null);
    expect(conv.supported).toBe(false);
  });

  it('webhook: firma HMAC válida/ inválida', () => {
    const rest: any = { webhook: { signature_header: 'X-Signature' } };
    const body = '{"a":1}';
    const sig = crypto.createHmac('sha256', 's3cr3t').update(body).digest('hex');
    expect(verifyWebhook(rest, 's3cr3t', body, { 'x-signature': sig }, {}).ok).toBe(true);
    expect(verifyWebhook(rest, 's3cr3t', body, { 'x-signature': 'bad' }, {}).ok).toBe(false);
    expect(verifyWebhook(undefined, null, body, {}, {}).ok).toBe(false);
  });
});

describe('Composición auditable', () => {
  it('suma de líneas = cifra reportada (diferencia no conciliada = 0)', async () => {
    const biz = await newBiz(STATUS); await product(biz);
    const { orderId } = await ingestOrder(pool, biz, order());
    await ev(biz, orderId, 'DESPACHADO', '2026-01-06T00:00:00Z');
    await ev(biz, orderId, 'ENTREGADO', '2026-01-08T00:00:00Z');
    await ingestSettlement(pool, biz, { orderExternalRef: 'D1', amountGross: 40, fees: 2, settledAt: '2026-01-10T00:00:00Z', source: 'IMPORT', reference: 'L' });
    const c = await composition(pool, biz, F);
    expect(c.value).toBe(26);
    expect(c.unreconciled_difference).toBe(0);
  });
});
