// Ingesta canónica idempotente. TODA fuente (API, webhook, CSV, demo) entra por aquí.
import type { Db } from '../db/pool';
import { one, q } from '../db/pool';
import { idempotencyKey, maskPhone, normalizePhone, normName, normStatusKey, payloadHash, phoneHash } from './util';
import { raiseIssue, resolveIssue } from './quality';
import { applyDerivedCosts } from '../finance/costEngine';
import { computeAttribution } from '../reconciliation/attribution';
import { CLOSED_AFTER_DISPATCH, DISPATCHED_OR_LATER, NOT_SOLD, type NormalizedStatus } from '../../../shared/statuses';

export interface Biz { id: string; currency: string; timezone: string; country: string; settings: any }

export async function getBiz(db: Db, id: string): Promise<Biz> {
  const b = await one<Biz>(db, 'SELECT id, currency, timezone, country, settings FROM business WHERE id=$1', [id]);
  if (!b) throw new Error('Negocio no encontrado');
  return b;
}

// ---------------------------------------------------------------- source events
export async function recordSourceEvent(db: Db, bizId: string, e: {
  source: string; eventType: string; payload: unknown; providerEventId?: string | null; externalId?: string | null; eventTime?: string | null;
}): Promise<{ id: string; duplicate: boolean }> {
  const key = idempotencyKey(e.source, e.eventType, e.providerEventId, e.externalId, e.eventTime, e.payload);
  const ins = await one<{ id: string }>(db, `INSERT INTO source_event (business_id, source_system, event_type, external_id, idempotency_key, event_time, payload, payload_hash)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (business_id, source_system, idempotency_key) DO NOTHING RETURNING id`,
    [bizId, e.source, e.eventType, e.externalId ?? null, key, e.eventTime ?? null, JSON.stringify(e.payload), payloadHash(e.payload)]);
  if (ins) return { id: ins.id, duplicate: false };
  const ex = await one<{ id: string }>(db, 'SELECT id FROM source_event WHERE business_id=$1 AND source_system=$2 AND idempotency_key=$3', [bizId, e.source, key]);
  return { id: ex!.id, duplicate: true };
}

// ---------------------------------------------------------------- products
export interface ProductRef { externalId?: string | null; sku?: string | null; name?: string | null; catalogId?: string | null }

/** Resuelve producto canónico. Coincidencia por nombre = SOLO sugerencia (PENDING), nunca decisión silenciosa. */
export async function resolveProduct(db: Db, bizId: string, source: string, ref: ProductRef): Promise<{ productId: string | null; variantId: string | null; aliasId: string | null }> {
  const extId = ref.externalId || ref.sku || (ref.name ? `name:${normName(ref.name)}` : null);
  if (!extId) {
    await raiseIssue(db, bizId, 'MISSING_SKU', 'product_ref', `${source}:sin-identificador`, { ref });
    return { productId: null, variantId: null, aliasId: null };
  }
  const existing = await one<any>(db, 'SELECT * FROM sku_alias WHERE business_id=$1 AND source_system=$2 AND external_id=$3', [bizId, source, extId]);
  if (existing) return { productId: existing.status === 'APPROVED' ? existing.product_id : null, variantId: existing.status === 'APPROVED' ? existing.variant_id : null, aliasId: existing.id };

  let productId: string | null = null, variantId: string | null = null, method: string | null = null, confidence = 0, suggested: string | null = null;
  if (ref.sku) {
    const p = await one<any>(db, 'SELECT id FROM product WHERE business_id=$1 AND upper(sku)=upper($2)', [bizId, ref.sku.trim()]);
    if (p) { productId = p.id; method = 'EXACT_SKU'; confidence = 1; }
    else {
      const v = await one<any>(db, `SELECT v.id, v.product_id FROM product_variant v JOIN product p ON p.id=v.product_id
        WHERE p.business_id=$1 AND upper(v.sku)=upper($2)`, [bizId, ref.sku.trim()]);
      if (v) { productId = v.product_id; variantId = v.id; method = 'VARIANT_SKU'; confidence = 1; }
    }
  }
  if (!productId && ref.name) {
    const cands = await q<any>(db, 'SELECT id, name FROM product WHERE business_id=$1 AND active', [bizId]);
    const target = new Set(normName(ref.name).split(' '));
    for (const c of cands) {
      const toks = new Set(normName(c.name).split(' '));
      const inter = [...target].filter((t) => toks.has(t)).length;
      const jac = inter / (new Set([...target, ...toks]).size || 1);
      if (jac > confidence) { confidence = jac; suggested = c.id; }
    }
    method = suggested ? 'NAME_SUGGESTION' : null;
  }
  const status = productId ? 'APPROVED' : 'PENDING';
  const a = await one<any>(db, `INSERT INTO sku_alias (business_id, source_system, external_id, external_sku, external_name, product_id, variant_id, status, match_method, confidence, suggested_product_id, reviewed_by, reviewed_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING id`,
    [bizId, source, extId, ref.sku ?? null, ref.name ?? null, productId, variantId, status, method, productId ? 1 : confidence || null, suggested,
      productId ? 'system:exact-match' : null, productId ? new Date().toISOString() : null]);
  if (!productId) await raiseIssue(db, bizId, 'MISSING_SKU', 'sku_alias', a!.id, { source, ref, suggested_product_id: suggested, confidence });
  return { productId, variantId, aliasId: a!.id };
}

