# Checklist de producción

## Infraestructura
- [ ] Base PostgreSQL dedicada a producción (distinta de demo y staging), con backups automáticos y prueba de restauración.
- [ ] `APP_ENV=production`, `DATABASE_URL` con usuario de mínimos privilegios.
- [ ] `PII_HASH_KEY` generada (`openssl rand -hex 32`) y guardada en el secret manager. No cambiarla después: invalida el matching por teléfono.
- [ ] `META_GRAPH_VERSION` con la versión vigente de Graph API.
- [ ] HTTPS terminado en el balanceador/proxy; la app escucha solo en red interna.
- [ ] API (`npm start`) y worker (`npm run worker`) como procesos separados y supervisados (reinicio automático).
- [ ] Si hay más de una réplica de API: mover el rate limit a un almacén compartido (hoy es en memoria).
- [ ] Logs centralizados; el logger ya oculta `Authorization` y `token`.
- [ ] Purga de payloads crudos según `RAW_PAYLOAD_RETENTION_DAYS`.

## Seguridad
- [ ] `npm run migrate` ejecutado; `npm test` en verde en el pipeline.
- [ ] Usuarios creados con el rol mínimo necesario; API keys entregadas por canal seguro.
- [ ] Ningún secreto en el repositorio ni en el frontend (`.env` ignorado por git).
- [ ] Secretos de integraciones cargados en el secret manager y referenciados por nombre (`secret_ref`).
- [ ] Webhooks solo habilitados con firma HMAC o token documentados por el proveedor.

## Integraciones
- [ ] Meta: usuario de sistema con `ads_read` sobre las cuentas publicitarias; **Probar** OK; primera sincronización revisada contra el Administrador de anuncios (mismo rango, zona y atribución).
- [ ] Dropi: método confirmado con documentación oficial de la cuenta (API, webhook o exportación). Si es API, rutas y mapeo cargados y marcados como verificados por un responsable.
- [ ] eFlow: cuestionario de verificación completado; si no hay API oficial, flujo de importación acordado con el equipo.
- [ ] Mapeo de estados logísticos completo (sin `UNKNOWN_LOGISTIC_STATUS` abiertos).
- [ ] Productos con costo unitario; mapeos anuncio→producto revisados.
- [ ] Liquidaciones/Wallet: rutina de importación definida (frecuencia y responsable).

## Validación de cifras (primer mes)
- [ ] Gasto total = asignado + no asignado (sin alerta `RECONCILIATION_DIFF`).
- [ ] Conteos de pedidos y entregas coinciden con Dropi para una semana muestra.
- [ ] Liquidado coincide con el extracto/Wallet del período.
- [ ] Composición de utilidad sin "diferencia no conciliada".
- [ ] Umbrales de alertas ajustados al negocio.
- [ ] Definición de "hub rate" confirmada en Configuración.
