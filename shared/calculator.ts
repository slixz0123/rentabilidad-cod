// Calculadora de escenarios COD. Módulo puro (compartido backend/frontend).
import { round, safeDiv } from './metrics';

export interface ScenarioInput {
  price: number;                 // P: precio cobrado si entrega
  productCostSuccess: number;    // C_success
  productCostFailNet: number;    // C_fail: costo de producto NO recuperado si falla (0 si vuelve a inventario)
  shippingSuccess: number;       // S_success
  failureLogisticsCost: number;  // S_fail: flete ida + retorno incurrido al fallar
  recoveriesOnFail: number;      // recuperaciones al fallar
  codFee: number;                // F: comisión COD si entrega
  taxesOnDelivery: number;       // impuestos variables si entrega
  otherCostsSuccess: number;     // otros costos variables si entrega
  deliveryRate: number;          // r en [0,1]
  cpa: number;                   // A: CPA por pedido generado
  // Reentrega (opcional)
  redeliveryShareOfFailures: number; // q: fracción de fallidos que se reintentan
  redeliverySuccess: number;         // p: probabilidad de rescate
  redeliveryCost: number;            // costo de reentrega
  redeliveryExtraFailCost: number;   // costo adicional esperado si vuelve a fallar
}

export function successProfitBeforeAds(i: ScenarioInput) {
  return i.price - i.productCostSuccess - i.shippingSuccess - i.codFee - i.taxesOnDelivery - i.otherCostsSuccess;
}
export function failureResultBeforeAds(i: ScenarioInput) {
  return -i.productCostFailNet - i.failureLogisticsCost + i.recoveriesOnFail;
}

/** Valor esperado antes de publicidad por pedido generado = CPA máximo break-even. */
export function expectedBeforeAds(i: ScenarioInput) {
  const r = i.deliveryRate;
  return r * successProfitBeforeAds(i) + (1 - r) * failureResultBeforeAds(i);
}

export const breakEvenCpa = (i: ScenarioInput) => round(expectedBeforeAds(i), 4);

/** Resuelve r·S + (1−r)·F − A = 0  =>  r = (A − F)/(S − F). null si no tiene solución en [0,1]. */
export function breakEvenDeliveryRate(i: ScenarioInput): number | null {
  const s = successProfitBeforeAds(i);
  const f = failureResultBeforeAds(i);
  const r = safeDiv(i.cpa - f, s - f);
  if (r === null || r < 0 || r > 1) return null;
  return r;
}

/** EV incremental de reentrega = p·margen_incremental − costo_reentrega − costo_esperado_si_vuelve_a_fallar. */
export function redeliveryEV(p: number, incrementalMargin: number, redeliveryCost: number, extraFailCost: number) {
  return p * incrementalMargin - redeliveryCost - extraFailCost;
}
export const redeliveryMinProbability = (incrementalMargin: number, redeliveryCost: number, extraFailCost: number) => {
  const r = safeDiv(redeliveryCost + extraFailCost, incrementalMargin);
  return r !== null && r >= 0 && r <= 1 ? r : null; // null: ni con 100% de rescate compensa
};
export const redeliveryMaxCost = (p: number, incrementalMargin: number, extraFailCost: number) =>
  p * incrementalMargin - extraFailCost;

export interface ScenarioOutput {
  successProfitBeforeAds: number;
  failureResultBeforeAds: number;
  expectedProfitPerOrder: number;     // incluye CPA y reentrega opcional
  expectedProfitPer100: number;
  breakEvenCpa: number;
  breakEvenDeliveryRate: number | null;
  expectedRoas: number | null;
  expectedMarginPct: number | null;
  redelivery: { incrementalMargin: number; ev: number; minProbability: number | null; maxCost: number };
}

export function runScenario(i: ScenarioInput): ScenarioOutput {
  const s = successProfitBeforeAds(i);
  const f = failureResultBeforeAds(i);
  // Margen incremental si un fallido se rescata: pasa de resultado fallido a éxito (sin volver a pagar flete ida ni CPA).
  const incrementalMargin = i.price - i.codFee - i.taxesOnDelivery - i.otherCostsSuccess
    - (i.productCostSuccess - i.productCostFailNet);
  const ev = redeliveryEV(i.redeliverySuccess, incrementalMargin, i.redeliveryCost, i.redeliveryExtraFailCost);
  const redeliveryContribution = (1 - i.deliveryRate) * i.redeliveryShareOfFailures * ev;
  const expected = expectedBeforeAds(i) - i.cpa + redeliveryContribution;
  const effectiveDelivery = i.deliveryRate + (1 - i.deliveryRate) * i.redeliveryShareOfFailures * i.redeliverySuccess;
  const expRevenue = effectiveDelivery * i.price;
  return {
    successProfitBeforeAds: round(s),
    failureResultBeforeAds: round(f),
    expectedProfitPerOrder: round(expected),
    expectedProfitPer100: round(expected * 100),
    breakEvenCpa: round(expectedBeforeAds(i)),
    breakEvenDeliveryRate: breakEvenDeliveryRate(i),
    expectedRoas: safeDiv(expRevenue, i.cpa),
    expectedMarginPct: (() => { const m = safeDiv(expected, expRevenue); return m === null ? null : m * 100; })(),
    redelivery: {
      incrementalMargin: round(incrementalMargin),
      ev: round(ev),
      minProbability: redeliveryMinProbability(incrementalMargin, i.redeliveryCost, i.redeliveryExtraFailCost),
      maxCost: round(redeliveryMaxCost(i.redeliverySuccess, incrementalMargin, i.redeliveryExtraFailCost)),
    },
  };
}

/** Tabla de sensibilidad 2D: filas = tasa de entrega, columnas = CPA. Valor = utilidad esperada por pedido generado. */
export function sensitivityGrid(i: ScenarioInput, rates: number[], cpas: number[]) {
  return rates.map((r) => ({
    deliveryRate: r,
    values: cpas.map((a) => runScenario({ ...i, deliveryRate: r, cpa: a }).expectedProfitPerOrder),
  }));
}

export const DEFAULT_SCENARIO: ScenarioInput = {
  price: 40, productCostSuccess: 12, productCostFailNet: 0, shippingSuccess: 5, failureLogisticsCost: 4,
  recoveriesOnFail: 0, codFee: 2, taxesOnDelivery: 0, otherCostsSuccess: 0, deliveryRate: 0.7, cpa: 8,
  redeliveryShareOfFailures: 0, redeliverySuccess: 0.35, redeliveryCost: 4, redeliveryExtraFailCost: 1,
};
