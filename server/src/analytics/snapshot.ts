// Snapshot diario: "qué sabíamos ese día". Cache/auditoría; la fuente de verdad siguen siendo hechos y eventos.
import type { Db } from '../db/pool';
import { q } from '../db/pool';
import type { Biz } from '../domain/ingest';
import { summary } from './core';

export async function takeSnapshot(db: Db, biz: Biz, date: string) {
  const s = await summary(db, biz, { from: date, to: date, cohort: 'created', includeEstimatedAttribution: false, basis: 'settled' });
  const metrics = Object.fromEntries(s.metrics.map((m) => [m.key, m.value]));
  const byStatus = await q<any>(db, `SELECT COALESCE(status_normalized,'SIN_MAPEO') s, count(*)::int n FROM orders WHERE business_id=$1 AND order_kind <> 'DUPLICATE_ACCIDENTAL' GROUP BY 1`, [biz.id]);
  await q(db, `INSERT INTO daily_business_snapshot (business_id, snapshot_date, metrics) VALUES ($1,$2,$3)`,
    [biz.id, date, JSON.stringify({ metrics, counts: s.counts, revenues: s.revenues, ad_spend: s.adSpend, contribution: { value: s.contribution.value, complete: s.contribution.complete }, all_orders_by_status: byStatus })]);
}
