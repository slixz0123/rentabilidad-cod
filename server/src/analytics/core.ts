// Motor analítico: carga hechos (ventas, gasto, conversaciones) y calcula métricas con trazabilidad.
import type { Db } from '../db/pool';
import { one, q } from '../db/pool';
import type { Biz } from '../domain/ingest';
import { allocateSpend, type AdProductStats, type Mapping, type SpendRow } from '../finance/allocation';
import {
  contributionMarginPct, contributionProfit, cpa, deliveryRates, pct, reconcileAdSpend, ratioMetric, roas, round, safeDiv,
  DEFAULT_HOLD_RATE, DEFAULT_HOOK_RATE, type RatioDefinition,
} from '../../../shared/metrics';
import { METRICS } from '../../../shared/definitions';

export type Cohort = 'created' | 'confirmed' | 'dispatched' | 'delivered';
export type RevenueBasis = 'settled' | 'collected' | 'delivered';
export interface Filter {
  from: string; to: string; cohort: Cohort; includeEstimatedAttribution: boolean; basis: RevenueBasis;
  productId?: string | null; campaignId?: string | null;
}

export interface SaleFact {
  sale_id: string; root_order_id: string; external_refs: string[]; created_at: string; confirmed_at: string | null; dispatched_at: string | null;
  delivered_at: string | null; returned_at: string | null; outcome: string; status_normalized: string | null; status_source: string | null;
  carrier: string | null; city: string | null; province: string | null; cod_amount: number; attempts: number; shipments: number; order_count: number;
  has_reattempt: boolean; attribution_level: string | null; chosen_ad_id: string | null; ad_set_id: string | null; campaign_id: string | null;
  conversation_id: string | null; items: { product_id: string | null; line_total: number; quantity: number; item_id: string; has_product_cost: boolean }[];
  costs: Record<string, number>; recovered: number; collected: number; settled: number; settlement_count: number; adjustments: number; estimated_cost_total: number;
}

const COHORT_COL: Record<Cohort, string> = { created: 'created_at', confirmed: 'confirmed_at', dispatched: 'dispatched_at', delivered: 'delivered_at' };

export async function loadSales(db: Db, biz: Biz, f: Pick<Filter, 'from' | 'to' | 'cohort'>): Promise<SaleFact[]> {
  const col = COHORT_COL[f.cohort];
  return q<SaleFact>(db, `
    SELECT s.*, a.attribution_level, a.chosen_ad_id, ad.ad_set_id, ad.campaign_id,
      (SELECT array_agg(x.source_system || ':' || x.external_id) FROM order_external_reference x JOIN orders o ON o.id=x.order_id WHERE o.economic_sale_id=s.sale_id) AS external_refs,
      COALESCE((SELECT json_agg(json_build_object('item_id', it.id, 'product_id', it.product_id, 'line_total', it.line_total, 'quantity', it.quantity,
         'has_product_cost', EXISTS (SELECT 1 FROM order_cost c WHERE c.order_item_id=it.id AND c.cost_type='PRODUCT_COST' AND c.superseded_by IS NULL)))
        FROM order_item it WHERE it.order_id=s.root_order_id), '[]'::json) AS items,
      m.costs, m.recovered, m.collected, m.settled, m.settlement_count, m.adjustments, m.estimated_cost_total
    FROM v_sale s
    LEFT JOIN order_attribution a ON a.order_id=s.root_order_id
    LEFT JOIN ad ON ad.id=a.chosen_ad_id
    JOIN v_sale_money m ON m.sale_id=s.sale_id
    WHERE s.business_id=$1 AND s.${col} IS NOT NULL AND (s.${col} AT TIME ZONE $2)::date BETWEEN $3::date AND $4::date`,
    [biz.id, biz.timezone, f.from, f.to]);
}

export async function primaryAttributionHash(db: Db, biz: Biz): Promise<{ hash: string | null; warning: string | null }> {
  if (biz.settings?.primary_attribution_hash) return { hash: biz.settings.primary_attribution_hash, warning: null };
  const hs = await q<any>(db, `SELECT attribution_config_hash h, max(fetched_at) f FROM ad_insight_daily WHERE business_id=$1 AND is_current GROUP BY 1 ORDER BY f DESC`, [biz.id]);
  if (hs.length > 1) return { hash: hs[0].h, warning: 'Existen varias configuraciones de atribución de Meta; se usa la más reciente. Defina la primaria en Configuración para evitar doble conteo.' };
  return { hash: hs[0]?.h ?? null, warning: null };
}

export interface SpendFact extends SpendRow {
  adSetId: string; impressions: number; reach: number; clicks: number; inline_link_clicks: number; video_3s_views: number; video_plays: number; thruplays: number;
  meta_conversations: number; meta_conversion_value: number; account_timezone: string | null;
}
export async function loadSpend(db: Db, biz: Biz, f: Pick<Filter, 'from' | 'to'>) {
  const { hash, warning } = await primaryAttributionHash(db, biz);
  const rows = await q<any>(db, `SELECT i.ad_id AS "adId", ad.campaign_id AS "campaignId", ad.ad_set_id AS "adSetId", i.metric_date AS date, i.spend::float8 AS spend,
      i.impressions, COALESCE(i.reach,0) reach, COALESCE(i.clicks,0) clicks, COALESCE(i.inline_link_clicks,0) inline_link_clicks, COALESCE(i.video_3s_views,0) video_3s_views,
      COALESCE(i.video_plays,0) video_plays, COALESCE(i.thruplays,0) thruplays, COALESCE(i.meta_conversations,0) meta_conversations,
      i.meta_conversion_value::float8 meta_conversion_value, i.account_timezone
    FROM ad_insight_daily i JOIN ad ON ad.id=i.ad_id
    WHERE i.business_id=$1 AND i.is_current AND i.attribution_config_hash=$2 AND i.metric_date BETWEEN $3::date AND $4::date`, [biz.id, hash, f.from, f.to]);
  const warnings: string[] = warning ? [warning] : [];
  const tzs = new Set(rows.map((r) => r.account_timezone).filter(Boolean));
  if ([...tzs].some((t) => t !== biz.timezone)) warnings.push(`El gasto diario de Meta se reporta en la zona horaria de la cuenta (${[...tzs].join(', ')}), distinta a la del negocio (${biz.timezone}).`);
  return { rows: rows as SpendFact[], warnings, attributionHash: hash };
}

