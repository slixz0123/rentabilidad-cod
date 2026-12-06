// Pruebas unitarias obligatorias (casos 1-4, 7) + calculadora + asignación.
import { describe, expect, it } from 'vitest';
import { contributionProfit, cpa, deliveryRates, pct, ratioMetric, reconcileAdSpend, DEFAULT_HOOK_RATE } from '../shared/metrics';
import { breakEvenDeliveryRate, DEFAULT_SCENARIO, expectedBeforeAds, redeliveryEV, redeliveryMaxCost, redeliveryMinProbability, runScenario, sensitivityGrid } from '../shared/calculator';
import { allocateSpend } from '../server/src/finance/allocation';

describe('CPA', () => {
  it('Caso 1: spend 100 / 20 pedidos generados = 5', () => expect(cpa(100, 20)).toBe(5));
  it('Caso 2: spend 100 / 10 entregados = 10', () => expect(cpa(100, 10)).toBe(10));
  it('Caso 3: 0 entregados => NULL (no infinito, no cero)', () => { expect(cpa(100, 0)).toBeNull(); expect(pct(5, 0)).toBeNull(); });
});

describe('Delivery rate', () => {
  it('Caso 4: 80 entregados, 10 devueltos, 10 abiertos', () => {
    const r = deliveryRates({ dispatched: 100, delivered: 80, returned: 10, closedNotDelivered: 0, open: 10, withReattempt: 0 });
    expect(r.deliveryRateDispatched).toBe(80);
    expect(r.deliveryRateClosed).toBeCloseTo(88.8889, 4);
    expect(r.openRate).toBe(10);
    expect(r.returnRate).toBe(10);
    expect(r.denominators).toEqual({ dispatched: 100, closed: 90 });
  });
});

describe('Gasto publicitario', () => {
  it('Caso 7: 1000 = 850 asignado + 150 no asignado', () => {
    const rows = [{ adId: 'a1', campaignId: 'c', date: '2026-01-01', spend: 850 }, { adId: 'a2', campaignId: 'c', date: '2026-01-01', spend: 150 }];
    const r = allocateSpend(rows, [{ adId: 'a1', campaignId: null, productId: 'p1', method: 'deterministic_single_product', weight: 1, validFrom: '2025-01-01', validTo: null }]);
    expect(r.totals).toEqual({ spend: 1000, allocated: 850, unallocated: 150 });
    expect(reconcileAdSpend(1000, 850, 150).ok).toBe(true);
    expect(reconcileAdSpend(1000, 850, 149.5).ok).toBe(false);
  });
  it('pesos > 100% => no se asigna nada (no se inventa rentabilidad)', () => {
    const r = allocateSpend([{ adId: 'a', campaignId: 'c', date: '2026-01-01', spend: 10 }], [
      { adId: 'a', campaignId: null, productId: 'p1', method: 'manual_mapping', weight: 0.7, validFrom: '2025-01-01', validTo: null },
      { adId: 'a', campaignId: null, productId: 'p2', method: 'manual_mapping', weight: 0.6, validFrom: '2025-01-01', validTo: null }]);
    expect(r.totals.unallocated).toBe(10);
    expect(r.issues.length).toBe(1);
  });
  it('proporcional por pedidos con redondeo exacto al centavo', () => {
    const stats = new Map([['a', new Map([['p1', { orders: 1, revenue: 10 }], ['p2', { orders: 2, revenue: 10 }]])]]);
    const r = allocateSpend([{ adId: 'a', campaignId: 'c', date: '2026-01-01', spend: 10 }], [{ adId: 'a', campaignId: null, productId: null, method: 'proportional_orders', weight: null, validFrom: '2025-01-01', validTo: null }], stats);
    expect(r.totals.allocated + r.totals.unallocated).toBe(10);
    expect(r.allocations.find((x) => x.productId === 'p1')!.amount).toBe(3.33);
    expect(r.allocations.find((x) => x.productId === 'p2')!.amount).toBe(6.67);
  });
  it('mapeo fuera de vigencia no asigna', () => {
    const r = allocateSpend([{ adId: 'a', campaignId: 'c', date: '2026-02-01', spend: 5 }], [{ adId: 'a', campaignId: null, productId: 'p', method: 'manual_mapping', weight: 1, validFrom: '2026-01-01', validTo: '2026-01-31' }]);
    expect(r.totals.unallocated).toBe(5);
  });
});

describe('Utilidad', () => {
  const base = { revenueRealized: 100, productCost: 30, outboundShipping: 5, redeliveryShipping: 0, returnShipping: 0, collectionFees: 3, platformFees: 0, variableTaxes: 0, otherVariableCosts: 0, advertisingAllocated: 20, adjustments: 0, recoveries: 0 };
  it('contribución = ingreso − costos − ads', () => expect(contributionProfit(base).value).toBe(42));
  it('Caso 10: costo de producto desconocido => NULL + warning (nunca 0)', () => {
    const r = contributionProfit({ ...base, productCost: null });
    expect(r.value).toBeNull();
    expect(r.complete).toBe(false);
    expect(r.warnings.length).toBeGreaterThan(0);
    expect(contributionProfit({ ...base, productCost: null }, 'partial').value).toBe(72); // política "partial": explícita y etiquetada
  });
});

describe('Calculadora', () => {
  it('ejemplo: EV antes de ads 13.50 = CPA máximo break-even', () => {
    expect(expectedBeforeAds(DEFAULT_SCENARIO)).toBeCloseTo(13.5, 6);
    expect(runScenario(DEFAULT_SCENARIO).breakEvenCpa).toBe(13.5);
    expect(runScenario(DEFAULT_SCENARIO).expectedProfitPerOrder).toBe(5.5);
  });
  it('break-even delivery rate = 48%', () => expect(breakEvenDeliveryRate(DEFAULT_SCENARIO)).toBeCloseTo(0.48, 10));
  it('EV reentrega = 3.05; probabilidad mínima y costo máximo', () => {
    expect(redeliveryEV(0.35, 23, 4, 1)).toBeCloseTo(3.05, 10);
    expect(redeliveryMinProbability(23, 4, 1)).toBeCloseTo(5 / 23, 10);
    expect(redeliveryMaxCost(0.35, 23, 1)).toBeCloseTo(7.05, 10);
  });
  it('sensibilidad 2D', () => {
    const g = sensitivityGrid(DEFAULT_SCENARIO, [0.48, 0.7], [8]);
    expect(g[0].values[0]).toBeCloseTo(0, 2);
    expect(g[1].values[0]).toBe(5.5);
  });
});

describe('Métricas de video', () => {
  it('hook rate configurable; hub rate sin definición => NULL', () => {
    expect(ratioMetric(DEFAULT_HOOK_RATE, { video_3s_views: 30, impressions: 100 })).toBe(30);
    expect(ratioMetric(null, { video_3s_views: 30, impressions: 100 })).toBeNull();
  });
});