/** Aprobación manual de un alias: propaga product_id a los ítems pendientes. */
export async function approveAlias(db: Db, bizId: string, aliasId: string, productId: string, actor: string) {
  await q(db, `UPDATE sku_alias SET status='APPROVED', product_id=$3, match_method=COALESCE(NULLIF(match_method,'NAME_SUGGESTION'),'MANUAL'), confidence=1, reviewed_by=$4, reviewed_at=now()
    WHERE id=$1 AND business_id=$2`, [aliasId, bizId, productId, actor]);
  const items = await q<any>(db, 'UPDATE order_item SET product_id=$2 WHERE sku_alias_id=$1 RETURNING order_id', [aliasId, productId]);
  await q(db, 'UPDATE conversation SET product_id=$2 WHERE id IN (SELECT id FROM conversation WHERE business_id=$1 AND product_id IS NULL AND referral->>\'sku_alias_id\'=$3)', [bizId, productId, aliasId]);
  await resolveIssue(db, bizId, 'MISSING_SKU', 'sku_alias', aliasId);
  for (const o of new Set(items.map((i) => i.order_id))) await applyDerivedCosts(db, o);
  await audit(db, bizId, actor, 'sku_alias.approve', 'sku_alias', aliasId, null, { productId });
}

// ---------------------------------------------------------------- customers
export async function upsertCustomer(db: Db, biz: Biz, phoneRaw: string | null | undefined, city?: string | null, province?: string | null) {
  const cc = biz.settings?.phone_country_code ?? '593';
  const n = normalizePhone(phoneRaw, cc);
  const h = phoneHash(n);
  if (!h) return null;
  const c = await one<{ id: string }>(db, `INSERT INTO customer (business_id, phone_hash, phone_masked, city, province) VALUES ($1,$2,$3,$4,$5)
    ON CONFLICT (business_id, phone_hash) DO UPDATE SET city=COALESCE(EXCLUDED.city, customer.city), province=COALESCE(EXCLUDED.province, customer.province)
    RETURNING id`, [biz.id, h, maskPhone(n), city ?? null, province ?? null]);
  return c!.id;
}

// ---------------------------------------------------------------- ads hierarchy
export async function upsertAdHierarchy(db: Db, bizId: string, h: {
  adAccountId: string; campaignExternalId: string; campaignName?: string | null; objective?: string | null;
  adsetExternalId: string; adsetName?: string | null; adExternalId: string; adName?: string | null; creativeExternalId?: string | null; creativeName?: string | null;
}) {
  const c = await one<any>(db, `INSERT INTO campaign (business_id, ad_account_id, external_id, name, objective) VALUES ($1,$2,$3,$4,$5)
    ON CONFLICT (business_id, external_id) DO UPDATE SET name=COALESCE(EXCLUDED.name,campaign.name), objective=COALESCE(EXCLUDED.objective,campaign.objective) RETURNING id`,
    [bizId, h.adAccountId, h.campaignExternalId, h.campaignName ?? null, h.objective ?? null]);
  const s = await one<any>(db, `INSERT INTO ad_set (business_id, campaign_id, external_id, name) VALUES ($1,$2,$3,$4)
    ON CONFLICT (business_id, external_id) DO UPDATE SET name=COALESCE(EXCLUDED.name,ad_set.name) RETURNING id`, [bizId, c.id, h.adsetExternalId, h.adsetName ?? null]);
  let creativeId: string | null = null;
  if (h.creativeExternalId) {
    const cr = await one<any>(db, `INSERT INTO creative (business_id, external_id, name) VALUES ($1,$2,$3)
      ON CONFLICT (business_id, external_id) DO UPDATE SET name=COALESCE(EXCLUDED.name,creative.name) RETURNING id`, [bizId, h.creativeExternalId, h.creativeName ?? null]);
    creativeId = cr.id;
  }
  const a = await one<any>(db, `INSERT INTO ad (business_id, campaign_id, ad_set_id, creative_id, external_id, name) VALUES ($1,$2,$3,$4,$5,$6)
    ON CONFLICT (business_id, external_id) DO UPDATE SET name=COALESCE(EXCLUDED.name,ad.name), creative_id=COALESCE(EXCLUDED.creative_id, ad.creative_id) RETURNING id`,
    [bizId, c.id, s.id, creativeId, h.adExternalId, h.adName ?? null]);
  return { campaignId: c.id as string, adSetId: s.id as string, adId: a.id as string };
}

export async function findAdByExternal(db: Db, bizId: string, adExternalId: string | null | undefined) {
  if (!adExternalId) return null;
  const a = await one<{ id: string }>(db, 'SELECT id FROM ad WHERE business_id=$1 AND external_id=$2', [bizId, adExternalId]);
  return a?.id ?? null;
}