export async function loadMappings(db: Db, bizId: string): Promise<Mapping[]> {
  return q<Mapping>(db, `SELECT id, ad_id AS "adId", campaign_id AS "campaignId", product_id AS "productId", allocation_method AS method,
    allocation_weight::float8 AS weight, valid_from::text AS "validFrom", valid_to::text AS "validTo" FROM ad_product_mapping WHERE business_id=$1`, [bizId]);
}

export const isAttributed = (s: SaleFact, includeC: boolean) => s.attribution_level === 'A' || s.attribution_level === 'B' || (includeC && s.attribution_level === 'C');

export function countSales(sales: SaleFact[]) {
  const c = {
    generated: sales.length,
    confirmed: sales.filter((s) => s.confirmed_at).length,
    dispatched: sales.filter((s) => s.dispatched_at).length,
    delivered: sales.filter((s) => s.outcome === 'DELIVERED').length,
    returned: sales.filter((s) => s.outcome === 'RETURNED').length,
    closedNotDelivered: sales.filter((s) => s.outcome === 'CLOSED_NOT_DELIVERED').length,
    open: sales.filter((s) => s.outcome === 'OPEN_DISPATCHED').length,
    withReattempt: sales.filter((s) => s.dispatched_at && s.has_reattempt).length,
    settled: sales.filter((s) => s.settlement_count > 0).length,
    notSold: sales.filter((s) => s.outcome === 'NOT_SOLD').length,
    attempts: sales.reduce((a, s) => a + s.attempts, 0),
  };
  return c;
}

export function revenues(sales: SaleFact[]) {
  const sum = (xs: SaleFact[], f: (s: SaleFact) => number) => round(xs.reduce((a, s) => a + f(s), 0));
  return {
    projected: sum(sales.filter((s) => s.outcome === 'PRE_DISPATCH' || s.outcome === 'OPEN_DISPATCHED'), (s) => s.cod_amount),
    delivered: sum(sales.filter((s) => s.outcome === 'DELIVERED'), (s) => s.cod_amount),
    collected: sum(sales, (s) => s.collected),
    settled: sum(sales, (s) => s.settled),
  };
}

const C = (s: SaleFact, t: string) => Number(s.costs?.[t] ?? 0);

/** Requiere costo de producto según política (momento de incurrencia). */
function productCostRequired(s: SaleFact, policy: string) {
  if (policy === 'incurred_on_delivery') return s.outcome === 'DELIVERED';
  return !!s.dispatched_at;
}

export function contributionFor(sales: SaleFact[], basis: RevenueBasis, adSpend: number, extraAdjustments: number, settings: any, revenueShare?: (s: SaleFact) => number) {
  const share = revenueShare ?? (() => 1);
  const policy = settings?.product_cost_incurred_on ?? 'incurred_on_dispatch';
  const rev = (s: SaleFact) => (basis === 'settled' ? s.settled : basis === 'collected' ? s.collected : s.outcome === 'DELIVERED' ? s.cod_amount : 0);
  const sum = (f: (s: SaleFact) => number) => round(sales.reduce((a, s) => a + f(s) * share(s), 0));
  const missingCost = sales.filter((s) => productCostRequired(s, policy) && s.items.some((i) => !i.has_product_cost));
  const res = contributionProfit({
    revenueRealized: sum(rev),
    productCost: missingCost.length ? null : sum((s) => C(s, 'PRODUCT_COST')),
    outboundShipping: sum((s) => C(s, 'OUTBOUND_SHIPPING')),
    redeliveryShipping: sum((s) => C(s, 'REDELIVERY_SHIPPING')),
    returnShipping: sum((s) => C(s, 'RETURN_SHIPPING')),
    collectionFees: sum((s) => C(s, 'COLLECTION_FEE') + C(s, 'PAYMENT_FEE')),
    platformFees: sum((s) => C(s, 'PLATFORM_FEE')),
    variableTaxes: sum((s) => C(s, 'TAX')),
    otherVariableCosts: sum((s) => C(s, 'PACKAGING') + C(s, 'INSURANCE') + C(s, 'OTHER_VARIABLE_COST') + C(s, 'DISCOUNT') + C(s, 'REFUND') + C(s, 'ADVERTISING_ALLOCATED')),
    advertisingAllocated: round(adSpend),
    adjustments: round(sum((s) => s.adjustments) + extraAdjustments),
    recoveries: sum((s) => s.recovered),
  }, settings?.missing_cost_policy === 'partial' ? 'partial' : 'null');
  if (!res.complete) {
    res.lines[1].amount = -sum((s) => C(s, 'PRODUCT_COST'));
    res.warnings[0] = `${missingCost.length} venta(s) sin costo de producto: utilidad ${res.value === null ? 'no calculada' : 'parcial'}; no se asume costo 0.`;
    res.partialValue = round(res.lines.reduce((a, l) => a + (l.amount ?? 0), 0)); // parcial = costos conocidos, faltantes excluidos
    if (res.value !== null) res.value = res.partialValue;
  }
  const open = sales.filter((s) => s.outcome === 'OPEN_DISPATCHED').length;
  if (open) res.warnings.push(`${open} venta(s) aún en tránsito: sus costos ya incurridos se incluyen y su ingreso todavía no (cohorte abierta).`);
  const deliveredNoSettle = sales.filter((s) => s.outcome === 'DELIVERED' && s.settlement_count === 0).length;
  if (basis === 'settled' && deliveredNoSettle) res.warnings.push(`${deliveredNoSettle} venta(s) entregadas aún sin liquidación: el ingreso liquidado puede crecer.`);
  const est = round(sales.reduce((a, s) => a + s.estimated_cost_total * share(s), 0));
  if (est > 0) res.warnings.push(`Incluye ${est.toFixed(2)} en costos ESTIMADOS (reemplazados automáticamente al llegar costos reales).`);
  return { ...res, missingCostSales: missingCost.map((s) => s.sale_id), revenue: sum(rev) };
}

