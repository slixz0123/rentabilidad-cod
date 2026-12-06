import type { Db } from '../db/pool';
import { q } from '../db/pool';

export type IssueType = 'MISSING_SKU' | 'DUPLICATE_ORDER' | 'MISSING_ATTRIBUTION' | 'UNKNOWN_LOGISTIC_STATUS' | 'MISSING_PRODUCT_COST'
  | 'MISSING_SHIPPING_COST' | 'MISSING_SETTLEMENT' | 'AD_SPEND_UNALLOCATED' | 'TIMESTAMP_CONFLICT' | 'CURRENCY_MISMATCH'
  | 'ORPHAN_CONVERSATION' | 'ORPHAN_ORDER' | 'DUPLICATE_SETTLEMENT';

export async function raiseIssue(db: Db, bizId: string, type: IssueType, entityType: string, entityKey: string, details: unknown) {
  await q(db, `INSERT INTO data_quality_issue (business_id, issue_type, entity_type, entity_key, details) VALUES ($1,$2,$3,$4,$5)
    ON CONFLICT (business_id, issue_type, entity_type, entity_key) WHERE resolved_at IS NULL DO UPDATE SET details=EXCLUDED.details`,
    [bizId, type, entityType, entityKey, JSON.stringify(details ?? null)]);
}
export async function resolveIssue(db: Db, bizId: string, type: IssueType, entityType: string, entityKey: string) {
  await q(db, `UPDATE data_quality_issue SET resolved_at=now() WHERE business_id=$1 AND issue_type=$2 AND entity_type=$3 AND entity_key=$4 AND resolved_at IS NULL`,
    [bizId, type, entityType, entityKey]);
}

/** Barrido periódico: detecta faltantes que dependen del paso del tiempo (liquidaciones, costos, atribución). */
export async function sweepQuality(db: Db, bizId: string) {
  const days = 10;
  // Entregados sin liquidación después de N días
  const missingSettle = await q<any>(db, `SELECT o.id FROM orders o WHERE o.business_id=$1 AND o.delivered_at < now() - ($2 || ' days')::interval
    AND o.order_kind <> 'DUPLICATE_ACCIDENTAL'
    AND NOT EXISTS (SELECT 1 FROM cod_settlement s JOIN orders o2 ON o2.id=s.order_id WHERE o2.economic_sale_id=o.economic_sale_id AND s.movement_type='COD_SETTLEMENT')`, [bizId, String(days)]);
  for (const r of missingSettle) await raiseIssue(db, bizId, 'MISSING_SETTLEMENT', 'order', r.id, { days_since_delivery_threshold: days });
  // Despachados sin costo de flete (real ni estimado)
  const missingShip = await q<any>(db, `SELECT o.id FROM orders o WHERE o.business_id=$1 AND o.dispatched_at IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM order_cost c WHERE c.order_id=o.id AND c.cost_type='OUTBOUND_SHIPPING' AND c.superseded_by IS NULL)`, [bizId]);
  for (const r of missingShip) await raiseIssue(db, bizId, 'MISSING_SHIPPING_COST', 'order', r.id, {});
  await q(db, `UPDATE data_quality_issue i SET resolved_at=now() WHERE business_id=$1 AND issue_type='MISSING_SHIPPING_COST' AND resolved_at IS NULL
    AND EXISTS (SELECT 1 FROM order_cost c WHERE c.order_id::text=i.entity_key AND c.cost_type='OUTBOUND_SHIPPING' AND c.superseded_by IS NULL)`, [bizId]);
  // Costos de producto que ya existen => resolver
  await q(db, `UPDATE data_quality_issue i SET resolved_at=now() WHERE business_id=$1 AND issue_type='MISSING_PRODUCT_COST' AND resolved_at IS NULL
    AND NOT EXISTS (SELECT 1 FROM order_item it WHERE it.order_id::text=i.entity_key
      AND NOT EXISTS (SELECT 1 FROM order_cost c WHERE c.order_item_id=it.id AND c.cost_type='PRODUCT_COST' AND c.superseded_by IS NULL))`, [bizId]);
}