// ---------------------------------------------------------------- ad insights (versionado)
export interface InsightRow {
  adAccountId: string; accountTimezone?: string | null; currency: string; date: string;
  campaignExternalId: string; campaignName?: string | null; adsetExternalId: string; adsetName?: string | null; adExternalId: string; adName?: string | null;
  attributionConfig: Record<string, unknown>; attributionConfigHash: string;
  spend: number; impressions: number; reach?: number | null; frequency?: number | null; clicks?: number | null; inlineLinkClicks?: number | null;
  ctr?: number | null; cpc?: number | null; cpm?: number | null; video3s?: number | null; videoPlays?: number | null; thruplays?: number | null;
  metaConversations?: number | null; metaConversionValue?: number | null; actions?: unknown; actionValues?: unknown; costPerActionType?: unknown; raw: unknown;
}

/** Upsert versionado: si Meta corrige un día, se crea versión nueva y la anterior queda auditable (is_current=false). */
export async function ingestAdInsight(db: Db, biz: Biz, r: InsightRow): Promise<'created' | 'updated' | 'unchanged'> {
  const { adId } = await upsertAdHierarchy(db, biz.id, { adAccountId: r.adAccountId, campaignExternalId: r.campaignExternalId, campaignName: r.campaignName,
    adsetExternalId: r.adsetExternalId, adsetName: r.adsetName, adExternalId: r.adExternalId, adName: r.adName });
  if (r.currency && r.currency !== biz.currency) await raiseIssue(db, biz.id, 'CURRENCY_MISMATCH', 'ad_account', r.adAccountId, { account_currency: r.currency, business_currency: biz.currency });
  const h = payloadHash(r.raw);
  const cur = await one<any>(db, `SELECT id, version, raw_payload_hash FROM ad_insight_daily WHERE business_id=$1 AND ad_account_id=$2 AND ad_external_id=$3 AND metric_date=$4 AND attribution_config_hash=$5 AND is_current`,
    [biz.id, r.adAccountId, r.adExternalId, r.date, r.attributionConfigHash]);
  if (cur && cur.raw_payload_hash === h) return 'unchanged';
  if (cur) await q(db, 'UPDATE ad_insight_daily SET is_current=false WHERE id=$1', [cur.id]);
  await q(db, `INSERT INTO ad_insight_daily (business_id, ad_account_id, ad_id, ad_external_id, metric_date, account_timezone, attribution_config_hash, attribution_config, version, is_current, currency,
      spend, impressions, reach, frequency, clicks, inline_link_clicks, ctr, cpc, cpm, video_3s_views, video_plays, thruplays, meta_conversations, meta_conversion_value, actions, action_values, cost_per_action_type, raw_payload_hash)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,true,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28)`,
    [biz.id, r.adAccountId, adId, r.adExternalId, r.date, r.accountTimezone ?? null, r.attributionConfigHash, JSON.stringify(r.attributionConfig), cur ? cur.version + 1 : 1, r.currency,
      r.spend, r.impressions, r.reach ?? null, r.frequency ?? null, r.clicks ?? null, r.inlineLinkClicks ?? null, r.ctr ?? null, r.cpc ?? null, r.cpm ?? null,
      r.video3s ?? null, r.videoPlays ?? null, r.thruplays ?? null, r.metaConversations ?? null, r.metaConversionValue ?? null,
      JSON.stringify(r.actions ?? null), JSON.stringify(r.actionValues ?? null), JSON.stringify(r.costPerActionType ?? null), h]);
  return cur ? 'updated' : 'created';
}

// ---------------------------------------------------------------- conversations
export interface CanonicalConversation {
  source: string; externalId: string; startedAt: string; phone?: string | null;
  product?: ProductRef | null; adExternalId?: string | null; campaignExternalId?: string | null; referral?: Record<string, unknown> | null;
}
export async function ingestConversation(db: Db, biz: Biz, c: CanonicalConversation) {
  const customerId = await upsertCustomer(db, biz, c.phone);
  const prod = c.product ? await resolveProduct(db, biz.id, c.source, c.product) : null;
  const adId = await findAdByExternal(db, biz.id, c.adExternalId);
  const referral = { ...(c.referral ?? {}), ...(prod?.aliasId ? { sku_alias_id: prod.aliasId } : {}), ...(c.campaignExternalId ? { campaign_external_id: c.campaignExternalId } : {}) };
  const r = await one<any>(db, `INSERT INTO conversation (business_id, source_system, external_id, customer_id, product_id, entry_ad_id, entry_ad_external_id, started_at, referral)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
    ON CONFLICT (business_id, source_system, external_id) DO UPDATE SET
      customer_id=COALESCE(EXCLUDED.customer_id, conversation.customer_id), product_id=COALESCE(EXCLUDED.product_id, conversation.product_id),
      entry_ad_id=COALESCE(EXCLUDED.entry_ad_id, conversation.entry_ad_id), entry_ad_external_id=COALESCE(EXCLUDED.entry_ad_external_id, conversation.entry_ad_external_id),
      referral=conversation.referral || EXCLUDED.referral
    RETURNING id, (xmax = 0) AS inserted`,
    [biz.id, c.source, c.externalId, customerId, prod?.productId ?? null, adId, c.adExternalId ?? null, c.startedAt, JSON.stringify(referral)]);
  if (c.adExternalId && !adId) await raiseIssue(db, biz.id, 'ORPHAN_CONVERSATION', 'conversation', r.id, { reason: 'Anuncio no existe aún en Meta sincronizado', ad_external_id: c.adExternalId });
  return { id: r.id as string, created: r.inserted as boolean };
}