export async function fixedCostsFor(db: Db, bizId: string, from: string, to: string) {
  const rows = await q<any>(db, `SELECT amount::float8 amount, period_start::text ps, period_end::text pe FROM fixed_cost WHERE business_id=$1 AND period_start <= $3 AND period_end >= $2`, [bizId, from, to]);
  const day = 86400e3;
  const dFrom = Date.parse(from), dTo = Date.parse(to);
  let total = 0;
  const covered = new Set<number>();
  for (const r of rows) {
    const ps = Date.parse(r.ps), pe = Date.parse(r.pe);
    const days = (pe - ps) / day + 1;
    const ovS = Math.max(ps, dFrom), ovE = Math.min(pe, dTo);
    const ov = (ovE - ovS) / day + 1;
    if (ov > 0) { total += (r.amount * ov) / days; for (let t = ovS; t <= ovE; t += day) covered.add(t); }
  }
  const periodDays = (dTo - dFrom) / day + 1;
  return { total: round(total), coverage: covered.size / periodDays };
}

async function freshness(db: Db, bizId: string) {
  return q<any>(db, `SELECT provider, status, last_success_at, last_attempt_at, last_error FROM integration WHERE business_id=$1`, [bizId]);
}

export function adProductStats(sales: SaleFact[], includeC: boolean): AdProductStats {
  const st: AdProductStats = new Map();
  for (const s of sales) {
    if (!s.chosen_ad_id || !isAttributed(s, includeC)) continue;
    const m = st.get(s.chosen_ad_id) ?? new Map();
    for (const it of s.items) {
      if (!it.product_id) continue;
      const v = m.get(it.product_id) ?? { orders: 0, revenue: 0 };
      v.orders += 1; v.revenue += Number(it.line_total);
      m.set(it.product_id, v);
    }
    st.set(s.chosen_ad_id, m);
  }
  return st;
}

function metric(key: string, value: number | null, extra: { denominator?: number | null; quality?: string[]; source?: string; partial?: number | null } = {}) {
  const d = METRICS[key];
  return { key, label: d?.label ?? key, value: value === null ? null : round(value, 4), formula: d?.formula, source: extra.source ?? d?.source, unit: d?.unit,
    denominator: extra.denominator ?? null, quality: extra.quality ?? [], partial_value: extra.partial ?? null, display_null: value === null ? 'N/D — sin eventos en el denominador' : undefined };
}

