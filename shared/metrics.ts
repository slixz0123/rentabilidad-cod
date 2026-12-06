// Fórmulas canónicas. Módulo puro: lo usan backend, frontend y tests.
// Regla: denominador 0 o desconocido => null ("N/D — sin eventos en el denominador"). Nunca 0 ni Infinity.

export type Nullable<T> = T | null;

export const round = (v: number, d = 2): number => {
  const f = 10 ** d;
  return Math.round((v + Number.EPSILON) * f) / f;
};

export function safeDiv(num: Nullable<number>, den: Nullable<number>): Nullable<number> {
  if (num === null || den === null || den === undefined || num === undefined) return null;
  if (den === 0 || !Number.isFinite(den) || !Number.isFinite(num)) return null;
  return num / den;
}

export const pct = (num: Nullable<number>, den: Nullable<number>): Nullable<number> => {
  const r = safeDiv(num, den);
  return r === null ? null : r * 100;
};

// ---------- CPA ----------
export const cpa = (adSpend: Nullable<number>, uniqueOrders: Nullable<number>) => safeDiv(adSpend, uniqueOrders);

// ---------- ROAS ----------
export const roas = (revenue: Nullable<number>, adSpend: Nullable<number>) => safeDiv(revenue, adSpend);

// ---------- Tasas logísticas (sobre pedidos ÚNICOS / ventas económicas) ----------
export interface DeliveryCounts {
  dispatched: number;     // ventas únicas despachadas
  delivered: number;
  returned: number;
  closedNotDelivered: number; // perdidos, dañados, cerrados otros (excluye devueltos)
  open: number;           // despachados aún sin cierre
  withReattempt: number;  // ventas con >= 1 reintento
}

export interface DeliveryRates {
  deliveryRateDispatched: Nullable<number>;
  deliveryRateClosed: Nullable<number>;
  openRate: Nullable<number>;
  returnRate: Nullable<number>;
  reattemptRate: Nullable<number>;
  denominators: { dispatched: number; closed: number };
}

export function deliveryRates(c: DeliveryCounts): DeliveryRates {
  const closed = c.delivered + c.returned + c.closedNotDelivered; // abiertos NUNCA entran aquí
  return {
    deliveryRateDispatched: pct(c.delivered, c.dispatched),
    deliveryRateClosed: pct(c.delivered, closed),
    openRate: pct(c.open, c.dispatched),
    returnRate: pct(c.returned, c.dispatched),
    reattemptRate: pct(c.withReattempt, c.dispatched),
    denominators: { dispatched: c.dispatched, closed },
  };
}

// ---------- Video / atención (fórmulas INTERNAS configurables, no métricas oficiales de Meta) ----------
export type VideoField = 'video_3s_views' | 'impressions' | 'thruplays' | 'video_plays' | 'reach' | 'clicks' | 'inline_link_clicks';
export interface RatioDefinition { numerator: VideoField; denominator: VideoField; label: string }

export const DEFAULT_HOOK_RATE: RatioDefinition = {
  numerator: 'video_3s_views', denominator: 'impressions',
  label: 'Hook Rate = vistas de video ≥3 s / impresiones × 100 (fórmula interna configurable; no confundir con métrica oficial denominada Hub Rate)',
};
export const DEFAULT_HOLD_RATE: RatioDefinition = {
  numerator: 'thruplays', denominator: 'video_3s_views',
  label: 'Hold Rate = ThruPlays / vistas ≥3 s × 100 (fórmula interna configurable)',
};

export function ratioMetric(def: RatioDefinition | null | undefined, data: Partial<Record<VideoField, number | null>>): Nullable<number> {
  if (!def) return null; // p.ej. Hub Rate sin definición del negocio => no se calcula
  const n = data[def.numerator];
  const d = data[def.denominator];
  return pct(n ?? null, d ?? null);
}

// ---------- Rentabilidad de contribución ----------
export interface ContributionInput {
  revenueRealized: number;
  productCost: Nullable<number>;     // null = costo desconocido => la utilidad NO se calcula como si fuera 0
  outboundShipping: number;
  redeliveryShipping: number;
  returnShipping: number;
  collectionFees: number;
  platformFees: number;
  variableTaxes: number;
  otherVariableCosts: number;
  advertisingAllocated: number;
  adjustments: number;               // con signo (reembolsos negativos)
  recoveries: number;
}

export interface ContributionResult {
  value: Nullable<number>;
  partialValue: number;              // cálculo excluyendo costos desconocidos (solo informativo)
  complete: boolean;
  warnings: string[];
  lines: { label: string; amount: number | null }[];
}

export function contributionProfit(i: ContributionInput, missingCostPolicy: 'null' | 'partial' = 'null'): ContributionResult {
  const lines = [
    { label: 'Ingreso realizado', amount: i.revenueRealized },
    { label: 'Costo de producto', amount: i.productCost === null ? null : -i.productCost },
    { label: 'Flete ida', amount: -i.outboundShipping },
    { label: 'Flete reentrega', amount: -i.redeliveryShipping },
    { label: 'Flete retorno', amount: -i.returnShipping },
    { label: 'Comisiones de recaudo', amount: -i.collectionFees },
    { label: 'Comisiones de plataforma', amount: -i.platformFees },
    { label: 'Impuestos variables', amount: -i.variableTaxes },
    { label: 'Otros costos variables', amount: -i.otherVariableCosts },
    { label: 'Publicidad asignada', amount: -i.advertisingAllocated },
    { label: 'Ajustes / reembolsos', amount: i.adjustments },
    { label: 'Recuperaciones', amount: i.recoveries },
  ];
  const partial = round(lines.reduce((s, l) => s + (l.amount ?? 0), 0));
  const warnings: string[] = [];
  const complete = i.productCost !== null;
  if (!complete) warnings.push('Falta costo de producto en al menos un pedido: no se asume costo 0.');
  const value = complete ? partial : missingCostPolicy === 'partial' ? partial : null;
  return { value, partialValue: partial, complete, warnings, lines };
}

export const contributionMarginPct = (profit: Nullable<number>, revenue: Nullable<number>) => pct(profit, revenue);

// ---------- Conciliación de gasto publicitario ----------
export function reconcileAdSpend(total: number, allocated: number, unallocated: number, tolerance = 0.01) {
  const diff = round(total - (allocated + unallocated), 4);
  return { ok: Math.abs(diff) <= tolerance, difference: diff };
}
