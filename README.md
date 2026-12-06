# Rentabilidad COD

Aplicación web para medir la rentabilidad real de un negocio de dropshipping contra entrega (COD):
desde el gasto en Meta Ads hasta el dinero efectivamente liquidado, pasando por conversaciones (eFlow IA),
pedidos y logística (Dropi), recaudo/liquidaciones y costos fijos.

Valores por defecto: Ecuador, USD, `America/Guayaquil`, interfaz en español. Todo es configurable por negocio.

> **Estado honesto de las integraciones**
> - **Meta Ads**: cliente implementado contra la Marketing API (Ads Insights, solo lectura, `ads_read`). Probado con respuestas simuladas en tests; **no** probado aún contra una cuenta publicitaria real.
> - **Dropi** y **eFlow IA**: no hay documentación pública de API que se haya podido verificar. La app **no trae endpoints inventados**: el administrador ingresa rutas, autenticación y mapeo de campos tomados de la documentación oficial de su cuenta, y marca la configuración como verificada. Hasta entonces se usan **importaciones CSV/XLSX** (y webhooks firmados si el proveedor los ofrece).
> - La app **nunca escribe** en Meta, Dropi ni eFlow.

## Requisitos
- Node.js 22+ y PostgreSQL 14+.

## Puesta en marcha (producción / staging)
```bash
npm ci
```
```bash
cp .env.example .env   # complete DATABASE_URL, PII_HASH_KEY, META_GRAPH_VERSION
```
```bash
npm run migrate
```
```bash
npm run admin -- create-business "Mi tienda"
```
```bash
npm run admin -- create-user <business_id> dueno@mi-tienda.com OWNER
```
La API key del usuario se imprime **una sola vez**; se guarda solo su hash.
```bash
npm run web:build && npm start      # API + frontend en PORT
```
```bash
npm run worker                       # cola de jobs + scheduler (proceso aparte)
```

Luego, en la app → **Integraciones**: configure cada proveedor indicando el *nombre* de la variable de entorno
que contiene su secreto (`secret_ref`), nunca el valor.

## Modo demo (datos ficticios)
Usa una base de datos **separada**. La app muestra una franja "DEMO DATA" y se niega a mezclar ambientes.
```bash
createdb cod_demo
```
```bash
DATABASE_URL=postgres://.../cod_demo npm run seed:demo
```
```bash
DATABASE_URL=postgres://.../cod_demo APP_ENV=demo npm start
```
Claves demo: `demo_owner_key`, `demo_logistics_key`, `demo_viewer_key`.

## Tests
```bash
createdb cod_test
```
```bash
npm test
```
36 tests: los 10 casos obligatorios de cálculo, webhooks duplicados, CSV duplicado, eventos fuera de orden,
liquidación antes de entrega, paginación/throttling/token inválido de Meta, estados Dropi desconocidos, eFlow sin API verificada, HMAC, composición de utilidad.

## Estructura
| Ruta | Contenido |
|---|---|
| `server/src/db/migrations` | Migraciones SQL (modelo canónico + vistas) |
| `server/src/domain` | Ingesta canónica idempotente, calidad de datos, PII |
| `server/src/finance` | Asignación de gasto y motor de costos |
| `server/src/reconciliation` | Atribución A/B/C |
| `server/src/analytics` | Métricas, composición, alertas, snapshots, exportación |
| `server/src/integrations` | Meta, adaptadores Dropi/eFlow configurables, importaciones, webhooks |
| `server/src/jobs` | Cola en Postgres + worker + scheduler |
| `server/src/api` | API REST con RBAC |
| `shared/` | Métricas, calculadora y diccionario compartidos con el frontend |
| `web/` | Frontend React (Vite) |
| `docs/` | Diccionario de métricas, arquitectura, conciliación, runbook, checklist |

## Documentación
- [Diccionario de métricas](docs/METRICAS.md)
- [Arquitectura](docs/ARQUITECTURA.md)
- [Política de conciliación](docs/CONCILIACION.md)
- [Runbook de errores](docs/RUNBOOK.md)
- [Checklist de producción](docs/CHECKLIST_PRODUCCION.md)

## Vista previa estática (solo demo)
`npm run web:preview` genera `web/dist-preview/` con el modo `VITE_STATIC_DEMO`: el frontend lee `demo-data.json`
(respuestas capturadas de la API en modo demo) en lugar de la API. Solo lectura: acciones, importaciones y exportaciones deshabilitadas.
Opcional: `VITE_DEMO_TODAY` fija la fecha de referencia de los filtros para que coincida con la captura.