export async function summary(db: Db, biz: Biz, f: Filter) {
  const includeC = f.includeEstimatedAttribution;
  const [sales, spend, mappings, fresh] = await Promise.all([loadSales(db, biz, f), loadSpend(db, biz, f), loadMappings(db, biz.id), freshness(db, biz.id)]);
  const conv = await one<any>(db, `SELECT count(*)::int total, count(*) FILTER (WHERE entry_ad_id IS NOT NULL)::int attributed FROM conversation
    WHERE business_id=$1 AND (started_at AT TIME ZONE $2)::date BETWEEN $3::date AND $4::date`, [biz.id, biz.timezone, f.from, f.to]);
  const attributed = sales.filter((s) => isAttributed(s, includeC));
  const c = countSales(sales);
  const ca = countSales(attributed);
  const rev = revenues(sales);
  const revA = revenues(attributed);
  const tot = (k: keyof SpendFact) => spend.rows.reduce((a, r) => a + Number(r[k] ?? 0), 0);
  const totalSpend = round(tot('spend'));
  const alloc = allocateSpend(spend.rows, mappings, adProductStats(sales, includeC));
  const recon = reconcileAdSpend(totalSpend, alloc.totals.allocated, alloc.totals.unallocated, Number(biz.settings?.money_tolerance ?? 0.01));
  const dr = deliveryRates(c);
  const adjNoOrder = await one<any>(db, `SELECT COALESCE(sum(amount),0)::float8 s FROM financial_adjustment WHERE business_id=$1 AND order_id IS NULL
    AND (effective_at AT TIME ZONE $2)::date BETWEEN $3::date AND $4::date`, [biz.id, biz.timezone, f.from, f.to]);
  const contrib = contributionFor(sales, f.basis, totalSpend, adjNoOrder.s, biz.settings);
  // Sin fuente => N/D (nunca 0): distingue "no hubo dinero" de "no tenemos el dato".
  const src = await one<any>(db, `SELECT EXISTS (SELECT 1 FROM cod_collection WHERE business_id=$1) AS coll, EXISTS (SELECT 1 FROM cod_settlement WHERE business_id=$1) AS settl`, [biz.id]);
  const hasMetaValue = spend.rows.some((r) => r.meta_conversion_value !== null);
  const noSrc = (has: boolean, v: number) => (has ? v : null);
  const fixed = await fixedCostsFor(db, biz.id, f.from, f.to);
  const net = contrib.value !== null && fixed.coverage >= 0.999 ? round(contrib.value - fixed.total) : null;
  const videoData = { video_3s_views: tot('video_3s_views'), impressions: tot('impressions'), thruplays: tot('thruplays'), video_plays: tot('video_plays'), reach: tot('reach'), clicks: tot('clicks'), inline_link_clicks: tot('inline_link_clicks') };
  const hookDef: RatioDefinition = biz.settings?.hook_rate_definition ?? DEFAULT_HOOK_RATE;
  const holdDef: RatioDefinition = biz.settings?.hold_rate_definition ?? DEFAULT_HOLD_RATE;
  const hubDef: RatioDefinition | null = biz.settings?.hub_rate_definition ?? null;
  const attrQuality = includeC ? ['Incluye atribución probabilística (nivel C, estimada).'] : ['Solo atribución determinística/fuerte (A+B).'];
  const noAttr = sales.filter((s) => !isAttributed(s, includeC)).length;
  if (noAttr) attrQuality.push(`${noAttr} venta(s) sin atribución en el denominador excluidas.`);
  const revKey = f.basis === 'settled' ? revA.settled : f.basis === 'collected' ? revA.collected : revA.delivered;

  const metrics = [
    metric('spend', totalSpend, { quality: spend.warnings }),
    metric('meta_conversations', tot('meta_conversations')),
    metric('real_conversations', conv.total),
    metric('cost_per_meta_conversation', cpa(totalSpend, tot('meta_conversations')), { denominator: tot('meta_conversations') }),
    metric('cost_per_real_conversation', cpa(totalSpend, conv.attributed), { denominator: conv.attributed, quality: ['Denominador: conversaciones con anuncio de entrada identificado.'] }),
    metric('orders_generated', c.generated), metric('orders_confirmed', c.confirmed), metric('orders_dispatched', c.dispatched), metric('orders_delivered', c.delivered),
    metric('delivery_rate_dispatched', dr.deliveryRateDispatched, { denominator: dr.denominators.dispatched }),
    metric('delivery_rate_closed', dr.deliveryRateClosed, { denominator: dr.denominators.closed }),
    metric('open_rate', dr.openRate, { denominator: c.dispatched }), metric('return_rate', dr.returnRate, { denominator: c.dispatched }),
    metric('reattempt_rate', dr.reattemptRate, { denominator: c.dispatched }),
    metric('revenue_projected', rev.projected), metric('revenue_delivered', rev.delivered), metric('revenue_collected', noSrc(src.coll, rev.collected), { quality: src.coll ? [] : ['Sin fuente de recaudo cargada (transportadora/proveedor).'] }), metric('revenue_settled', noSrc(src.settl, rev.settled), { quality: src.settl ? [] : ['Sin liquidaciones importadas.'] }),
    metric('cpa_generated', cpa(totalSpend, ca.generated), { denominator: ca.generated, quality: attrQuality }),
    metric('cpa_confirmed', cpa(totalSpend, ca.confirmed), { denominator: ca.confirmed, quality: attrQuality }),
    metric('cpa_dispatched', cpa(totalSpend, ca.dispatched), { denominator: ca.dispatched, quality: attrQuality }),
    metric('cpa_delivered', cpa(totalSpend, ca.delivered), { denominator: ca.delivered, quality: attrQuality }),
    metric('roas_meta', hasMetaValue ? roas(tot('meta_conversion_value'), totalSpend) : null, { denominator: totalSpend, quality: hasMetaValue ? [] : ['Meta no reportó valor de conversión para los action types configurados (habitual en campañas de mensajes).'] }),
    metric('roas_delivered', roas(revA.delivered, totalSpend), { denominator: totalSpend, quality: attrQuality }),
    metric('roas_collected', src.coll ? roas(revA.collected, totalSpend) : null, { denominator: totalSpend, quality: attrQuality }),
    metric('roas_settled', src.settl ? roas(revA.settled, totalSpend) : null, { denominator: totalSpend, quality: attrQuality }),
    metric('contribution_profit', contrib.value, { quality: contrib.warnings, partial: contrib.complete ? null : contrib.partialValue }),
    metric('contribution_margin', contributionMarginPct(contrib.value, contrib.revenue), { denominator: contrib.revenue, quality: contrib.warnings }),
    metric('net_operating_profit', net, { quality: fixed.coverage < 0.999 ? [`Costos fijos cubren ${(fixed.coverage * 100).toFixed(0)}% del periodo: no se calcula utilidad operativa.`] : [] }),
    metric('unallocated_spend', alloc.totals.unallocated, { denominator: totalSpend, quality: recon.ok ? [] : [`Diferencia de conciliación: ${recon.difference}`] }),
    metric('open_orders', c.open), metric('returns', c.returned), metric('redeliveries', c.withReattempt),
    metric('hook_rate', ratioMetric(hookDef, videoData), { denominator: videoData[hookDef.denominator], quality: [hookDef.label] }),
    metric('hold_rate', ratioMetric(holdDef, videoData), { denominator: videoData[holdDef.denominator], quality: [holdDef.label] }),
    metric('hub_rate', ratioMetric(hubDef, videoData), { quality: hubDef ? [hubDef.label] : ['Pendiente de definición del negocio. No se asume que signifique hook rate.'] }),
    metric('conversation_to_order', pct(ca.generated, conv.attributed), { denominator: conv.attributed }),
    metric('order_confirmation_rate', pct(c.confirmed, c.generated), { denominator: c.generated }),
    metric('dispatch_rate', pct(c.dispatched, c.confirmed), { denominator: c.confirmed }),
    metric('conversation_to_delivery', pct(ca.delivered, conv.attributed), { denominator: conv.attributed }),
  ];
  return {
    filter: f, timezone: biz.timezone, currency: biz.currency, metrics,
    counts: c, attributedCounts: ca, revenues: rev, attributedRevenues: revA, attributedRevenueOnBasis: revKey,
    adSpend: { total: totalSpend, allocated: alloc.totals.allocated, unallocated: alloc.totals.unallocated, reconciliation: recon, issues: alloc.issues },
    contribution: contrib, fixedCosts: fixed, freshness: fresh, warnings: spend.warnings,
  };
}