// ---------------------------------------------------------------- orders
export interface CanonicalCost { type: string; amount: number; isActual: boolean; incurredAt: string; reference?: string | null; shipmentTracking?: string | null; notes?: string | null }
export interface CanonicalOrder {
  source: string; externalId: string; externalParentId?: string | null; externalUpdatedAt?: string | null;
  createdAt: string; codAmount: number; currency: string; sourceTimezone?: string | null;
  phone?: string | null; city?: string | null; province?: string | null; carrier?: string | null; trackingNumber?: string | null;
  status?: string | null; statusTime?: string | null; statusEventId?: string | null;
  conversationExternalId?: string | null; conversationSource?: string | null;
  attribution?: { adExternalId?: string | null; campaignExternalId?: string | null; method?: string | null; evidence?: unknown } | null;
  items: { externalLineId?: string | null; product: ProductRef; quantity: number; unitPrice: number; unitCost?: number | null }[];
  relatedOrder?: { source: string; externalId: string; relation: 'REDELIVERY' | 'DUPLICATE' } | null;
  /** El mismo pedido en otros sistemas (p.ej. pedido eFlow -> ID Dropi). Se concilian en UN solo pedido. */
  aliases?: { source: string; externalId: string }[];
  costs?: CanonicalCost[];
  raw?: unknown;
}

export async function findOrderByExternal(db: Db, bizId: string, source: string, externalId: string) {
  const r = await one<{ order_id: string }>(db, 'SELECT order_id FROM order_external_reference WHERE business_id=$1 AND source_system=$2 AND external_id=$3', [bizId, source, externalId]);
  return r?.order_id ?? null;
}
export async function findOrderByAnyExternal(db: Db, bizId: string, externalId: string) {
  const r = await q<{ order_id: string }>(db, 'SELECT DISTINCT order_id FROM order_external_reference WHERE business_id=$1 AND external_id=$2', [bizId, externalId]);
  return r.length === 1 ? r[0].order_id : null; // ambigüedad => no se concilia en silencio
}

