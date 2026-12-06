-- Modelo canónico. IDs internos UUID inmutables; los IDs externos nunca son PK.
CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE business (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  country text NOT NULL DEFAULT 'EC',
  currency text NOT NULL DEFAULT 'USD',
  timezone text NOT NULL DEFAULT 'America/Guayaquil',
  locale text NOT NULL DEFAULT 'es-419',
  environment text NOT NULL CHECK (environment IN ('DEMO','STAGING','PRODUCTION')),
  settings jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE store (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES business(id),
  name text NOT NULL,
  country text NOT NULL,
  currency text NOT NULL,
  timezone text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE app_user (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES business(id),
  email text NOT NULL,
  role text NOT NULL CHECK (role IN ('OWNER','ADMIN','ANALYST','LOGISTICS','VIEWER')),
  api_key_hash text NOT NULL UNIQUE,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Integraciones: solo configuración NO secreta. Los secretos viven en variables backend / secret manager (secret_ref = nombre de la variable).
CREATE TABLE integration (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES business(id),
  provider text NOT NULL CHECK (provider IN ('META','DROPI','EFLOW','SETTLEMENTS','MANUAL')),
  adapter_kind text NOT NULL,
  status text NOT NULL DEFAULT 'DISCONNECTED'
    CHECK (status IN ('CONNECTED','DISCONNECTED','PARTIAL','ERROR','PENDING_AUTHORIZATION')),
  config jsonb NOT NULL DEFAULT '{}'::jsonb,
  secret_ref text,
  verification jsonb NOT NULL DEFAULT '{}'::jsonb,
  capabilities jsonb NOT NULL DEFAULT '{}'::jsonb,
  last_success_at timestamptz,
  last_attempt_at timestamptz,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (business_id, provider)
);

CREATE TABLE integration_sync_run (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  integration_id uuid NOT NULL REFERENCES integration(id),
  entity text NOT NULL,
  status text NOT NULL DEFAULT 'RUNNING' CHECK (status IN ('RUNNING','SUCCESS','PARTIAL','FAILED','UNSUPPORTED')),
  sync_cursor text,
  next_cursor text,
  records_received int NOT NULL DEFAULT 0,
  records_created int NOT NULL DEFAULT 0,
  records_updated int NOT NULL DEFAULT 0,
  records_failed int NOT NULL DEFAULT 0,
  error text,
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz
);

-- Raw payload archive + idempotencia de eventos entrantes (webhooks, polling, imports).
CREATE TABLE source_event (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES business(id),
  source_system text NOT NULL,
  event_type text NOT NULL,
  external_id text,
  idempotency_key text NOT NULL,
  event_time timestamptz,
  received_at timestamptz NOT NULL DEFAULT now(),
  payload jsonb NOT NULL,
  payload_hash text NOT NULL,
  process_status text NOT NULL DEFAULT 'PENDING' CHECK (process_status IN ('PENDING','PROCESSED','FAILED','DEAD','IGNORED')),
  process_error text,
  attempts int NOT NULL DEFAULT 0,
  processed_at timestamptz,
  UNIQUE (business_id, source_system, idempotency_key)
);

CREATE TABLE customer (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES business(id),
  phone_hash text,          -- HMAC-SHA256 del teléfono normalizado (matching sin guardar el número)
  phone_masked text,        -- p.ej. +593****1234
  city text,
  province text,
  anonymized_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (business_id, phone_hash)
);

CREATE TABLE customer_identity (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id uuid NOT NULL REFERENCES customer(id),
  source_system text NOT NULL,
  external_id text NOT NULL,
  UNIQUE (source_system, external_id, customer_id)
);

CREATE TABLE product (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES business(id),
  name text NOT NULL,
  sku text NOT NULL,
  default_unit_cost numeric(14,2),     -- NULL = costo desconocido (nunca se asume 0)
  cost_source text,
  product_cost_recoverable_on_return boolean NOT NULL DEFAULT true,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (business_id, sku)
);

CREATE TABLE product_variant (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  product_id uuid NOT NULL REFERENCES product(id),
  sku text NOT NULL,
  name text,
  UNIQUE (product_id, sku)
);

-- Mapeo de identificadores externos de producto -> producto canónico. Nada se contabiliza sin APPROVED.
CREATE TABLE sku_alias (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES business(id),
  source_system text NOT NULL,
  external_id text NOT NULL,
  external_sku text,
  external_name text,
  product_id uuid REFERENCES product(id),
  variant_id uuid REFERENCES product_variant(id),
  status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','APPROVED','REJECTED')),
  match_method text,       -- EXACT_SKU | VARIANT_SKU | EXTERNAL_ID | CATALOG_ID | MANUAL | NAME_SUGGESTION
  confidence numeric(5,4),
  suggested_product_id uuid REFERENCES product(id),
  reviewed_by text,
  reviewed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (business_id, source_system, external_id)
);

CREATE TABLE campaign (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES business(id),
  ad_account_id text NOT NULL,
  external_id text NOT NULL,
  name text,
  objective text,
  UNIQUE (business_id, external_id)
);

CREATE TABLE ad_set (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES business(id),
  campaign_id uuid NOT NULL REFERENCES campaign(id),
  external_id text NOT NULL,
  name text,
  UNIQUE (business_id, external_id)
);

CREATE TABLE creative (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES business(id),
  external_id text NOT NULL,
  name text,
  UNIQUE (business_id, external_id)
);

CREATE TABLE ad (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES business(id),
  campaign_id uuid NOT NULL REFERENCES campaign(id),
  ad_set_id uuid NOT NULL REFERENCES ad_set(id),
  creative_id uuid REFERENCES creative(id),
  external_id text NOT NULL,
  name text,
  UNIQUE (business_id, external_id)
);

-- Insights diarios versionados: una corrección de Meta crea versión nueva; la anterior queda is_current=false.
CREATE TABLE ad_insight_daily (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES business(id),
  ad_account_id text NOT NULL,
  ad_id uuid NOT NULL REFERENCES ad(id),
  ad_external_id text NOT NULL,
  metric_date date NOT NULL,             -- fecha en zona horaria de la cuenta publicitaria
  account_timezone text,
  attribution_config_hash text NOT NULL,
  attribution_config jsonb NOT NULL,
  version int NOT NULL DEFAULT 1,
  is_current boolean NOT NULL DEFAULT true,
  currency text NOT NULL,
  spend numeric(14,2) NOT NULL DEFAULT 0,
  impressions bigint NOT NULL DEFAULT 0,
  reach bigint,
  frequency numeric(10,4),
  clicks bigint,
  inline_link_clicks bigint,
  ctr numeric(10,4),
  cpc numeric(14,4),
  cpm numeric(14,4),
  video_3s_views bigint,                 -- actions:video_view
  video_plays bigint,                    -- video_play_actions
  thruplays bigint,                      -- video_thruplay_watched_actions
  meta_conversations bigint,             -- según action types configurados
  meta_conversion_value numeric(14,2),   -- action_values según action types configurados
  actions jsonb,
  action_values jsonb,
  cost_per_action_type jsonb,
  raw_payload_hash text NOT NULL,
  fetched_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (business_id, ad_account_id, ad_external_id, metric_date, attribution_config_hash, version)
);
CREATE UNIQUE INDEX ad_insight_current_uq ON ad_insight_daily (business_id, ad_account_id, ad_external_id, metric_date, attribution_config_hash) WHERE is_current;

CREATE TABLE ad_product_mapping (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES business(id),
  ad_id uuid REFERENCES ad(id),
  campaign_id uuid REFERENCES campaign(id),
  product_id uuid REFERENCES product(id),
  allocation_method text NOT NULL CHECK (allocation_method IN (
    'deterministic_single_product','eflow_attributed_product','landing_page_sku','utm_or_referral',
    'manual_mapping','proportional_orders','proportional_revenue','unallocated')),
  allocation_weight numeric(7,6),        -- fijo para métodos no proporcionales; NULL para proporcionales
  valid_from date NOT NULL,
  valid_to date,
  confidence numeric(5,4),
  mapping_source text NOT NULL,
  reviewed_by text,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (ad_id IS NOT NULL OR campaign_id IS NOT NULL)
);

CREATE TABLE conversation (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES business(id),
  source_system text NOT NULL,
  external_id text NOT NULL,
  customer_id uuid REFERENCES customer(id),
  product_id uuid REFERENCES product(id),
  entry_ad_id uuid REFERENCES ad(id),
  entry_ad_external_id text,
  started_at timestamptz NOT NULL,
  referral jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (business_id, source_system, external_id)
);

CREATE TABLE conversation_touch (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id uuid NOT NULL REFERENCES conversation(id),
  ad_id uuid REFERENCES ad(id),
  touch_type text NOT NULL,
  touch_time timestamptz NOT NULL,
  evidence jsonb
);

CREATE TABLE orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES business(id),
  store_id uuid REFERENCES store(id),
  economic_sale_id uuid NOT NULL,         -- una venta económica puede tener varios pedidos (reentrega con nuevo ID)
  root_order_id uuid REFERENCES orders(id),
  order_kind text NOT NULL DEFAULT 'ORIGINAL'
    CHECK (order_kind IN ('ORIGINAL','REDELIVERY_SAME_SALE','DUPLICATE_ACCIDENTAL')),
  customer_id uuid REFERENCES customer(id),
  conversation_id uuid REFERENCES conversation(id),
  currency text NOT NULL,
  cod_amount numeric(14,2) NOT NULL,
  created_at_source timestamptz NOT NULL,
  confirmed_at timestamptz,
  rejected_at timestamptz,
  dispatched_at timestamptz,
  delivered_at timestamptz,
  returned_at timestamptz,
  closed_at timestamptz,
  status_normalized text,
  status_source text,
  carrier text,
  city text,
  province text,
  source_timezone text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX orders_sale_idx ON orders (economic_sale_id);
CREATE INDEX orders_created_idx ON orders (business_id, created_at_source);

CREATE TABLE order_item (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES orders(id),
  product_id uuid REFERENCES product(id),     -- NULL hasta que el sku_alias esté APPROVED
  variant_id uuid REFERENCES product_variant(id),
  sku_alias_id uuid REFERENCES sku_alias(id),
  external_line_id text,
  quantity int NOT NULL DEFAULT 1,
  unit_price numeric(14,2) NOT NULL,
  line_total numeric(14,2) NOT NULL,
  unit_cost_actual numeric(14,2),             -- costo reportado por la fuente si existe
  UNIQUE (order_id, external_line_id)
);

CREATE TABLE order_external_reference (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES business(id),
  order_id uuid NOT NULL REFERENCES orders(id),
  source_system text NOT NULL,
  external_id text NOT NULL,
  external_parent_id text,
  external_updated_at timestamptz,
  raw_payload_hash text,
  UNIQUE (business_id, source_system, external_id)
);

CREATE TABLE shipment (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES orders(id),
  shipment_sequence int NOT NULL,
  is_redelivery boolean NOT NULL DEFAULT false,
  carrier text,
  tracking_number text,
  status_source text,
  status_normalized text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (order_id, shipment_sequence)
);
CREATE UNIQUE INDEX shipment_tracking_uq ON shipment (order_id, tracking_number) WHERE tracking_number IS NOT NULL;

CREATE TABLE shipment_attempt (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  shipment_id uuid NOT NULL REFERENCES shipment(id),
  delivery_attempt_number int NOT NULL,
  attempted_at timestamptz NOT NULL,
  outcome text NOT NULL,     -- DELIVERED | FAILED | EXCEPTION
  notes text,
  UNIQUE (shipment_id, delivery_attempt_number)
);

-- Event sourcing logístico: nunca se reconstruye la historia solo desde el estado actual.
CREATE TABLE logistics_event (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES business(id),
  order_id uuid NOT NULL REFERENCES orders(id),
  shipment_id uuid REFERENCES shipment(id),
  source_system text NOT NULL,
  source_status text NOT NULL,
  normalized_status text,                 -- NULL si el estado del proveedor no está mapeado
  event_time timestamptz NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
  source_event_id uuid REFERENCES source_event(id),
  payload_hash text NOT NULL,
  idempotency_key text NOT NULL,
  UNIQUE (business_id, idempotency_key)
);
CREATE INDEX logistics_event_order_idx ON logistics_event (order_id, event_time);

CREATE TABLE status_mapping (
  business_id uuid NOT NULL REFERENCES business(id),
  source_system text NOT NULL,
  source_status text NOT NULL,            -- comparado en mayúsculas y sin espacios extra
  normalized_status text NOT NULL,
  PRIMARY KEY (business_id, source_system, source_status)
);

CREATE TABLE import_batch (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES business(id),
  kind text NOT NULL,
  filename text NOT NULL,
  file_hash text NOT NULL,
  status text NOT NULL DEFAULT 'PREVIEW' CHECK (status IN ('PREVIEW','COMMITTED','FAILED','DISCARDED')),
  column_mapping jsonb,
  rows_total int NOT NULL DEFAULT 0,
  rows_ok int NOT NULL DEFAULT 0,
  rows_duplicate int NOT NULL DEFAULT 0,
  rows_error int NOT NULL DEFAULT 0,
  errors jsonb NOT NULL DEFAULT '[]'::jsonb,
  rows jsonb,                              -- filas parseadas (retención configurable)
  created_by text,
  created_at timestamptz NOT NULL DEFAULT now(),
  committed_at timestamptz
);
CREATE UNIQUE INDEX import_batch_committed_uq ON import_batch (business_id, kind, file_hash) WHERE status = 'COMMITTED';

CREATE TABLE cod_collection (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES business(id),
  order_id uuid NOT NULL REFERENCES orders(id),
  amount numeric(14,2) NOT NULL,
  currency text NOT NULL,
  collected_at timestamptz NOT NULL,
  collector text,
  source text NOT NULL,
  source_reference text,
  idempotency_key text NOT NULL,
  UNIQUE (business_id, idempotency_key)
);

CREATE TABLE cod_settlement (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES business(id),
  order_id uuid REFERENCES orders(id),          -- NULL = movimiento no conciliado con pedido
  external_order_ref text,
  movement_type text NOT NULL DEFAULT 'COD_SETTLEMENT',  -- COD_SETTLEMENT | FEE | ADJUSTMENT | RETURN_CHARGE | OTHER
  settlement_batch text,
  amount_gross numeric(14,2) NOT NULL,
  fees numeric(14,2) NOT NULL DEFAULT 0,
  amount_net numeric(14,2) NOT NULL,
  currency text NOT NULL,
  settled_at timestamptz NOT NULL,
  source text NOT NULL,
  source_reference text,
  import_batch_id uuid REFERENCES import_batch(id),
  idempotency_key text NOT NULL,
  UNIQUE (business_id, idempotency_key)
);

-- Ledger de costos. Las correcciones se hacen con superseded_by, nunca borrando.
CREATE TABLE order_cost (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES business(id),
  order_id uuid NOT NULL REFERENCES orders(id),
  order_item_id uuid REFERENCES order_item(id),
  shipment_id uuid REFERENCES shipment(id),
  cost_type text NOT NULL CHECK (cost_type IN ('PRODUCT_COST','OUTBOUND_SHIPPING','RETURN_SHIPPING','REDELIVERY_SHIPPING',
    'COLLECTION_FEE','PAYMENT_FEE','PLATFORM_FEE','PACKAGING','INSURANCE','TAX','DISCOUNT','REFUND','ADVERTISING_ALLOCATED','OTHER_VARIABLE_COST')),
  amount numeric(14,2) NOT NULL,
  currency text NOT NULL,
  incurred_at timestamptz NOT NULL,
  source text NOT NULL,
  source_reference text,
  is_actual boolean NOT NULL,
  is_estimated boolean NOT NULL,
  recoverable_amount numeric(14,2) NOT NULL DEFAULT 0,
  recovered_amount numeric(14,2) NOT NULL DEFAULT 0,
  superseded_by uuid REFERENCES order_cost(id),
  notes text,
  idempotency_key text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (is_actual <> is_estimated),
  UNIQUE (business_id, idempotency_key)
);
CREATE INDEX order_cost_order_idx ON order_cost (order_id);

CREATE TABLE order_attribution (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES orders(id) UNIQUE,
  attribution_level text NOT NULL CHECK (attribution_level IN ('A','B','C','NONE')),
  attribution_method text NOT NULL,
  attribution_confidence numeric(5,4),
  first_touch_ad_id uuid REFERENCES ad(id),
  last_touch_ad_id uuid REFERENCES ad(id),
  chosen_ad_id uuid REFERENCES ad(id),
  attribution_timestamp timestamptz,
  attribution_window text,
  is_estimated boolean NOT NULL,
  raw_evidence jsonb,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE financial_adjustment (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES business(id),
  order_id uuid REFERENCES orders(id),
  product_id uuid REFERENCES product(id),
  adjustment_type text NOT NULL CHECK (adjustment_type IN ('REFUND','RECOVERY','DISCOUNT','CHARGEBACK','OTHER')),
  amount numeric(14,2) NOT NULL,          -- con signo: negativo reduce utilidad
  currency text NOT NULL,
  effective_at timestamptz NOT NULL,
  source text NOT NULL,
  notes text,
  idempotency_key text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (business_id, idempotency_key)
);

CREATE TABLE fixed_cost (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES business(id),
  category text NOT NULL,
  amount numeric(14,2) NOT NULL,
  currency text NOT NULL,
  period_start date NOT NULL,
  period_end date NOT NULL,
  notes text,
  idempotency_key text NOT NULL,
  UNIQUE (business_id, idempotency_key)
);

CREATE TABLE daily_business_snapshot (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES business(id),
  snapshot_date date NOT NULL,
  captured_at timestamptz NOT NULL DEFAULT now(),
  metrics jsonb NOT NULL,
  UNIQUE (business_id, snapshot_date, captured_at)
);

CREATE TABLE alert_rule (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES business(id),
  rule_type text NOT NULL,
  threshold numeric(14,4) NOT NULL,
  enabled boolean NOT NULL DEFAULT true,
  params jsonb NOT NULL DEFAULT '{}'::jsonb,
  UNIQUE (business_id, rule_type)
);

CREATE TABLE alert (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES business(id),
  rule_type text NOT NULL,
  severity text NOT NULL CHECK (severity IN ('INFO','WARNING','CRITICAL')),
  message text NOT NULL,
  context jsonb,
  dedupe_key text NOT NULL,
  triggered_at timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz
);
CREATE UNIQUE INDEX alert_open_uq ON alert (business_id, dedupe_key) WHERE resolved_at IS NULL;

CREATE TABLE data_quality_issue (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES business(id),
  issue_type text NOT NULL CHECK (issue_type IN ('MISSING_SKU','DUPLICATE_ORDER','MISSING_ATTRIBUTION','UNKNOWN_LOGISTIC_STATUS',
    'MISSING_PRODUCT_COST','MISSING_SHIPPING_COST','MISSING_SETTLEMENT','AD_SPEND_UNALLOCATED','TIMESTAMP_CONFLICT',
    'CURRENCY_MISMATCH','ORPHAN_CONVERSATION','ORPHAN_ORDER','DUPLICATE_SETTLEMENT')),
  entity_type text NOT NULL,
  entity_key text NOT NULL,
  details jsonb,
  detected_at timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz
);
CREATE UNIQUE INDEX dq_open_uq ON data_quality_issue (business_id, issue_type, entity_type, entity_key) WHERE resolved_at IS NULL;

CREATE TABLE audit_log (
  id bigserial PRIMARY KEY,
  business_id uuid,
  actor text NOT NULL,
  action text NOT NULL,
  entity_type text,
  entity_id text,
  before jsonb,
  after jsonb,
  at timestamptz NOT NULL DEFAULT now()
);

-- Cola de trabajos en Postgres (SKIP LOCKED). status DEAD = dead-letter queue.
CREATE TABLE job (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  queue text NOT NULL,
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  dedupe_key text,
  status text NOT NULL DEFAULT 'QUEUED' CHECK (status IN ('QUEUED','RUNNING','DONE','FAILED','DEAD')),
  attempts int NOT NULL DEFAULT 0,
  max_attempts int NOT NULL DEFAULT 6,
  run_at timestamptz NOT NULL DEFAULT now(),
  locked_at timestamptz,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz
);
CREATE INDEX job_ready_idx ON job (status, run_at);
CREATE UNIQUE INDEX job_dedupe_uq ON job (queue, dedupe_key) WHERE status IN ('QUEUED','RUNNING');

CREATE TABLE schema_migrations (version text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now());