// ---------------------------------------------------------------- Embudo
export async function funnel(db: Db, biz: Biz, f: Filter) {
  const s = await summary(db, biz, f);
  const spend = s.adSpend.total;
  const sp = await loadSpend(db, biz, f);
  const impressions = sp.rows.reduce((a, r) => a + Number(r.impressions), 0);
  const clicks = sp.rows.reduce((a, r) => a + Number(r.inline_link_clicks || r.clicks), 0);
  const conv = s.metrics.find((m) => m.key === 'real_conversations')!.value ?? 0;
  const stages = [
    ['Impresiones', impressions, 'Meta'], ['Clicks', clicks, 'Meta'], ['Conversaciones', conv, 'eFlow'], ['Pedidos generados', s.counts.generated, 'eFlow/Dropi'],
    ['Confirmados', s.counts.confirmed, 'eFlow/Dropi'], ['Despachados', s.counts.dispatched, 'Dropi'], ['Entregados', s.counts.delivered, 'Dropi'], ['Liquidados', s.counts.settled, 'Liquidaciones'],
  ] as const;
  return {
    filter: f, spend,
    stages: stages.map(([label, count, source], i) => ({
      label, count, source,
      stepConversion: i === 0 ? null : pct(count, stages[i - 1][1]),
      cumulativeConversion: i === 0 ? null : pct(count, stages[0][1]),
      costPerUnit: safeDiv(spend, count),
    })),
    note: 'Etapas Meta/eFlow por fecha de evento; etapas de pedido por la cohorte seleccionada.',
  };
}

// ---------------------------------------------------------------- Productos
export async function productsReport(db: Db, biz: Biz, f: Filter) {
  const includeC = f.includeEstimatedAttribution;
  const [sales, spend, mappings] = await Promise.all([loadSales(db, biz, f), loadSpend(db, biz, f), loadMappings(db, biz.id)]);
  const alloc = allocateSpend(spend.rows, mappings, adProductStats(sales, includeC));
  const products = await q<any>(db, 'SELECT id, name, sku FROM product WHERE business_id=$1 ORDER BY name', [biz.id]);
  const convs = await q<any>(db, `SELECT product_id, count(*)::int n FROM conversation WHERE business_id=$1 AND (started_at AT TIME ZONE $2)::date BETWEEN $3::date AND $4::date GROUP BY 1`, [biz.id, biz.timezone, f.from, f.to]);
  const rows = products.map((p) => {
    const ps = sales.filter((s) => s.items.some((i) => i.product_id === p.id));
    const share = (s: SaleFact) => {
      const tot = s.items.reduce((a, i) => a + Number(i.line_total), 0);
      const mine = s.items.filter((i) => i.product_id === p.id).reduce((a, i) => a + Number(i.line_total), 0);
      return tot > 0 ? mine / tot : 1 / s.items.length;
    };
    const ads = round(alloc.allocations.filter((a) => a.productId === p.id).reduce((a, x) => a + x.amount, 0));
    const c = countSales(ps);
    const pa = ps.filter((s) => isAttributed(s, includeC));
    const ca = countSales(pa);
    const contrib = contributionFor(ps, f.basis, ads, 0, biz.settings, share);
    const settledRev = round(ps.reduce((a, s) => a + s.settled * share(s), 0));
    const realizedA = pa.reduce((a, s) => a + (f.basis === 'settled' ? s.settled : f.basis === 'collected' ? s.collected : s.outcome === 'DELIVERED' ? s.cod_amount : 0) * share(s), 0);
    const dr = deliveryRates(c);
    if (ads === 0 && c.generated > 0) contrib.warnings.push('Sin gasto asignado a este producto (p.ej. solo aparece en anuncios multi-producto): CPA N/D y utilidad SIN publicidad.');
    const sumC = (t: string) => round(ps.reduce((a, s) => a + C(s, t) * share(s), 0));
    return {
      product_id: p.id, name: p.name, sku: p.sku, ad_spend: ads, conversations: convs.find((x) => x.product_id === p.id)?.n ?? 0,
      orders: c.generated, confirmed: c.confirmed, dispatched: c.dispatched, delivered: c.delivered,
      delivery_rate_dispatched: dr.deliveryRateDispatched, delivery_rate_closed: dr.deliveryRateClosed,
      revenue_settled: settledRev, cogs: sumC('PRODUCT_COST'), shipping: sumC('OUTBOUND_SHIPPING'), returns_cost: sumC('RETURN_SHIPPING'),
      redelivery_cost: sumC('REDELIVERY_SHIPPING'), fees: round(sumC('COLLECTION_FEE') + sumC('PAYMENT_FEE') + sumC('PLATFORM_FEE')),
      cpa_generated: ads > 0 ? cpa(ads, ca.generated) : null, cpa_delivered: ads > 0 ? cpa(ads, ca.delivered) : null, roas_real: roas(realizedA, ads),
      contribution_profit: contrib.value, contribution_margin: contributionMarginPct(contrib.value, contrib.revenue),
      sample_size: c.dispatched, warnings: contrib.warnings,
    };
  });
  return { filter: f, rows, unallocated_spend: alloc.totals.unallocated, allocated_spend: alloc.totals.allocated, total_spend: alloc.totals.spend, allocation_issues: alloc.issues,
    note: 'CPA y ROAS por producto usan el gasto ASIGNADO al producto. El gasto no asignado se muestra aparte y nunca se oculta.' };
}