export async function ingestOrder(db: Db, biz: Biz, o: CanonicalOrder): Promise<{ orderId: string; created: boolean }> {
  if (o.currency !== biz.currency) await raiseIssue(db, biz.id, 'CURRENCY_MISMATCH', 'order', `${o.source}:${o.externalId}`, { order_currency: o.currency, business_currency: biz.currency });
  let orderId = await findOrderByExternal(db, biz.id, o.source, o.externalId);
  for (const a of o.aliases ?? []) if (!orderId) orderId = await findOrderByExternal(db, biz.id, a.source, a.externalId);
  const created = !orderId;
  const customerId = await upsertCustomer(db, biz, o.phone, o.city, o.province);
  let conversationId: string | null = null;
  if (o.conversationExternalId) {
    const cv = await one<any>(db, 'SELECT id FROM conversation WHERE business_id=$1 AND external_id=$2 AND ($3::text IS NULL OR source_system=$3)',
      [biz.id, o.conversationExternalId, o.conversationSource ?? null]);
    conversationId = cv?.id ?? null;
  }
  if (!orderId) {
    let saleId: string | null = null, rootId: string | null = null, kind = 'ORIGINAL';
    if (o.relatedOrder) {
      const rel = await findOrderByExternal(db, biz.id, o.relatedOrder.source, o.relatedOrder.externalId);
      if (rel) {
        const ro = await one<any>(db, 'SELECT economic_sale_id, COALESCE(root_order_id, id) AS root FROM orders WHERE id=$1', [rel]);
        saleId = ro.economic_sale_id; rootId = ro.root;
        kind = o.relatedOrder.relation === 'REDELIVERY' ? 'REDELIVERY_SAME_SALE' : 'DUPLICATE_ACCIDENTAL';
      }
    }
    const ins = await one<any>(db, `INSERT INTO orders (business_id, economic_sale_id, root_order_id, order_kind, customer_id, conversation_id, currency, cod_amount, created_at_source, carrier, city, province, source_timezone)
      VALUES ($1, COALESCE($2::uuid, gen_random_uuid()), $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) RETURNING id`,
      [biz.id, saleId, rootId, kind, customerId, conversationId, o.currency, o.codAmount, o.createdAt, o.carrier ?? null, o.city ?? null, o.province ?? null, o.sourceTimezone ?? null]);
    orderId = ins.id as string;
    await q(db, `INSERT INTO order_external_reference (business_id, order_id, source_system, external_id, external_parent_id, external_updated_at, raw_payload_hash)
      VALUES ($1,$2,$3,$4,$5,$6,$7)`, [biz.id, orderId, o.source, o.externalId, o.externalParentId ?? null, o.externalUpdatedAt ?? null, o.raw ? payloadHash(o.raw) : null]);
    if (kind === 'ORIGINAL') await flagPossibleDuplicate(db, biz.id, orderId);
  } else {
    await q(db, `UPDATE orders SET customer_id=COALESCE($2, customer_id), conversation_id=COALESCE($3, conversation_id), carrier=COALESCE($4, carrier),
      city=COALESCE($5, city), province=COALESCE($6, province), updated_at=now() WHERE id=$1`, [orderId, customerId, conversationId, o.carrier ?? null, o.city ?? null, o.province ?? null]);
    await q(db, `UPDATE order_external_reference SET external_updated_at=COALESCE($3, external_updated_at), raw_payload_hash=COALESCE($4, raw_payload_hash)
      WHERE business_id=$1 AND source_system=$2 AND external_id=$5`, [biz.id, o.source, o.externalUpdatedAt ?? null, o.raw ? payloadHash(o.raw) : null, o.externalId]);
  }

  // Referencias externas del mismo pedido (propia + alias)
  for (const ref of [{ source: o.source, externalId: o.externalId }, ...(o.aliases ?? [])]) {
    await q(db, `INSERT INTO order_external_reference (business_id, order_id, source_system, external_id) VALUES ($1,$2,$3,$4) ON CONFLICT (business_id, source_system, external_id) DO NOTHING`,
      [biz.id, orderId, ref.source, ref.externalId]);
  }
  // Ítems: solo la fuente que creó el pedido (o una sin ítems previos) define las líneas, para no duplicarlas entre sistemas.
  const existingItems = await one<any>(db, 'SELECT count(*)::int n FROM order_item WHERE order_id=$1', [orderId]);
  const itemsAuthoritative = created || existingItems.n === 0 || (await one<any>(db, `SELECT 1 FROM order_item WHERE order_id=$1 AND external_line_id LIKE $2 LIMIT 1`, [orderId, `${o.source}:%`]));
  if (itemsAuthoritative) for (const [idx, it] of o.items.entries()) {
    const p = await resolveProduct(db, biz.id, o.source, it.product);
    await q(db, `INSERT INTO order_item (order_id, product_id, variant_id, sku_alias_id, external_line_id, quantity, unit_price, line_total, unit_cost_actual)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
      ON CONFLICT (order_id, external_line_id) DO UPDATE SET product_id=COALESCE(order_item.product_id, EXCLUDED.product_id),
        unit_cost_actual=COALESCE(EXCLUDED.unit_cost_actual, order_item.unit_cost_actual)`,
      [orderId, p.productId, p.variantId, p.aliasId, `${o.source}:${it.externalLineId ?? `line-${idx}`}`, it.quantity, it.unitPrice, it.unitPrice * it.quantity, it.unitCost ?? null]);
  }
  else for (const it of o.items) {
    // Fuente no autoritativa para líneas (p.ej. Dropi sobre pedido creado en eFlow): solo aporta costo unitario real.
    if (it.unitCost === null || it.unitCost === undefined) continue;
    const p = await resolveProduct(db, biz.id, o.source, it.product);
    if (p.productId) await q(db, 'UPDATE order_item SET unit_cost_actual=$3 WHERE order_id=$1 AND product_id=$2', [orderId, p.productId, it.unitCost]);
  }

  if (o.trackingNumber) await ensureShipment(db, orderId, o.trackingNumber, o.carrier ?? null);
  if (o.status) {
    await ingestLogisticsEvent(db, biz, { orderId, source: o.source, sourceStatus: o.status, eventTime: o.statusTime ?? o.externalUpdatedAt ?? o.createdAt,
      trackingNumber: o.trackingNumber ?? null, providerEventId: o.statusEventId ?? null, payload: { status: o.status, at: o.statusTime } , skipDerived: true });
  }
  for (const c of o.costs ?? []) await addCost(db, biz, orderId, c, o.source);
  if (o.attribution?.adExternalId || o.attribution?.campaignExternalId) {
    await q(db, `UPDATE orders SET updated_at=now() WHERE id=$1`, [orderId]);
    await q(db, `INSERT INTO source_event (business_id, source_system, event_type, external_id, idempotency_key, payload, payload_hash, process_status)
      VALUES ($1,$2,'order_attribution',$3,$4,$5,$6,'PROCESSED') ON CONFLICT DO NOTHING`,
      [biz.id, o.source, o.externalId, `${o.source}:order_attribution:${o.externalId}:${payloadHash(o.attribution)}`, JSON.stringify(o.attribution), payloadHash(o.attribution)]);
  }
  await computeAttribution(db, biz, orderId, o.attribution ?? null);
  await rebuildOrderProjection(db, biz, orderId);
  await applyDerivedCosts(db, orderId);
  return { orderId, created };
}

async function flagPossibleDuplicate(db: Db, bizId: string, orderId: string) {
  // Sugerencia (no se fusiona automáticamente): mismo cliente + mismo producto en ventana de 48 h.
  const d = await q<any>(db, `SELECT o2.id FROM orders o JOIN orders o2 ON o2.customer_id=o.customer_id AND o2.id<>o.id AND o2.order_kind='ORIGINAL'
      AND abs(extract(epoch FROM o2.created_at_source - o.created_at_source)) < 172800
    WHERE o.id=$1 AND o.customer_id IS NOT NULL LIMIT 1`, [orderId]);
  if (d.length) await raiseIssue(db, bizId, 'DUPLICATE_ORDER', 'order', orderId, { possible_duplicate_of: d[0].id, rule: 'mismo cliente < 48h; revisar y vincular manualmente' });
}

