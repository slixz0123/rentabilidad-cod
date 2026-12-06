-- Índices para las subconsultas por venta de v_sale_money (Liquidaciones tardaba ~20 s sin ellos).
CREATE INDEX IF NOT EXISTS cod_settlement_order_idx ON cod_settlement (order_id, movement_type);
CREATE INDEX IF NOT EXISTS cod_settlement_biz_date_idx ON cod_settlement (business_id, settled_at);
CREATE INDEX IF NOT EXISTS cod_collection_order_idx ON cod_collection (order_id);
CREATE INDEX IF NOT EXISTS financial_adjustment_order_idx ON financial_adjustment (order_id);
