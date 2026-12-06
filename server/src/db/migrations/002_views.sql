-- Una fila por VENTA ECONÓMICA (economic_sale_id). Reentregas con nuevo pedido se agrupan; duplicados accidentales se excluyen.
CREATE VIEW v_sale AS
WITH chain AS (
  SELECT * FROM orders WHERE order_kind <> 'DUPLICATE_ACCIDENTAL'
), root AS (
  SELECT DISTINCT ON (economic_sale_id) * FROM chain ORDER BY economic_sale_id, (order_kind = 'ORIGINAL') DESC, created_at_source
), latest AS (
  SELECT DISTINCT ON (economic_sale_id) economic_sale_id, status_normalized AS l_status, status_source AS l_status_source,
         carrier AS l_carrier, closed_at AS l_closed_at, returned_at AS l_returned_at
  FROM chain ORDER BY economic_sale_id, created_at_source DESC
), agg AS (
  SELECT economic_sale_id, count(*)::int AS order_count, min(confirmed_at) AS confirmed_at, min(dispatched_at) AS dispatched_at,
         max(delivered_at) AS delivered_at, min(rejected_at) AS rejected_at
  FROM chain GROUP BY economic_sale_id
), ship AS (
  SELECT o.economic_sale_id, count(DISTINCT s.id)::int AS shipments, count(a.id)::int AS attempts
  FROM chain o LEFT JOIN shipment s ON s.order_id = o.id LEFT JOIN shipment_attempt a ON a.shipment_id = s.id
  GROUP BY o.economic_sale_id
), redeliv AS (
  SELECT DISTINCT o.economic_sale_id FROM chain o JOIN logistics_event e ON e.order_id = o.id
  WHERE e.normalized_status IN ('REDELIVERY_PENDING','REDELIVERY_IN_TRANSIT','RESCHEDULED')
)
SELECT r.economic_sale_id AS sale_id, r.business_id, r.id AS root_order_id, r.customer_id, r.conversation_id,
       r.cod_amount, r.currency, r.created_at_source AS created_at,
       agg.confirmed_at, agg.dispatched_at, agg.delivered_at, agg.rejected_at,
       CASE WHEN l.l_status = 'RETURNED' AND agg.delivered_at IS NULL THEN l.l_returned_at END AS returned_at,
       COALESCE(agg.delivered_at, l.l_closed_at) AS closed_at,
       l.l_status AS status_normalized, l.l_status_source AS status_source,
       COALESCE(l.l_carrier, r.carrier) AS carrier, r.city, r.province,
       CASE WHEN agg.delivered_at IS NOT NULL THEN 'DELIVERED'
            WHEN l.l_status = 'RETURNED' THEN 'RETURNED'
            WHEN l.l_status IN ('LOST','DAMAGED','CLOSED_OTHER') THEN 'CLOSED_NOT_DELIVERED'
            WHEN l.l_status IN ('REJECTED','CANCELLED_PRE_DISPATCH') THEN 'NOT_SOLD'
            WHEN agg.dispatched_at IS NOT NULL THEN 'OPEN_DISPATCHED'
            ELSE 'PRE_DISPATCH' END AS outcome,
       agg.order_count, ship.shipments, ship.attempts,
       (ship.attempts > 1 OR ship.shipments > 1 OR agg.order_count > 1 OR rd.economic_sale_id IS NOT NULL) AS has_reattempt
FROM root r
JOIN agg ON agg.economic_sale_id = r.economic_sale_id
JOIN latest l ON l.economic_sale_id = r.economic_sale_id
JOIN ship ON ship.economic_sale_id = r.economic_sale_id
LEFT JOIN redeliv rd ON rd.economic_sale_id = r.economic_sale_id;

-- Dinero y costos por venta (incluye pedidos duplicados: sus costos reales existen aunque no sean venta).
CREATE VIEW v_sale_money AS
SELECT o.economic_sale_id AS sale_id,
  COALESCE((SELECT sum(c.amount) FROM cod_collection c JOIN orders x ON x.id=c.order_id WHERE x.economic_sale_id=o.economic_sale_id),0) AS collected,
  COALESCE((SELECT sum(s.amount_gross) FROM cod_settlement s JOIN orders x ON x.id=s.order_id WHERE x.economic_sale_id=o.economic_sale_id AND s.movement_type='COD_SETTLEMENT'),0) AS settled,
  (SELECT count(*) FROM cod_settlement s JOIN orders x ON x.id=s.order_id WHERE x.economic_sale_id=o.economic_sale_id AND s.movement_type='COD_SETTLEMENT')::int AS settlement_count,
  COALESCE((SELECT sum(a.amount) FROM financial_adjustment a JOIN orders x ON x.id=a.order_id WHERE x.economic_sale_id=o.economic_sale_id),0) AS adjustments,
  COALESCE((SELECT jsonb_object_agg(t.cost_type, t.amount) FROM (
      SELECT c.cost_type, sum(c.amount) AS amount FROM order_cost c JOIN orders x ON x.id=c.order_id
      WHERE x.economic_sale_id=o.economic_sale_id AND c.superseded_by IS NULL GROUP BY c.cost_type) t), '{}'::jsonb) AS costs,
  COALESCE((SELECT sum(c.amount) FROM order_cost c JOIN orders x ON x.id=c.order_id WHERE x.economic_sale_id=o.economic_sale_id AND c.superseded_by IS NULL AND c.is_estimated),0) AS estimated_cost_total,
  COALESCE((SELECT sum(c.recovered_amount) FROM order_cost c JOIN orders x ON x.id=c.order_id WHERE x.economic_sale_id=o.economic_sale_id AND c.superseded_by IS NULL),0) AS recovered
FROM (SELECT DISTINCT economic_sale_id FROM orders) o;