export async function ensureShipment(db: Db, orderId: string, tracking: string, carrier: string | null) {
  const ex = await one<any>(db, 'SELECT id FROM shipment WHERE order_id=$1 AND tracking_number=$2', [orderId, tracking]);
  if (ex) return ex.id as string;
  const prev = await one<any>(db, 'SELECT max(shipment_sequence) AS m FROM shipment WHERE order_id=$1', [orderId]);
  const seq = (prev?.m ?? 0) + 1;
  const s = await one<any>(db, `INSERT INTO shipment (order_id, shipment_sequence, is_redelivery, carrier, tracking_number) VALUES ($1,$2,$3,$4,$5) RETURNING id`,
    [orderId, seq, seq > 1, carrier, tracking]);
  return s.id as string;
}

/** Vincula manualmente un pedido como reentrega o duplicado de otro (misma venta económica). */
export async function linkOrders(db: Db, bizId: string, orderId: string, rootOrderId: string, relation: 'REDELIVERY' | 'DUPLICATE', actor: string) {
  const root = await one<any>(db, 'SELECT economic_sale_id, COALESCE(root_order_id,id) AS root FROM orders WHERE id=$1 AND business_id=$2', [rootOrderId, bizId]);
  if (!root) throw new Error('Pedido raíz no existe');
  const before = await one<any>(db, 'SELECT economic_sale_id, order_kind, root_order_id FROM orders WHERE id=$1 AND business_id=$2', [orderId, bizId]);
  if (!before) throw new Error('Pedido no existe');
  await q(db, `UPDATE orders SET economic_sale_id=$2, root_order_id=$3, order_kind=$4, updated_at=now() WHERE id=$1`,
    [orderId, root.economic_sale_id, root.root, relation === 'REDELIVERY' ? 'REDELIVERY_SAME_SALE' : 'DUPLICATE_ACCIDENTAL']);
  await resolveIssue(db, bizId, 'DUPLICATE_ORDER', 'order', orderId);
  await audit(db, bizId, actor, 'order.link', 'order', orderId, before, { root_order_id: root.root, relation });
}

// ---------------------------------------------------------------- logistics
export async function normalizeStatus(db: Db, bizId: string, source: string, sourceStatus: string): Promise<NormalizedStatus | null> {
  const m = await one<any>(db, 'SELECT normalized_status FROM status_mapping WHERE business_id=$1 AND source_system=$2 AND source_status=$3', [bizId, source, normStatusKey(sourceStatus)]);
  return (m?.normalized_status as NormalizedStatus) ?? null;
}

export async function ingestLogisticsEvent(db: Db, biz: Biz, e: {
  orderId: string; source: string; sourceStatus: string; eventTime: string; trackingNumber?: string | null; providerEventId?: string | null;
  payload: unknown; sourceEventId?: string | null; skipDerived?: boolean;
}) {
  const normalized = await normalizeStatus(db, biz.id, e.source, e.sourceStatus);
  if (!normalized) await raiseIssue(db, biz.id, 'UNKNOWN_LOGISTIC_STATUS', 'status', `${e.source}:${normStatusKey(e.sourceStatus)}`, { example_order_id: e.orderId });
  const shipmentId = e.trackingNumber ? await ensureShipment(db, e.orderId, e.trackingNumber, null) : (await one<any>(db, 'SELECT id FROM shipment WHERE order_id=$1 ORDER BY shipment_sequence DESC LIMIT 1', [e.orderId]))?.id ?? null;
  const key = e.providerEventId ? `${e.source}:logistics:${e.providerEventId}` : `${e.source}:logistics:${e.orderId}:${normStatusKey(e.sourceStatus)}:${new Date(e.eventTime).toISOString()}:${e.trackingNumber ?? ''}`;
  const ins = await one<any>(db, `INSERT INTO logistics_event (business_id, order_id, shipment_id, source_system, source_status, normalized_status, event_time, source_event_id, payload_hash, idempotency_key)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT (business_id, idempotency_key) DO NOTHING RETURNING id`,
    [biz.id, e.orderId, shipmentId, e.source, e.sourceStatus, normalized, e.eventTime, e.sourceEventId ?? null, payloadHash(e.payload), key]);
  if (!ins) return { duplicate: true };
  if (!e.skipDerived) {
    await rebuildOrderProjection(db, biz, e.orderId);
    await applyDerivedCosts(db, e.orderId);
  }
  return { duplicate: false };
}

