# Runbook de errores

Dónde mirar primero: **Integraciones** (estado y último error), **Calidad de datos**, **Alertas**, tabla `job` (estado `FAILED`/`DEAD`) y los logs del worker.

```sql
SELECT queue, status, attempts, last_error, run_at FROM job WHERE status IN ('FAILED','DEAD') ORDER BY created_at DESC LIMIT 50;
```

## Meta Ads
| Síntoma | Causa probable | Acción |
|---|---|---|
| `META_GRAPH_VERSION no configurada` | Falta variable | Definir la versión vigente de Graph API y reiniciar API y worker |
| Error 190 / job `DEAD` / integración en ERROR | Token vencido o revocado | Generar nuevo token (usuario de sistema con `ads_read`), actualizar el secreto referenciado por `secret_ref`, pulsar **Probar** y luego **Sincronizar ahora** |
| Error de permisos (p. ej. 10, 200) | El token no tiene acceso a la cuenta publicitaria | Asignar la cuenta al usuario de sistema en Business Manager |
| Códigos 4, 17, 613, 80004 | Rate limit | Automático: el job se reprograma con el tiempo indicado en `x-business-use-case-usage`. Si persiste, aumentar `sync_every_hours` |
| Gasto distinto al Administrador de anuncios | Zona horaria o ventana de atribución distinta | Verificar zona de la cuenta y la configuración de atribución de la integración; la conciliación muestra la diferencia |
| Alerta `RECONCILIATION_DIFF` | Asignación incompleta o datos parciales | Revisar mapeos anuncio→producto y re-sincronizar el rango |

## Dropi / eFlow (API configurada)
| Síntoma | Causa | Acción |
|---|---|---|
| "configuración no verificada contra la documentación oficial" | `verified_against_docs=false` | Completar rutas y mapeo con la documentación de la cuenta y marcar como verificada (OWNER/ADMIN) |
| 401/403 → `DEAD` | Credencial inválida | Rotar el secreto y probar |
| 429 | Rate limit | Automático con `Retry-After`; reducir frecuencia si es recurrente |
| `UNSUPPORTED` | El adaptador no tiene esa entidad configurada | Usar importación CSV para esa entidad |

## Webhooks
| Síntoma | Acción |
|---|---|
| 401 "Firma inválida" / "Token inválido" | Confirmar el secreto compartido (`webhook_secret_ref`) y el encabezado/algoritmo configurados |
| Eventos en `source_event` con `process_status = FAILED` | Ver `process_error`; corregir mapeo y reencolar: `UPDATE source_event SET process_status='PENDING' WHERE id=...` (el procesamiento es idempotente) |
| Webhooks que dejaron de llegar | El polling de conciliación cubre el hueco; la alerta `SYNC_STALE_HOURS` avisa si tampoco hay polling |

## Importaciones
| Síntoma | Acción |
|---|---|
| "Este archivo ya fue importado" | Es intencional (mismo hash). Si había errores, corregir el archivo (cambia el hash) |
| Fechas desplazadas un día | Fechas sin zona horaria se interpretan en la zona del negocio; revisar Configuración → zona horaria |
| Filas con error de pedido no encontrado | Importar primero pedidos Dropi/eFlow o vincular manualmente; quedan como huérfanas |

## Calidad de datos
| Issue | Acción |
|---|---|
| `MISSING_SKU` | Mapeos pendientes → aprobar o rechazar alias |
| `UNKNOWN_LOGISTIC_STATUS` | Mapeos pendientes → asignar estado normalizado (reprocesa pedidos) |
| `MISSING_PRODUCT_COST` | Registrar costo del producto o importar costos reales |
| `MISSING_SETTLEMENT` | Importar liquidaciones del período |
| `MISSING_ATTRIBUTION` | Revisar que eFlow entregue conversación/anuncio; mapear anuncios a productos |
| `DUPLICATE_ORDER` | Confirmar y marcar como duplicado o reentrega desde el drawer del pedido |

## Worker
- Jobs `RUNNING` colgados se recuperan automáticamente (reaper) tras el tiempo límite.
- Reintentar manualmente un job `DEAD` después de corregir la causa:
```sql
UPDATE job SET status='QUEUED', attempts=0, run_at=now() WHERE id='...';
```
