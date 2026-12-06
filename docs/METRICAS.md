# Diccionario de métricas

> Generado automáticamente desde `shared/definitions.ts` (`npm run docs:metrics`). Es la misma definición que muestran los tooltips de la app y la hoja "Definiciones" de las exportaciones.

Reglas generales:
- Un valor **N/D** significa que no hay fuente o falta un dato obligatorio; nunca se reemplaza por 0.
- Un denominador 0 produce N/D, no 0 ni infinito.
- Reentregas y duplicados **no** cuentan como venta nueva (se agrupan por `economic_sale_id`).
- "Utilidad de contribución" no es "utilidad neta": la neta resta además costos fijos y requiere que todos los costos variables estén completos.
- Gasto Meta total = gasto asignado a productos + gasto no asignado (siempre visible).
- "Hub rate" no se asume como "hook rate": su definición se elige en Configuración.

| Clave | Métrica | Fórmula | Fuente | Unidad |
|---|---|---|---|---|
| `spend` | Gasto Ads | Σ spend (Meta Ads Insights, versión vigente, config. de atribución primaria) | Meta Ads | Moneda |
| `meta_conversations` | Conversaciones Meta | Σ acciones de conversación reportadas por Meta (action types configurados) | Meta Ads | Conteo |
| `real_conversations` | Conversaciones reales | Conversaciones únicas observadas en eFlow/WhatsApp (por fecha de inicio) | eFlow | Conteo |
| `cost_per_meta_conversation` | Costo por conversación Meta | Gasto / conversaciones reportadas por Meta | Meta Ads | Moneda |
| `cost_per_real_conversation` | Costo por conversación real | Gasto / conversaciones únicas verificadas en eFlow | Meta Ads + eFlow | Moneda |
| `orders_generated` | Pedidos generados | Ventas económicas únicas creadas (reentregas y duplicados no suman) | eFlow / Dropi | Conteo |
| `orders_confirmed` | Pedidos confirmados | Ventas únicas con evento CONFIRMED o posterior | eFlow / Dropi | Conteo |
| `orders_dispatched` | Pedidos despachados | Ventas únicas con evento DISPATCHED o posterior | Dropi | Conteo |
| `orders_delivered` | Entregados | Ventas únicas con evento DELIVERED | Dropi | Conteo |
| `delivery_rate_dispatched` | Delivery rate s/ despachados | Entregados / despachados × 100 | Dropi | % |
| `delivery_rate_closed` | Delivery rate s/ cerrados | Entregados / (entregados + devueltos + cerrados no entregados) × 100 — abiertos excluidos | Dropi | % |
| `open_rate` | Abiertos | Despachados sin cierre / despachados × 100 | Dropi | % |
| `return_rate` | Devoluciones | Devueltos / despachados × 100 | Dropi | % |
| `reattempt_rate` | Reentregas | Ventas con ≥1 reintento / despachados × 100 | Dropi | % |
| `revenue_projected` | Ingresos proyectados | Σ COD esperado de ventas válidas aún no concluidas | eFlow / Dropi | Moneda |
| `revenue_delivered` | Ingresos entregados | Σ COD contractual de ventas entregadas | Dropi | Moneda |
| `revenue_collected` | Cobrados | Σ recaudo confirmado por transportadora/proveedor | Recaudo COD | Moneda |
| `revenue_settled` | Liquidados | Σ dinero efectivamente liquidado al negocio (bruto de movimientos COD) | Liquidaciones / Wallet | Moneda |
| `cpa_generated` | CPA generado | Gasto / pedidos generados atribuidos | Meta + atribución | Moneda |
| `cpa_confirmed` | CPA confirmado | Gasto / pedidos confirmados atribuidos | Meta + atribución | Moneda |
| `cpa_dispatched` | CPA despachado | Gasto / pedidos despachados atribuidos | Meta + atribución | Moneda |
| `cpa_delivered` | CPA entregado | Gasto / pedidos entregados atribuidos | Meta + atribución | Moneda |
| `roas_meta` | ROAS Meta (reportado) | Valor de conversión atribuido por Meta / gasto | Meta Ads | Ratio (×) |
| `roas_delivered` | ROAS real entregado | Ingreso entregado atribuido / gasto | Reconciliado | Ratio (×) |
| `roas_collected` | ROAS real cobrado | Ingreso cobrado atribuido / gasto | Reconciliado | Ratio (×) |
| `roas_settled` | ROAS real liquidado | Ingreso liquidado atribuido / gasto | Reconciliado | Ratio (×) |
| `contribution_profit` | Utilidad de contribución | Ingreso realizado − COGS − fletes − fees − impuestos variables − otros variables − publicidad + ajustes + recuperaciones (sin costos fijos) | Ledger de costos + liquidaciones | Moneda |
| `contribution_margin` | Margen de contribución | Utilidad de contribución / ingreso realizado × 100 | Derivada | % |
| `net_operating_profit` | Utilidad operativa estimada | Utilidad de contribución − costos fijos prorrateados (solo si los costos fijos cubren el periodo) | Derivada + costos fijos | Moneda |
| `unallocated_spend` | Gasto no asignado | Gasto Meta − gasto asignado a productos (Total = Asignado + No asignado) | Meta + mapeos | Moneda |
| `open_orders` | Pedidos abiertos | Ventas despachadas sin cierre | Dropi | Conteo |
| `returns` | Devoluciones | Ventas cuyo estado final es RETURNED | Dropi | Conteo |
| `redeliveries` | Reentregas | Ventas con ≥1 reintento o nueva guía (no suman pedidos) | Dropi | Conteo |
| `hook_rate` | Hook rate (interno) | Configurable. Por defecto: vistas ≥3 s (actions:video_view) / impresiones × 100. No es métrica oficial de Meta. | Meta Ads | % |
| `hold_rate` | Hold rate (interno) | Configurable. Por defecto: ThruPlays / vistas ≥3 s × 100 | Meta Ads | % |
| `hub_rate` | Hub rate | Métrica pendiente de definición del negocio: no se calcula hasta configurar hub_rate_definition | — | % |
| `conversation_to_order` | Conversación → pedido | Pedidos generados atribuidos / conversaciones únicas atribuidas × 100 | eFlow | % |
| `order_confirmation_rate` | Tasa de confirmación | Confirmados / generados × 100 | eFlow / Dropi | % |
| `dispatch_rate` | Tasa de despacho | Despachados / confirmados × 100 | Dropi | % |
| `conversation_to_delivery` | Conversación → entrega | Entregados atribuidos / conversaciones únicas atribuidas × 100 | eFlow + Dropi | % |
