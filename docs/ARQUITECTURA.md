# Arquitectura

```mermaid
flowchart LR
  subgraph Fuentes
    META[Meta Marketing API<br/>Ads Insights, solo lectura]
    DROPI[Dropi<br/>API verificada / webhook / CSV]
    EFLOW[eFlow IA<br/>API verificada / webhook / CSV / manual]
    FILES[Importaciones CSV/XLSX<br/>liquidaciones, recaudo, costos fijos]
  end

  subgraph Backend
    WH[POST /webhooks/:provider/:businessId<br/>firma HMAC o token]
    SE[(source_event<br/>payload crudo + idempotency_key)]
    Q[(job<br/>cola Postgres SKIP LOCKED)]
    W[Worker + scheduler<br/>polling de conciliación]
    ING[Ingesta canónica idempotente]
    DB[(Modelo canónico<br/>orders, logistics_event, ad_insight_daily,<br/>order_cost, cod_settlement, ...)]
    FIN[Asignación de gasto<br/>motor de costos<br/>atribución A/B/C]
    DQ[(data_quality_issue)]
    AN[Analítica / alertas / snapshots]
    API[API REST /api/v1<br/>API key + RBAC]
  end

  WEB[Frontend React<br/>sin secretos]

  META -->|polling| W
  DROPI -->|polling| W
  EFLOW -->|polling| W
  DROPI -.webhook.-> WH
  EFLOW -.webhook.-> WH
  WH --> SE --> Q
  W --> Q
  FILES -->|preview + commit| ING
  Q --> W --> ING --> DB
  ING --> DQ
  DB --> FIN --> DB
  DB --> AN --> API --> WEB
  DQ --> API
```

## Principios
1. **Modelo canónico con UUID internos.** Los IDs externos (Dropi, eFlow, Meta) viven en tablas de referencia; un pedido puede tener varias referencias.
2. **Venta económica.** `economic_sale_id` agrupa pedidos de la misma venta: reentregas, reenvíos con guía nueva y duplicados accidentales no cuentan como ventas nuevas.
3. **Event sourcing logístico.** `logistics_event` es la fuente; el estado del pedido es una proyección reconstruible, tolerante a eventos fuera de orden. Estados desconocidos se guardan tal cual, se normalizan a `NULL` y abren un issue de calidad.
4. **Webhooks nunca son la única fuente.** Todo webhook se guarda crudo e idempotente y el worker concilia periódicamente por polling (ventana configurable `reconcile_lookback_days`).
5. **Insights versionados.** `ad_insight_daily` guarda versiones (`is_current`) por configuración de atribución; Meta reescribe días recientes.
6. **Dinero trazable.** Proyectado ≠ entregado ≠ cobrado ≠ liquidado. Cada cifra de la composición de utilidad enlaza a sus registros.
7. **Secretos solo en backend.** Las integraciones guardan `secret_ref` (nombre de variable); el valor se lee del entorno / secret manager en el servidor.
8. **Ambientes aislados.** `APP_ENV` debe coincidir con `business.environment`; la API rechaza mezclar demo y producción.
9. **PII mínima.** Teléfonos: HMAC (`PII_HASH_KEY`) para matching + versión enmascarada para mostrar.

## Roles (RBAC)
| Permiso | OWNER | ADMIN | ANALYST | LOGISTICS | VIEWER |
|---|---|---|---|---|---|
| Leer tableros y exportar | ✓ | ✓ | ✓ | ✓ | ✓ |
| Ver teléfono del cliente (enmascarado) | ✓ | ✓ | – | ✓ | – |
| Logística: vincular reentregas, mapear estados | ✓ | ✓ | – | ✓ | – |
| Aprobar mapeos SKU / anuncio→producto | ✓ | ✓ | ✓ | – | – |
| Importar CSV/XLSX | ✓ | ✓ | ✓ | – | – |
| Integraciones y configuración | ✓ | ✓ | – | – | – |

Los usuarios se crean con `npm run admin -- create-user` (la API key se muestra una sola vez).

## Jobs
| Cola | Frecuencia por defecto | Qué hace |
|---|---|---|
| `meta.sync` | 6 h (`sync_every_hours`) | Insights por anuncio y día; reescribe la ventana reciente |
| `dropi.sync` | 3 h | Pedidos y estados (solo con API verificada) |
| `eflow.sync` | 3 h | Conversaciones y pedidos (solo con API verificada) |
| `source_event.process` | cada minuto | Procesa webhooks pendientes |
| `alerts.evaluate`, `quality.sweep` | cada hora | Alertas y barrido de calidad de datos |
| `attribution.recompute` | cada 6 h | Recalcula atribución A/B/C |
| `snapshot.daily` | diario | Snapshot del día anterior |

Reintentos con backoff exponencial y jitter; los errores de rate limit respetan el tiempo indicado por el proveedor; un token inválido deja el job en `DEAD` y la integración en error (no reintenta en bucle).