/** Proyección del estado del pedido a partir de TODOS sus eventos ordenados por event_time (tolera eventos fuera de orden). */
export async function rebuildOrderProjection(db: Db, biz: Biz, orderId: string) {
  const ev = await q<any>(db, `SELECT e.*, s.shipment_sequence FROM logistics_event e LEFT JOIN shipment s ON s.id=e.shipment_id WHERE e.order_id=$1 ORDER BY e.event_time, e.received_at`, [orderId]);
  const first = (pred: (s: NormalizedStatus) => boolean) => ev.find((x) => x.normalized_status && pred(x.normalized_status))?.event_time ?? null;
  const dispatched = first((s) => DISPATCHED_OR_LATER.includes(s));
  const confirmed = first((s) => s === 'CONFIRMED' || s === 'READY_TO_DISPATCH' || DISPATCHED_OR_LATER.includes(s));
  const rejected = first((s) => NOT_SOLD.includes(s));
  const delivered = first((s) => s === 'DELIVERED');
  const lastKnown = [...ev].reverse().find((x) => x.normalized_status);
  const last = ev[ev.length - 1];
  const status: NormalizedStatus | null = lastKnown?.normalized_status ?? null;
  const returned = status === 'RETURNED' ? lastKnown.event_time : null;
  const closed = status && (CLOSED_AFTER_DISPATCH.includes(status) || NOT_SOLD.includes(status)) ? lastKnown.event_time : null;
  await q(db, `UPDATE orders SET confirmed_at=$2, dispatched_at=$3, delivered_at=$4, returned_at=$5, closed_at=$6, rejected_at=$7, status_normalized=$8, status_source=$9, updated_at=now() WHERE id=$1`,
    [orderId, confirmed, dispatched, delivered, returned, closed, rejected, status, last?.source_status ?? null]);

  // Intentos por envío (proyección reconstruible)
  const shipments = await q<any>(db, 'SELECT id FROM shipment WHERE order_id=$1', [orderId]);
  for (const s of shipments) {
    await q(db, 'DELETE FROM shipment_attempt WHERE shipment_id=$1', [s.id]);
    const attempts = ev.filter((x) => x.shipment_id === s.id && ['DELIVERY_ATTEMPT', 'DELIVERY_EXCEPTION', 'DELIVERED'].includes(x.normalized_status));
    // Un DELIVERY_ATTEMPT seguido de DELIVERED en el mismo día es el mismo intento.
    let n = 0;
    for (let i = 0; i < attempts.length; i++) {
      const a = attempts[i];
      const prev = attempts[i - 1];
      if (prev && prev.normalized_status === 'DELIVERY_ATTEMPT' && a.normalized_status !== 'DELIVERY_ATTEMPT'
        && Math.abs(new Date(a.event_time).getTime() - new Date(prev.event_time).getTime()) < 12 * 3600e3) {
        await q(db, `UPDATE shipment_attempt SET outcome=$3 WHERE shipment_id=$1 AND delivery_attempt_number=$2`, [s.id, n, a.normalized_status === 'DELIVERED' ? 'DELIVERED' : 'FAILED']);
        continue;
      }
      n++;
      await q(db, `INSERT INTO shipment_attempt (shipment_id, delivery_attempt_number, attempted_at, outcome) VALUES ($1,$2,$3,$4)`,
        [s.id, n, a.event_time, a.normalized_status === 'DELIVERED' ? 'DELIVERED' : a.normalized_status === 'DELIVERY_EXCEPTION' ? 'FAILED' : 'PENDING']);
    }
    const lastS = [...ev].reverse().find((x) => x.shipment_id === s.id && x.normalized_status);
    await q(db, 'UPDATE shipment SET status_normalized=$2, status_source=$3 WHERE id=$1', [s.id, lastS?.normalized_status ?? null, lastS?.source_status ?? null]);
  }
  const o = await one<any>(db, 'SELECT created_at_source, dispatched_at, delivered_at FROM orders WHERE id=$1', [orderId]);
  if ((o.dispatched_at && o.dispatched_at < o.created_at_source) || (o.delivered_at && o.dispatched_at && o.delivered_at < o.dispatched_at))
    await raiseIssue(db, biz.id, 'TIMESTAMP_CONFLICT', 'order', orderId, { created: o.created_at_source, dispatched: o.dispatched_at, delivered: o.delivered_at });
}

// ---------------------------------------------------------------- costs
export async function addCost(db: Db, biz: Biz, orderId: string, c: CanonicalCost, source: string) {
  const shipmentId = c.shipmentTracking ? (await one<any>(db, 'SELECT id FROM shipment WHERE order_id=$1 AND tracking_number=$2', [orderId, c.shipmentTracking]))?.id ?? null : null;
  const key = `${source}:cost:${orderId}:${c.type}:${c.reference ?? ''}:${shipmentId ?? ''}:${c.amount}:${c.isActual}`;
  const ins = await one<any>(db, `INSERT INTO order_cost (business_id, order_id, shipment_id, cost_type, amount, currency, incurred_at, source, source_reference, is_actual, is_estimated, notes, idempotency_key)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) ON CONFLICT (business_id, idempotency_key) DO NOTHING RETURNING id`,
    [biz.id, orderId, shipmentId, c.type, c.amount, biz.currency, c.incurredAt, source, c.reference ?? null, c.isActual, !c.isActual, c.notes ?? null, key]);
  if (ins && c.isActual) {
    // Un costo real reemplaza (sin borrar) a las estimaciones del mismo tipo y envío.
    await q(db, `UPDATE order_cost SET superseded_by=$1 WHERE order_id=$2 AND cost_type=$3 AND is_estimated AND superseded_by IS NULL
      AND ($4::uuid IS NULL OR shipment_id IS NULL OR shipment_id=$4)`, [ins.id, orderId, c.type, shipmentId]);
  }
  return ins?.id ?? null;
}

// ---------------------------------------------------------------- COD
export async function ingestCollection(db: Db, biz: Biz, c: { orderExternalRef: string; amount: number; collectedAt: string; collector?: string | null; source: string; reference?: string | null }) {
  const orderId = await findOrderByAnyExternal(db, biz.id, c.orderExternalRef);
  if (!orderId) { await raiseIssue(db, biz.id, 'ORPHAN_ORDER', 'collection', `${c.source}:${c.orderExternalRef}`, c); return { status: 'orphan' as const }; }
  const key = `${c.source}:collection:${c.reference ?? `${c.orderExternalRef}:${c.amount}:${c.collectedAt}`}`;
  const r = await one<any>(db, `INSERT INTO cod_collection (business_id, order_id, amount, currency, collected_at, collector, source, source_reference, idempotency_key)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (business_id, idempotency_key) DO NOTHING RETURNING id`,
    [biz.id, orderId, c.amount, biz.currency, c.collectedAt, c.collector ?? null, c.source, c.reference ?? null, key]);
  return { status: r ? ('created' as const) : ('duplicate' as const) };
}

