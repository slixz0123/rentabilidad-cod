// Worker + scheduler. Ejecutar: npm run worker
import { pool, q } from '../db/pool';
import { enqueue, reapStuck, runOnce, type Handler } from './queue';
import { processSourceEvent, syncDropi, syncEflow, syncMeta, type Integration } from '../integrations/sync';
import { getBiz } from '../domain/ingest';
import { evaluateAlerts } from '../analytics/alerts';
import { takeSnapshot } from '../analytics/snapshot';
import { sweepQuality } from '../domain/quality';
import { recomputeAttributions } from '../reconciliation/attribution';
import { config } from '../config';

const integ = async (id: string) => (await q<Integration>(pool, 'SELECT * FROM integration WHERE id=$1', [id]))[0];

export const handlers: Record<string, Handler> = {
  'meta.sync': async (p) => { await syncMeta(pool, await integ(p.integrationId)); },
  'dropi.sync': async (p) => { await syncDropi(pool, await integ(p.integrationId)); },
  'eflow.sync': async (p) => { await syncEflow(pool, await integ(p.integrationId)); },
  'source_event.process': async (p) => { await processSourceEvent(pool, p.eventId); },
  'alerts.evaluate': async (p) => { await evaluateAlerts(pool, await getBiz(pool, p.businessId)); },
  'quality.sweep': async (p) => { await sweepQuality(pool, p.businessId); },
  'attribution.recompute': async (p) => { await recomputeAttributions(pool, await getBiz(pool, p.businessId)); },
  'snapshot.daily': async (p) => { await takeSnapshot(pool, await getBiz(pool, p.businessId), p.date); },
};

const API_SYNC: Record<string, { queue: string; everyHours: number; kinds: string[] }> = {
  META: { queue: 'meta.sync', everyHours: 6, kinds: ['MetaInsightsAdapter'] },
  DROPI: { queue: 'dropi.sync', everyHours: 3, kinds: ['DropiConfiguredApiAdapter'] },
  EFLOW: { queue: 'eflow.sync', everyHours: 3, kinds: ['EflowOfficialApiAdapter'] },
};

/** Programa trabajos periódicos con dedupe por ventana temporal (sin doble encolado entre réplicas). */
export async function schedule(now = new Date()) {
  const integs = await q<Integration>(pool, `SELECT i.* FROM integration i JOIN business b ON b.id=i.business_id WHERE i.status NOT IN ('DISCONNECTED','PENDING_AUTHORIZATION')`);
  for (const i of integs) {
    const s = API_SYNC[i.provider];
    if (!s || !s.kinds.includes(i.adapter_kind)) continue;
    const every = Number(i.config?.sync_every_hours ?? s.everyHours);
    const slot = Math.floor(now.getTime() / (every * 3600e3));
    await enqueue(s.queue, { integrationId: i.id }, { dedupeKey: `${i.id}:${slot}` });
  }
  const biz = await q<any>(pool, 'SELECT id, timezone FROM business');
  for (const b of biz) {
    const hourSlot = Math.floor(now.getTime() / 3600e3);
    await enqueue('alerts.evaluate', { businessId: b.id }, { dedupeKey: `${b.id}:${hourSlot}` });
    await enqueue('quality.sweep', { businessId: b.id }, { dedupeKey: `${b.id}:${hourSlot}` });
    await enqueue('attribution.recompute', { businessId: b.id }, { dedupeKey: `${b.id}:${Math.floor(hourSlot / 6)}` });
    const yesterday = new Intl.DateTimeFormat('en-CA', { timeZone: b.timezone }).format(new Date(now.getTime() - 86400e3));
    await enqueue('snapshot.daily', { businessId: b.id, date: yesterday }, { dedupeKey: `${b.id}:${yesterday}` });
  }
  // Webhooks fallidos se reintentan por la cola; los que superan intentos quedan DEAD (dead-letter).
  const pending = await q<any>(pool, `SELECT id FROM source_event WHERE process_status IN ('PENDING','FAILED') AND received_at < now() - interval '1 minute' LIMIT 500`);
  for (const e of pending) await enqueue('source_event.process', { eventId: e.id }, { dedupeKey: e.id });
  // Retención de payloads crudos
  await q(pool, `UPDATE source_event SET payload='{"purged":true}'::jsonb WHERE received_at < now() - ($1 || ' days')::interval AND process_status='PROCESSED' AND payload <> '{"purged":true}'::jsonb`, [String(config.rawPayloadRetentionDays)]);
}

async function main() {
  console.log('worker iniciado');
  let lastSchedule = 0;
  for (;;) {
    if (Date.now() - lastSchedule > 60_000) { await schedule().catch((e) => console.error('scheduler', e)); await reapStuck(); lastSchedule = Date.now(); }
    const worked = await runOnce(handlers).catch((e) => { console.error(e); return false; });
    if (!worked) await new Promise((r) => setTimeout(r, 2000));
  }
}
if (require.main === module) main();
