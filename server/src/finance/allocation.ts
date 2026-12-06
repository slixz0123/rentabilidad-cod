// Asignación de gasto publicitario a productos. Regla: Total Meta = Asignado + No asignado, siempre.
// Preferencia: métodos determinísticos antes que proporcionales; sin política => NO se asigna.
import { round } from '../../../shared/metrics';

export const FIXED_METHODS = ['deterministic_single_product', 'eflow_attributed_product', 'landing_page_sku', 'utm_or_referral', 'manual_mapping'] as const;
export const PROPORTIONAL_METHODS = ['proportional_orders', 'proportional_revenue'] as const;

export interface SpendRow { adId: string; campaignId: string; date: string; spend: number }
export interface Mapping {
  id?: string;
  adId: string | null; campaignId: string | null; productId: string | null;
  method: string; weight: number | null; validFrom: string; validTo: string | null;
}
/** Estadísticas de pedidos atribuidos por anuncio y producto (para métodos proporcionales). */
export type AdProductStats = Map<string, Map<string, { orders: number; revenue: number }>>;

export interface Allocation { adId: string; campaignId: string; date: string; productId: string; amount: number; method: string }
export interface AllocationResult {
  allocations: Allocation[];
  unallocated: { adId: string; campaignId: string; date: string; amount: number; reason: string }[];
  totals: { spend: number; allocated: number; unallocated: number };
  issues: string[];
}

const toCents = (v: number) => Math.round(v * 100);

function validOn(m: Mapping, date: string) {
  return m.validFrom <= date && (m.validTo === null || m.validTo >= date);
}

export function allocateSpend(rows: SpendRow[], mappings: Mapping[], stats: AdProductStats = new Map()): AllocationResult {
  const allocations: Allocation[] = [];
  const unallocated: AllocationResult['unallocated'] = [];
  const issues: string[] = [];
  let spendC = 0, allocC = 0, unallocC = 0;

  for (const row of rows) {
    const spendCents = toCents(row.spend);
    spendC += spendCents;
    let ms = mappings.filter((m) => m.adId === row.adId && validOn(m, row.date));
    if (ms.length === 0) ms = mappings.filter((m) => m.adId === null && m.campaignId === row.campaignId && validOn(m, row.date));
    const active = ms.filter((m) => m.method !== 'unallocated');
    if (active.length === 0) {
      unallocated.push({ ...row, amount: row.spend, reason: ms.length ? 'Política explícita: sin asignar' : 'Sin mapeo anuncio→producto' });
      unallocC += spendCents;
      continue;
    }
    const fixed = active.filter((m) => (FIXED_METHODS as readonly string[]).includes(m.method) && m.productId);
    const prop = active.filter((m) => (PROPORTIONAL_METHODS as readonly string[]).includes(m.method));
    const fixedWeights = fixed.map((m) => m.weight ?? (fixed.length === 1 ? 1 : NaN));
    const sumFixed = fixedWeights.reduce((a, b) => a + b, 0);
    if (!Number.isFinite(sumFixed) || sumFixed > 1.000001) {
      issues.push(`Mapeo inválido para anuncio ${row.adId} el ${row.date}: pesos suman ${sumFixed}. Gasto queda sin asignar.`);
      unallocated.push({ ...row, amount: row.spend, reason: 'Pesos de mapeo inválidos' });
      unallocC += spendCents;
      continue;
    }
    const parts: { productId: string; cents: number; method: string }[] = [];
    fixed.forEach((m, idx) => parts.push({ productId: m.productId!, cents: Math.floor(spendCents * fixedWeights[idx]), method: m.method }));
    let remainingShare = 1 - sumFixed;
    if (prop.length > 0 && remainingShare > 0) {
      const m = prop[0];
      const st = stats.get(row.adId);
      const key = m.method === 'proportional_revenue' ? 'revenue' : 'orders';
      const total = st ? [...st.values()].reduce((s, v) => s + v[key], 0) : 0;
      if (st && total > 0) {
        const pool = Math.floor(spendCents * remainingShare);
        let used = 0;
        const entries = [...st.entries()].filter(([, v]) => v[key] > 0);
        entries.forEach(([productId, v], idx) => {
          const c = idx === entries.length - 1 ? pool - used : Math.floor((pool * v[key]) / total);
          used += c;
          parts.push({ productId, cents: c, method: m.method });
        });
        remainingShare = 0;
      } else {
        issues.push(`Anuncio ${row.adId} (${row.date}): política proporcional sin pedidos atribuidos; gasto sin asignar.`);
      }
    }
    // Si la suma de pesos es exactamente 1, el residuo de redondeo va al primer producto: la asignación no se pierde.
    let partSum = parts.reduce((s, p) => s + p.cents, 0);
    if (remainingShare <= 1e-9 && parts.length > 0 && partSum !== spendCents) {
      parts[0].cents += spendCents - partSum;
      partSum = spendCents;
    }
    for (const p of parts) {
      if (p.cents === 0) continue;
      allocations.push({ adId: row.adId, campaignId: row.campaignId, date: row.date, productId: p.productId, amount: p.cents / 100, method: p.method });
    }
    allocC += partSum;
    const rest = spendCents - partSum;
    if (rest > 0) {
      unallocated.push({ ...row, amount: rest / 100, reason: 'Porción no cubierta por la política de asignación' });
      unallocC += rest;
    }
  }
  return {
    allocations, unallocated, issues,
    totals: { spend: round(spendC / 100), allocated: round(allocC / 100), unallocated: round(unallocC / 100) },
  };
}