export interface CanonicalSettlement {
  orderExternalRef?: string | null; movementType?: string | null; batch?: string | null; amountGross: number; fees?: number | null; amountNet?: number | null;
  currency?: string | null; settledAt: string; source: string; reference?: string | null; importBatchId?: string | null;
}
export async function ingestSettlement(db: Db, biz: Biz, s: CanonicalSettlement) {
  const orderId = s.orderExternalRef ? await findOrderByAnyExternal(db, biz.id, s.orderExternalRef) : null;
  const fees = s.fees ?? 0;
  const type = s.movementType ?? 'COD_SETTLEMENT';
  const key = `${s.source}:settlement:${s.reference ?? `${s.orderExternalRef ?? ''}:${type}:${s.amountGross}:${fees}:${s.settledAt}`}`;
  if ((s.currency ?? biz.currency) !== biz.currency) await raiseIssue(db, biz.id, 'CURRENCY_MISMATCH', 'settlement', key, s);
  const r = await one<any>(db, `INSERT INTO cod_settlement (business_id, order_id, external_order_ref, movement_type, settlement_batch, amount_gross, fees, amount_net, currency, settled_at, source, source_reference, import_batch_id, idempotency_key)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) ON CONFLICT (business_id, idempotency_key) DO NOTHING RETURNING id`,
    [biz.id, orderId, s.orderExternalRef ?? null, type, s.batch ?? null, s.amountGross, fees, s.amountNet ?? s.amountGross - fees, s.currency ?? biz.currency, s.settledAt, s.source, s.reference ?? null, s.importBatchId ?? null, key]);
  if (!r) return { status: 'duplicate' as const, orderId };
  if (!orderId && s.orderExternalRef) await raiseIssue(db, biz.id, 'ORPHAN_ORDER', 'settlement', r.id, { order_ref: s.orderExternalRef });
  if (orderId && type === 'COD_SETTLEMENT') {
    const n = await one<any>(db, `SELECT count(*)::int AS n FROM cod_settlement WHERE order_id=$1 AND movement_type='COD_SETTLEMENT'`, [orderId]);
    if (n.n > 1) await raiseIssue(db, biz.id, 'DUPLICATE_SETTLEMENT', 'order', orderId, { settlements: n.n });
    await resolveIssue(db, biz.id, 'MISSING_SETTLEMENT', 'order', orderId);
    if (fees > 0) await addCost(db, biz, orderId, { type: 'COLLECTION_FEE', amount: fees, isActual: true, incurredAt: s.settledAt, reference: `settlement:${r.id}` }, s.source);
  } else if (orderId) {
    // Movimientos no-COD asociados a pedido: se registran en el ledger correspondiente (nunca como ingreso).
    const amt = Math.abs(s.amountGross);
    if (type === 'FEE') await addCost(db, biz, orderId, { type: 'COLLECTION_FEE', amount: amt, isActual: true, incurredAt: s.settledAt, reference: `settlement:${r.id}` }, s.source);
    else if (type === 'RETURN_CHARGE') await addCost(db, biz, orderId, { type: 'RETURN_SHIPPING', amount: amt, isActual: true, incurredAt: s.settledAt, reference: `settlement:${r.id}` }, s.source);
    else if (type === 'ADJUSTMENT') await addAdjustment(db, biz, { orderId, type: 'OTHER', amount: s.amountGross, effectiveAt: s.settledAt, source: s.source, reference: `settlement:${r.id}` });
  }
  return { status: 'created' as const, orderId };
}

export async function addAdjustment(db: Db, biz: Biz, a: { orderId?: string | null; productId?: string | null; type: string; amount: number; effectiveAt: string; source: string; notes?: string | null; reference?: string | null }) {
  const key = `${a.source}:adj:${a.reference ?? `${a.orderId ?? ''}:${a.type}:${a.amount}:${a.effectiveAt}`}`;
  return one(db, `INSERT INTO financial_adjustment (business_id, order_id, product_id, adjustment_type, amount, currency, effective_at, source, notes, idempotency_key)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT (business_id, idempotency_key) DO NOTHING RETURNING id`,
    [biz.id, a.orderId ?? null, a.productId ?? null, a.type, a.amount, biz.currency, a.effectiveAt, a.source, a.notes ?? null, key]);
}

export async function audit(db: Db, bizId: string | null, actor: string, action: string, entityType: string | null, entityId: string | null, before: unknown, after: unknown) {
  await q(db, 'INSERT INTO audit_log (business_id, actor, action, entity_type, entity_id, before, after) VALUES ($1,$2,$3,$4,$5,$6,$7)',
    [bizId, actor, action, entityType, entityId, before === null ? null : JSON.stringify(before), after === null ? null : JSON.stringify(after)]);
}
