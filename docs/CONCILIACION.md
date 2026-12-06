# Política de conciliación

## 1. Venta única
- La unidad de análisis es la **venta económica** (`economic_sale_id`), no la fila de pedido.
- `REDELIVERY_SAME_SALE` (reentrega o reenvío con guía nueva) se agrupa con la venta raíz: suma intentos y costos, **no** suma pedido, ingreso ni CPA nuevo.
- `DUPLICATE_ACCIDENTAL` se excluye de todos los conteos y queda trazado.
- El vínculo lo hace la fuente (referencia explícita), una regla configurable o el equipo de logística desde el drawer del pedido. Todo vínculo manual queda en `audit_log`.

## 2. Gasto publicitario
- Fuente única: `ad_insight_daily` vigente (`is_current = true`) para la configuración de atribución primaria del negocio. Cambiar ventanas de atribución crea una versión nueva, nunca suma sobre la anterior.
- Asignación a productos (`ad_product_mapping`): primero métodos fijos (porcentaje/peso), luego proporcionales; exacto al centavo. Lo que no se puede asignar queda como **gasto no asignado**.
- Invariante verificada en cada consulta y por alerta: `gasto Meta total = asignado + no asignado` (tolerancia 0,01).
- El gasto se fecha por el día de la cuenta publicitaria; los pedidos por la cohorte elegida. La pantalla indica siempre ambos criterios.

## 3. Atribución pedido ← anuncio
| Nivel | Evidencia | Uso |
|---|---|---|
| A determinística | ID de anuncio entregado por la fuente o referral del anuncio guardado al iniciar la conversación | Por defecto |
| B fuerte | La conversación que creó el pedido tuvo un toque de anuncio | Por defecto |
| C probabilística | Mismo cliente (hash de teléfono) con conversación desde anuncio dentro de la ventana (72 h por defecto) | **Excluida por defecto**, marcada "estimada" |
| NONE | Sin evidencia | Se reporta como issue `MISSING_ATTRIBUTION` |

Reentregas y duplicados heredan la atribución de la venta raíz.

## 4. Logística
- `logistics_event` es la fuente de verdad; el estado del pedido se recalcula ordenando por fecha del evento, por lo que eventos tardíos o fuera de orden se corrigen solos.
- Cada estado del proveedor pasa por `status_mapping` del negocio. Un estado desconocido se guarda sin normalizar y abre `UNKNOWN_LOGISTIC_STATUS`; al mapearlo se reprocesan los pedidos afectados.

## 5. Dinero
| Etapa | Fuente | Nunca se infiere de |
|---|---|---|
| Proyectado | Valor COD de ventas abiertas | — |
| Entregado | Valor COD de ventas con evento DELIVERED | — |
| Cobrado | Recaudo confirmado (`cod_collection`) | Estado "entregado" |
| Liquidado | Liquidación / Wallet (`cod_settlement`) | Recaudo ni entrega |

- Sin fuente de recaudo o liquidación el valor es **N/D**, no 0.
- Una liquidación que llega antes del evento de entrega se acepta y abre un issue de conflicto de fechas; no se descarta.
- Liquidaciones sin pedido conocido quedan como huérfanas (`ORPHAN_ORDER`) hasta que se vinculen.
- Movimientos de comisión, cargo por devolución y ajuste en la liquidación pasan al libro de costos (`order_cost`) con su tipo.

## 6. Costos
- Libro `order_cost` con banderas `is_actual` / `is_estimated`. Un costo real reemplaza al estimado (`superseded_by`), nunca se suman los dos.
- Momento de incurrir costo configurable: al despacho, a la entrega o al cobro del proveedor.
- Costo de producto faltante: la utilidad de esa venta es **N/D**; se muestra el valor parcial con los costos conocidos y un issue `MISSING_PRODUCT_COST`. Nunca se asume 0.
- Recuperaciones (producto que vuelve a inventario en una devolución) se registran como `recovered_amount`, según la configuración del producto.

## 7. Diferencias
- La composición de utilidad muestra "Suma de líneas", "Utilidad reportada" y "Diferencia no conciliada". Las diferencias **nunca** se reasignan automáticamente a "otros".
- Utilidad de contribución ≠ utilidad neta. La neta resta costos fijos prorrateados y solo se muestra si no hay costos variables faltantes.

## 8. Idempotencia
- Webhooks: `idempotency_key` = proveedor + ID de evento (o hash del payload). Reintentos del proveedor no duplican.
- Importaciones: un archivo con el mismo hash no puede confirmarse dos veces; filas repetidas se cuentan como duplicadas en la vista previa.
- Toda la ingesta canónica es upsert por referencia externa; reprocesar un evento no cambia el resultado.