// ---------------------------------------------------------------- Campañas
export async function campaignsReport(db: Db, biz: Biz, f: Filter) {
  const includeC = f.includeEstimatedAttribution;
  const [sales, spend] = await Promise.all([loadSales(db, biz, f), loadSpend(db, biz, f)]);
  const ads = await q<any>(db, `SELECT ad.id, ad.name, ad.external_id, ad.ad_set_id, ad.campaign_id, s.name AS adset_name, c.name AS campaign_name, cr.name AS creative_name
    FROM ad JOIN ad_set s ON s.id=ad.ad_set_id JOIN campaign c ON c.id=ad.campaign_id LEFT JOIN creative cr ON cr.id=ad.creative_id WHERE ad.business_id=$1`, [biz.id]);
  type Agg = { spend: number; impressions: number; reach: number; clicks: number; link: number; conv: number; mval: number; v3: number; thru: number; sales: SaleFact[] };
  const empty = (): Agg => ({ spend: 0, impressions: 0, reach: 0, clicks: 0, link: 0, conv: 0, mval: 0, v3: 0, thru: 0, sales: [] });
  const byAd = new Map<string, Agg>();
  for (const r of spend.rows) {
    const a = byAd.get(r.adId) ?? empty();
    a.spend += Number(r.spend); a.impressions += Number(r.impressions); a.reach += Number(r.reach); a.clicks += Number(r.clicks); a.link += Number(r.inline_link_clicks);
    a.conv += Number(r.meta_conversations); a.mval += Number(r.meta_conversion_value); a.v3 += Number(r.video_3s_views); a.thru += Number(r.thruplays);
    byAd.set(r.adId, a);
  }
  for (const s of sales) if (s.chosen_ad_id && isAttributed(s, includeC)) { const a = byAd.get(s.chosen_ad_id) ?? empty(); a.sales.push(s); byAd.set(s.chosen_ad_id, a); }
  const realConv = await q<any>(db, `SELECT entry_ad_id, count(*)::int n FROM conversation WHERE business_id=$1 AND entry_ad_id IS NOT NULL AND (started_at AT TIME ZONE $2)::date BETWEEN $3::date AND $4::date GROUP BY 1`, [biz.id, biz.timezone, f.from, f.to]);
  const realByAd = new Map(realConv.map((r) => [r.entry_ad_id, r.n]));
  const merge = (xs: Agg[]) => xs.reduce((a, b) => ({ spend: a.spend + b.spend, impressions: a.impressions + b.impressions, reach: a.reach + b.reach, clicks: a.clicks + b.clicks, link: a.link + b.link, conv: a.conv + b.conv, mval: a.mval + b.mval, v3: a.v3 + b.v3, thru: a.thru + b.thru, sales: a.sales.concat(b.sales) }), empty());
  const hookDef: RatioDefinition = biz.settings?.hook_rate_definition ?? DEFAULT_HOOK_RATE;
  const row = (a: Agg, realConversations: number) => {
    const c = countSales(a.sales);
    const contrib = contributionFor(a.sales, f.basis, a.spend, 0, biz.settings);
    const realized = f.basis === 'settled' ? revenues(a.sales).settled : f.basis === 'collected' ? revenues(a.sales).collected : revenues(a.sales).delivered;
    return {
      meta_reported: {
        spend: round(a.spend), impressions: a.impressions, reach: a.reach, frequency: safeDiv(a.impressions, a.reach), ctr: pct(a.link || a.clicks, a.impressions),
        cpc: safeDiv(a.spend, a.link || a.clicks), cpm: safeDiv(a.spend * 1000, a.impressions), conversations: a.conv, cost_per_conversation: safeDiv(a.spend, a.conv),
        roas_meta: a.mval > 0 ? roas(a.mval, a.spend) : null, hook_rate: ratioMetric(hookDef, { video_3s_views: a.v3, impressions: a.impressions, thruplays: a.thru }),
      },
      reconciled_actual: {
        real_conversations: realConversations, cost_per_real_conversation: safeDiv(a.spend, realConversations), orders: c.generated, cpa: cpa(a.spend, c.generated),
        deliveries: c.delivered, delivered_cpa: cpa(a.spend, c.delivered), real_roas: roas(realized, a.spend), delivery_rate: deliveryRates(c).deliveryRateDispatched,
        profit: contrib.value, profit_per_ad_dollar: safeDiv(contrib.value, a.spend), warnings: contrib.warnings,
      },
    };
  };
  const campaigns = new Map<string, any>();
  for (const ad of ads) {
    const cmp = campaigns.get(ad.campaign_id) ?? { id: ad.campaign_id, name: ad.campaign_name, adsets: new Map() };
    const as = cmp.adsets.get(ad.ad_set_id) ?? { id: ad.ad_set_id, name: ad.adset_name, ads: [] };
    as.ads.push({ id: ad.id, external_id: ad.external_id, name: ad.name, creative: ad.creative_name, agg: byAd.get(ad.id) ?? empty(), real: realByAd.get(ad.id) ?? 0 });
    cmp.adsets.set(ad.ad_set_id, as); campaigns.set(ad.campaign_id, cmp);
  }
  const out = [...campaigns.values()].map((c) => {
    const adsets = [...c.adsets.values()].map((s: any) => ({ id: s.id, name: s.name, ...row(merge(s.ads.map((a: any) => a.agg)), s.ads.reduce((x: number, a: any) => x + a.real, 0)),
      ads: s.ads.map((a: any) => ({ id: a.id, external_id: a.external_id, name: a.name, creative: a.creative, ...row(a.agg, a.real) })) }));
    const allAds = [...c.adsets.values()].flatMap((s: any) => s.ads);
    return { id: c.id, name: c.name, ...row(merge(allAds.map((a: any) => a.agg)), allAds.reduce((x: number, a: any) => x + a.real, 0)), adsets };
  }).filter((c) => c.meta_reported.spend > 0 || c.reconciled_actual.orders > 0);
  return { filter: f, campaigns: out, warnings: spend.warnings };
}

