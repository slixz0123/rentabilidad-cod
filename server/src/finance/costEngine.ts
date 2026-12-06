// Motor de costos derivados. Genera costos ESTIMADOS solo cuando existe una base explícita (costo del producto / tarifas configuradas)
// y nunca cuando la fuente ya reportó el costo real. Costo desconocido => issue de calidad, nunca 0.
import type { Db } from '../db/pool';
import { one, q } from '../db/pool';
import { raiseIssue } from '../domain/quality';

type Trigger = 'incurred_on_dispatch' | 'incurred_on_delivery' | 'incurred_on_supplier_charge';

export async function applyDerivedCosts(db: Db, orderId: string) {
  const o = await one<any>(db, `SELECT o.*, b.settings, b.currency AS bcur FROM orders o JOIN business b ON b.id=o.business_id WHERE o.id=$1`, [orderId]);
  if (!o) return;
  const settings = o.settings ?? {};
  const trigger: Trigger = settings.product_cost_incurred_on ?? 'incurred_on_dispatch';
  const triggerAt = trigger === 'incurred_on_dispatch' ? o.dispatched_at : trigger === 'incurred_on_delivery' ? o.delivered_at : null;

  // ---- Costo de producto
  if (trigger !== 'incurred_on_supplier_charge' && triggerAt) {
    const items = await q<any>(db, `SELECT it.*, p.default_unit_cost, p.product_cost_recoverable_on_return AS recov FROM order_item it LEFT JOIN product p ON p.id=it.product_id WHERE it.order_id=$1`, [orderId]);
    for (const it of items) {
      // Un costo real cargado por OTRA vía (factura proveedor, import) manda; el derivado se mantiene actualizado (incl. recuperación por devolución).
      const hasActual = await one<any>(db, `SELECT 1 FROM order_cost WHERE order_item_id=$1 AND cost_type='PRODUCT_COST' AND is_actual AND superseded_by IS NULL AND source <> 'derived'`, [it.id]);
      if (hasActual) continue;
      const unit = it.unit_cost_actual ?? it.default_unit_cost;
      if (unit === null || unit === undefined) {
        await raiseIssue(db, o.business_id, 'MISSING_PRODUCT_COST', 'order', orderId, { order_item_id: it.id, product_id: it.product_id });
        continue;
      }
      const isActual = it.unit_cost_actual !== null && it.unit_cost_actual !== undefined;
      const amount = Number(unit) * it.quantity;
      const recoverable = it.recov === false ? 0 : amount;
      const recovered = o.status_normalized === 'RETURNED' ? recoverable : 0;
      await q(db, `INSERT INTO order_cost (business_id, order_id, order_item_id, cost_type, amount, currency, incurred_at, source, is_actual, is_estimated, recoverable_amount, recovered_amount, idempotency_key, notes)
        VALUES ($1,$2,$3,'PRODUCT_COST',$4,$5,$6,'derived',$7,$8,$9,$10,$11,$12)
        ON CONFLICT (business_id, idempotency_key) DO UPDATE SET amount=EXCLUDED.amount, recoverable_amount=EXCLUDED.recoverable_amount, recovered_amount=EXCLUDED.recovered_amount,
          incurred_at=EXCLUDED.incurred_at, is_actual=EXCLUDED.is_actual, is_estimated=EXCLUDED.is_estimated, notes=EXCLUDED.notes`,
        [o.business_id, orderId, it.id, amount, o.bcur, triggerAt, isActual, !isActual, recoverable, recovered, `derived:PRODUCT_COST:${it.id}`,
          isActual ? 'Costo unitario reportado por la fuente' : 'Estimado con costo unitario del catálogo']);
    }
  }
  // Si el pedido regresa ANTES del trigger (p.ej. trigger=entrega), no hay costo de producto incurrido: correcto por construcción.

  // ---- Fletes estimados según tarifas configuradas (solo si no hay costo real reportado)
  const rates = settings.shipping_estimates as { outbound?: number; return?: number; redelivery?: number } | undefined;
  if (!rates) return;
  const shipments = await q<any>(db, 'SELECT * FROM shipment WHERE order_id=$1 ORDER BY shipment_sequence', [orderId]);
  const est = async (type: string, amount: number | undefined, shipmentId: string | null, at: string | null, keySuffix: string) => {
    if (amount === undefined || amount === null || !at) return;
    const actual = await one<any>(db, `SELECT 1 FROM order_cost WHERE order_id=$1 AND cost_type=$2 AND is_actual AND superseded_by IS NULL AND ($3::uuid IS NULL OR shipment_id IS NULL OR shipment_id=$3)`, [orderId, type, shipmentId]);
    if (actual) return;
    await q(db, `INSERT INTO order_cost (business_id, order_id, shipment_id, cost_type, amount, currency, incurred_at, source, is_actual, is_estimated, idempotency_key, notes)
      VALUES ($1,$2,$3,$4,$5,$6,$7,'derived',false,true,$8,'Estimado con tarifa configurada') ON CONFLICT (business_id, idempotency_key) DO NOTHING`,
      [o.business_id, orderId, shipmentId, type, amount, o.bcur, at, `derived:${type}:${orderId}:${keySuffix}`]);
  };
  if (o.dispatched_at) {
    const first = shipments[0] ?? null;
    await est('OUTBOUND_SHIPPING', rates.outbound, first?.id ?? null, o.dispatched_at, first?.id ?? 'noship');
    for (const s of shipments.slice(1)) await est('REDELIVERY_SHIPPING', rates.redelivery, s.id, s.created_at.toISOString?.() ?? s.created_at, s.id);
    const extraAttempts = await one<any>(db, `SELECT count(*)::int AS n FROM shipment_attempt a JOIN shipment s ON s.id=a.shipment_id WHERE s.order_id=$1 AND a.delivery_attempt_number > 1`, [orderId]);
    for (let i = 0; i < (extraAttempts?.n ?? 0); i++) await est('REDELIVERY_SHIPPING', rates.redelivery, null, o.dispatched_at, `attempt-${i + 2}`);
  }
  if (o.status_normalized === 'RETURNED' || o.status_normalized === 'RETURN_IN_TRANSIT') await est('RETURN_SHIPPING', rates.return, null, o.returned_at ?? o.updated_at, 'return');
}