// ---------------------------------------------------------------- Logística
export async function logisticsReport(db: Db, biz: Biz, f: Filter & { carrier?: string; city?: string; province?: string; status?: string; minAttempts?: number; aging?: string; limit?: number; offset?: number }) {
  const col = COHORT_COL[f.cohort];
  const params: unknown[] = [biz.id, biz.timezone, f.from, f.to];
  const where: string[] = [`o.business_id=$1`, `o.${col === 'created_at' ? 'created_at_source' : col} IS NOT NULL`, `(o.${col === 'created_at' ? 'created_at_source' : col} AT TIME ZONE $2)::date BETWEEN $3::date AND $4::date`];
  const add = (sql: string, v: unknown) => { params.push(v); where.push(sql.replace('?', `$${params.length}`)); };
  if (f.carrier) add('o.carrier = ?', f.carrier);
  if (f.city) add('o.city = ?', f.city);
  if (f.province) add('o.province = ?', f.province);
  if (f.status) add('o.status_normalized = ?', f.status);
  if (f.productId) add('EXISTS (SELECT 1 FROM order_item i WHERE i.order_id=o.id AND i.product_id = ?)', f.productId);
  if (f.minAttempts) add('(SELECT count(*) FROM shipment_attempt a JOIN shipment s ON s.id=a.shipment_id WHERE s.order_id=o.id) >= ?', f.minAttempts);
  const ageExpr = `extract(day FROM now() - COALESCE(o.dispatched_at, o.created_at_source))::int`;
  const rows = await q<any>(db, `
    SELECT o.id, o.economic_sale_id, o.order_kind, o.created_at_source AS created_at, o.carrier, o.city, o.province, o.status_source, o.status_normalized, o.cod_amount,
      (SELECT string_agg(x.source_system||':'||x.external_id, ', ') FROM order_external_reference x WHERE x.order_id=o.id) AS external_refs,
      (SELECT string_agg(COALESCE(p.name, sa.external_name, '¿sin mapear?'), ', ') FROM order_item i LEFT JOIN product p ON p.id=i.product_id LEFT JOIN sku_alias sa ON sa.id=i.sku_alias_id WHERE i.order_id=o.id) AS products,
      cu.phone_masked AS customer,
      (SELECT string_agg(s.tracking_number, ', ' ORDER BY s.shipment_sequence) FROM shipment s WHERE s.order_id=o.id) AS tracking,
      (SELECT count(*) FROM shipment_attempt a JOIN shipment s ON s.id=a.shipment_id WHERE s.order_id=o.id)::int AS attempts,
      (SELECT count(*) > 1 FROM shipment s WHERE s.order_id=o.id) OR o.order_kind='REDELIVERY_SAME_SALE' AS is_redelivery,
      (SELECT e.source_status FROM logistics_event e WHERE e.order_id=o.id AND e.normalized_status IN ('DELIVERY_EXCEPTION','RESCHEDULED') ORDER BY e.event_time DESC LIMIT 1) AS last_exception,
      CASE WHEN o.dispatched_at IS NOT NULL AND o.closed_at IS NULL THEN ${ageExpr} END AS days_in_transit,
      CASE WHEN o.closed_at IS NOT NULL OR o.dispatched_at IS NULL THEN NULL
           WHEN ${ageExpr} <= 2 THEN '0-2' WHEN ${ageExpr} <= 5 THEN '3-5' WHEN ${ageExpr} <= 8 THEN '6-8' WHEN ${ageExpr} <= 14 THEN '9-14' ELSE '15+' END AS aging_bucket,
      (SELECT COALESCE(sum(amount),0) FROM order_cost c WHERE c.order_id=o.id AND c.cost_type='OUTBOUND_SHIPPING' AND c.superseded_by IS NULL) AS cost_outbound,
      (SELECT COALESCE(sum(amount),0) FROM order_cost c WHERE c.order_id=o.id AND c.cost_type='RETURN_SHIPPING' AND c.superseded_by IS NULL) AS cost_return,
      (SELECT COALESCE(sum(amount),0) FROM order_cost c WHERE c.order_id=o.id AND c.cost_type='REDELIVERY_SHIPPING' AND c.superseded_by IS NULL) AS cost_redelivery,
      (SELECT COALESCE(sum(amount_gross),0) FROM cod_settlement st WHERE st.order_id=o.id AND st.movement_type='COD_SETTLEMENT') AS cod_settled,
      (SELECT bool_or(is_estimated) FROM order_cost c WHERE c.order_id=o.id AND c.superseded_by IS NULL) AS has_estimates
    FROM orders o LEFT JOIN customer cu ON cu.id=o.customer_id
    WHERE ${where.join(' AND ')} ${f.aging ? `AND CASE WHEN o.closed_at IS NOT NULL OR o.dispatched_at IS NULL THEN NULL WHEN ${ageExpr} <= 2 THEN '0-2' WHEN ${ageExpr} <= 5 THEN '3-5' WHEN ${ageExpr} <= 8 THEN '6-8' WHEN ${ageExpr} <= 14 THEN '9-14' ELSE '15+' END = '${['0-2', '3-5', '6-8', '9-14', '15+'].includes(f.aging) ? f.aging : 'x'}'` : ''}
    ORDER BY o.created_at_source DESC LIMIT ${Math.min(Number(f.limit ?? 200), 5000)} OFFSET ${Math.max(Number(f.offset ?? 0), 0)}`, params);
  const buckets = await q<any>(db, `SELECT CASE WHEN ${ageExpr} <= 2 THEN '0-2' WHEN ${ageExpr} <= 5 THEN '3-5' WHEN ${ageExpr} <= 8 THEN '6-8' WHEN ${ageExpr} <= 14 THEN '9-14' ELSE '15+' END AS bucket, count(*)::int n
    FROM orders o WHERE o.business_id=$1 AND o.dispatched_at IS NOT NULL AND o.closed_at IS NULL AND o.order_kind <> 'DUPLICATE_ACCIDENTAL' GROUP BY 1`, [biz.id]);
  const carriers = await q<any>(db, `SELECT carrier, count(*) FILTER (WHERE outcome='DELIVERED')::int delivered, count(*) FILTER (WHERE outcome='RETURNED')::int returned,
      count(*) FILTER (WHERE dispatched_at IS NOT NULL)::int dispatched FROM v_sale WHERE business_id=$1 AND (${col} AT TIME ZONE $2)::date BETWEEN $3::date AND $4::date GROUP BY 1 ORDER BY 4 DESC`,
    [biz.id, biz.timezone, f.from, f.to]);
  return { filter: f, rows, aging: buckets, carriers: carriers.map((c) => ({ ...c, delivery_rate: pct(c.delivered, c.dispatched), return_rate: pct(c.returned, c.dispatched) })) };
}

// ---------------------------------------------------------------- Composición ("Ver composición")
export async function composition(db: Db, biz: Biz, f: Filter) {
  const s = await summary(db, biz, f);
  const sales = await loadSales(db, biz, f);
  const lines = s.contribution.lines;
  const sumLines = round(lines.reduce((a, l) => a + (l.amount ?? 0), 0));
  const reported = s.contribution.value ?? s.contribution.partialValue;
  const top = (fn: (x: SaleFact) => number) => sales.map((x) => ({ sale_id: x.sale_id, refs: x.external_refs, amount: round(fn(x)) })).filter((x) => x.amount !== 0)
    .sort((a, b) => Math.abs(b.amount) - Math.abs(a.amount)).slice(0, 50);
  const recordsByLine: Record<string, unknown> = {
    'Ingreso realizado': top((x) => (f.basis === 'settled' ? x.settled : f.basis === 'collected' ? x.collected : x.outcome === 'DELIVERED' ? x.cod_amount : 0)),
    'Costo de producto': top((x) => -C(x, 'PRODUCT_COST')), 'Flete ida': top((x) => -C(x, 'OUTBOUND_SHIPPING')),
    'Flete reentrega': top((x) => -C(x, 'REDELIVERY_SHIPPING')), 'Flete retorno': top((x) => -C(x, 'RETURN_SHIPPING')),
    'Comisiones de recaudo': top((x) => -(C(x, 'COLLECTION_FEE') + C(x, 'PAYMENT_FEE'))), 'Recuperaciones': top((x) => x.recovered), 'Ajustes / reembolsos': top((x) => x.adjustments),
  };
  const unlinked = await one<any>(db, `SELECT count(*)::int n, COALESCE(sum(amount_gross),0)::float8 total FROM cod_settlement WHERE business_id=$1 AND order_id IS NULL
    AND (settled_at AT TIME ZONE $2)::date BETWEEN $3::date AND $4::date`, [biz.id, biz.timezone, f.from, f.to]);
  return {
    metric: 'contribution_profit', value: s.contribution.value, complete: s.contribution.complete, lines: lines.map((l) => ({ ...l, records: recordsByLine[l.label] ?? null })),
    sum_of_lines: sumLines, unreconciled_difference: round(reported - sumLines),
    ad_spend: s.adSpend, unlinked_settlements: unlinked,
    warnings: [...s.contribution.warnings, ...(unlinked.n ? [`${unlinked.n} movimiento(s) de liquidación por ${unlinked.total} sin pedido conciliado: NO incluidos.`] : [])],
  };
}

// ---------------------------------------------------------------- Rentabilidad esperada (cohortes abiertas)
export async function expectedProfit(db: Db, biz: Biz, f: Filter) {
  const minN = Number(biz.settings?.forecast_min_sample ?? 30);
  const manual = biz.settings?.manual_delivery_rate ?? null;
  const hist = await q<any>(db, `SELECT i.product_id, s.carrier, count(*) FILTER (WHERE s.outcome='DELIVERED')::int d, count(*)::int n
    FROM v_sale s JOIN order_item i ON i.order_id=s.root_order_id
    WHERE s.business_id=$1 AND s.outcome IN ('DELIVERED','RETURNED','CLOSED_NOT_DELIVERED') AND s.created_at > now() - interval '180 days' GROUP BY 1,2`, [biz.id]);
  const rate = (productId: string | null, carrier: string | null) => {
    const pc = hist.find((h) => h.product_id === productId && h.carrier === carrier);
    if (pc && pc.n >= minN) return { p: pc.d / pc.n, basis: 'producto+transportadora', n: pc.n };
    const pr = hist.filter((h) => h.product_id === productId);
    const prn = pr.reduce((a, h) => a + h.n, 0);
    if (prn >= minN) return { p: pr.reduce((a, h) => a + h.d, 0) / prn, basis: 'producto', n: prn };
    const gn = hist.reduce((a, h) => a + h.n, 0);
    if (gn >= minN) return { p: hist.reduce((a, h) => a + h.d, 0) / gn, basis: 'global', n: gn };
    if (manual !== null) return { p: Number(manual), basis: 'supuesto manual', n: gn };
    return { p: null as number | null, basis: 'sin datos ni supuesto configurado', n: gn };
  };
  const sales = (await loadSales(db, biz, f)).filter((s) => s.outcome === 'OPEN_DISPATCHED' || s.outcome === 'PRE_DISPATCH');
  const rates = biz.settings?.shipping_estimates ?? {};
  let expRev = 0, incurred = 0, remaining = 0; let unknown = 0;
  const detail = sales.map((s) => {
    const r = rate(s.items[0]?.product_id ?? null, s.carrier);
    const already = Object.values(s.costs).reduce((a, v) => a + Number(v), 0);
    if (r.p === null) { unknown++; return { sale_id: s.sale_id, probability: null, basis: r.basis, sample: r.n }; }
    const er = s.cod_amount * r.p;
    const rem = (1 - r.p) * Number(rates.return ?? 0);
    expRev += er; incurred += already; remaining += rem;
    return { sale_id: s.sale_id, probability: round(r.p, 4), basis: r.basis, sample: r.n, expected_revenue: round(er) };
  });
  return {
    open_sales: sales.length, sales_without_probability: unknown, expected_revenue: round(expRev), actual_costs_incurred: round(incurred),
    expected_remaining_costs: round(remaining), expected_contribution_before_ads: unknown ? null : round(expRev - incurred - remaining),
    note: `Probabilidades por cohortes históricas (mín. ${minN} casos cerrados); si no hay muestra suficiente se usa "supuesto manual" configurado. Publicidad se descuenta en el resumen del periodo.`,
    detail,
  };
}
