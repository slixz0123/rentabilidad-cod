// Alertas configurables. Se abren con dedupe_key y se resuelven solas cuando la condición desaparece.
import type { Db } from '../db/pool';
import { one, q } from '../db/pool';
import type { Biz } from '../domain/ingest';
import { summary } from './core';

export const DEFAULT_RULES: { rule_type: string; threshold: number; label: string }[] = [
  { rule_type: 'CPA_GENERATED_MAX', threshold: 10, label: 'CPA generado > límite (USD)' },
  { rule_type: 'CPA_DELIVERED_MAX', threshold: 18, label: 'CPA entregado > límite (USD)' },
  { rule_type: 'DELIVERY_RATE_MIN', threshold: 60, label: 'Delivery rate s/ cerrados < mínimo (%)' },
  { rule_type: 'ROAS_REAL_MIN', threshold: 1.5, label: 'ROAS real liquidado < mínimo' },
  { rule_type: 'CONTRIBUTION_MARGIN_MIN', threshold: 10, label: 'Margen de contribución < mínimo (%)' },
  { rule_type: 'SPEND_WITHOUT_ORDERS', threshold: 30, label: 'Gasto sin pedidos atribuidos > USD' },
  { rule_type: 'UNALLOCATED_SPEND_PCT', threshold: 15, label: 'Gasto no asignado > % del total' },
  { rule_type: 'IN_TRANSIT_DAYS_MAX', threshold: 9, label: 'Pedidos en tránsito > X días' },
  { rule_type: 'CARRIER_RETURN_RATE_MAX', threshold: 30, label: 'Devolución por transportadora > %' },
  { rule_type: 'REATTEMPT_RATE_MAX', threshold: 25, label: 'Tasa de reentregas > %' },
  { rule_type: 'SYNC_STALE_HOURS', threshold: 26, label: 'Integración sin sincronizar > horas' },
  { rule_type: 'MISSING_SETTLEMENTS', threshold: 1, label: 'Liquidaciones COD faltantes (≥ N pedidos)' },
  { rule_type: 'RECONCILIATION_DIFF', threshold: 0.01, label: 'Diferencia de conciliación de gasto > USD' },
];

export async function ensureDefaultRules(db: Db, bizId: string) {
  for (const r of DEFAULT_RULES) await q(db, `INSERT INTO alert_rule (business_id, rule_type, threshold, params) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`, [bizId, r.rule_type, r.threshold, JSON.stringify({ label: r.label })]);
}

export async function evaluateAlerts(db: Db, biz: Biz, windowDays = 7, now = new Date()) {
  await ensureDefaultRules(db, biz.id);
  const rules = await q<any>(db, 'SELECT * FROM alert_rule WHERE business_id=$1 AND enabled', [biz.id]);
  const to = new Intl.DateTimeFormat('en-CA', { timeZone: biz.timezone }).format(now);
  const from = new Intl.DateTimeFormat('en-CA', { timeZone: biz.timezone }).format(new Date(now.getTime() - (windowDays - 1) * 86400e3));
  const s = await summary(db, biz, { from, to, cohort: 'created', includeEstimatedAttribution: false, basis: 'settled' });
  const m = (k: string) => s.metrics.find((x) => x.key === k)?.value ?? null;
  const fired: { key: string; type: string; sev: 'WARNING' | 'CRITICAL'; msg: string; ctx: any }[] = [];
  const thr = (t: string) => Number(rules.find((r) => r.rule_type === t)?.threshold);
  const on = (t: string) => rules.some((r) => r.rule_type === t);
  const chk = (t: string, cond: boolean, msg: string, ctx: any = {}, sev: 'WARNING' | 'CRITICAL' = 'WARNING') => { if (on(t) && cond) fired.push({ key: t, type: t, sev, msg, ctx }); };
  const v = { cpaG: m('cpa_generated'), cpaD: m('cpa_delivered'), dr: m('delivery_rate_closed'), roas: m('roas_settled'), cm: m('contribution_margin'), rr: m('reattempt_rate') };
  chk('CPA_GENERATED_MAX', v.cpaG !== null && v.cpaG > thr('CPA_GENERATED_MAX'), `CPA generado ${v.cpaG?.toFixed(2)} > ${thr('CPA_GENERATED_MAX')}`, { window: [from, to] });
  chk('CPA_DELIVERED_MAX', v.cpaD !== null && v.cpaD > thr('CPA_DELIVERED_MAX'), `CPA entregado ${v.cpaD?.toFixed(2)} > ${thr('CPA_DELIVERED_MAX')}`, { window: [from, to] });
  chk('DELIVERY_RATE_MIN', v.dr !== null && v.dr < thr('DELIVERY_RATE_MIN'), `Delivery rate s/ cerrados ${v.dr?.toFixed(1)}% < ${thr('DELIVERY_RATE_MIN')}%`, {}, 'CRITICAL');
  chk('ROAS_REAL_MIN', v.roas !== null && v.roas < thr('ROAS_REAL_MIN'), `ROAS real liquidado ${v.roas?.toFixed(2)} < ${thr('ROAS_REAL_MIN')}`);
  chk('CONTRIBUTION_MARGIN_MIN', v.cm !== null && v.cm < thr('CONTRIBUTION_MARGIN_MIN'), `Margen de contribución ${v.cm?.toFixed(1)}% < ${thr('CONTRIBUTION_MARGIN_MIN')}%`);
  chk('REATTEMPT_RATE_MAX', v.rr !== null && v.rr > thr('REATTEMPT_RATE_MAX'), `Reentregas ${v.rr?.toFixed(1)}% > ${thr('REATTEMPT_RATE_MAX')}%`);
  const unallocPct = s.adSpend.total ? (s.adSpend.unallocated / s.adSpend.total) * 100 : 0;
  chk('UNALLOCATED_SPEND_PCT', unallocPct > thr('UNALLOCATED_SPEND_PCT'), `Gasto no asignado ${unallocPct.toFixed(1)}% del total`);
  chk('RECONCILIATION_DIFF', Math.abs(s.adSpend.reconciliation.difference) > thr('RECONCILIATION_DIFF'), `Diferencia de conciliación de gasto ${s.adSpend.reconciliation.difference}`, {}, 'CRITICAL');
  // Gasto sin pedidos por anuncio
  const noOrders = await q<any>(db, `SELECT ad.external_id, ad.name, sum(i.spend)::float8 spend FROM ad_insight_daily i JOIN ad ON ad.id=i.ad_id
    WHERE i.business_id=$1 AND i.is_current AND i.metric_date BETWEEN $2 AND $3
      AND NOT EXISTS (SELECT 1 FROM order_attribution a JOIN orders o ON o.id=a.order_id WHERE a.chosen_ad_id=ad.id AND (o.created_at_source AT TIME ZONE $4)::date BETWEEN $2 AND $3)
    GROUP BY 1,2 HAVING sum(i.spend) > $5`, [biz.id, from, to, biz.timezone, thr('SPEND_WITHOUT_ORDERS') || 0]);
  for (const a of noOrders) if (on('SPEND_WITHOUT_ORDERS')) fired.push({ key: `SPEND_WITHOUT_ORDERS:${a.external_id}`, type: 'SPEND_WITHOUT_ORDERS', sev: 'WARNING', msg: `Anuncio "${a.name}" gastó ${a.spend.toFixed(2)} sin pedidos atribuidos`, ctx: a });
  const stuck = await one<any>(db, `SELECT count(*)::int n FROM orders WHERE business_id=$1 AND dispatched_at IS NOT NULL AND closed_at IS NULL AND dispatched_at < now() - ($2 || ' days')::interval`, [biz.id, String(thr('IN_TRANSIT_DAYS_MAX'))]);
  chk('IN_TRANSIT_DAYS_MAX', stuck.n > 0, `${stuck.n} pedido(s) en tránsito > ${thr('IN_TRANSIT_DAYS_MAX')} días`, { count: stuck.n });
  const carriers = await q<any>(db, `SELECT carrier, count(*) FILTER (WHERE outcome='RETURNED')::float / NULLIF(count(*) FILTER (WHERE dispatched_at IS NOT NULL),0) * 100 rr, count(*) FILTER (WHERE dispatched_at IS NOT NULL)::int n
    FROM v_sale WHERE business_id=$1 AND created_at > now() - interval '30 days' GROUP BY 1`, [biz.id]);
  for (const c of carriers) if (on('CARRIER_RETURN_RATE_MAX') && c.n >= 10 && c.rr > thr('CARRIER_RETURN_RATE_MAX'))
    fired.push({ key: `CARRIER_RETURN_RATE_MAX:${c.carrier}`, type: 'CARRIER_RETURN_RATE_MAX', sev: 'WARNING', msg: `Devolución ${c.rr.toFixed(1)}% en ${c.carrier} (n=${c.n})`, ctx: c });
  const integs = await q<any>(db, `SELECT provider, status, last_success_at FROM integration WHERE business_id=$1 AND status <> 'DISCONNECTED'`, [biz.id]);
  for (const i of integs) {
    const stale = !i.last_success_at || now.getTime() - new Date(i.last_success_at).getTime() > thr('SYNC_STALE_HOURS') * 3600e3;
    if (on('SYNC_STALE_HOURS') && (stale || i.status === 'ERROR'))
      fired.push({ key: `SYNC_STALE:${i.provider}`, type: 'SYNC_STALE_HOURS', sev: i.status === 'ERROR' ? 'CRITICAL' : 'WARNING', msg: `${i.provider}: ${i.status === 'ERROR' ? 'sincronización fallida' : 'datos atrasados'} (última: ${i.last_success_at ?? 'nunca'})`, ctx: i });
  }
  const miss = await one<any>(db, `SELECT count(*)::int n FROM data_quality_issue WHERE business_id=$1 AND issue_type='MISSING_SETTLEMENT' AND resolved_at IS NULL`, [biz.id]);
  chk('MISSING_SETTLEMENTS', miss.n >= thr('MISSING_SETTLEMENTS'), `${miss.n} pedido(s) entregados sin liquidación COD`, { count: miss.n });

  const firedKeys = new Set(fired.map((f) => f.key));
  for (const f of fired) await q(db, `INSERT INTO alert (business_id, rule_type, severity, message, context, dedupe_key) VALUES ($1,$2,$3,$4,$5,$6)
    ON CONFLICT (business_id, dedupe_key) WHERE resolved_at IS NULL DO UPDATE SET message=EXCLUDED.message, context=EXCLUDED.context, severity=EXCLUDED.severity`, [biz.id, f.type, f.sev, f.msg, JSON.stringify(f.ctx), f.key]);
  const open = await q<any>(db, 'SELECT id, dedupe_key FROM alert WHERE business_id=$1 AND resolved_at IS NULL', [biz.id]);
  for (const a of open) if (!firedKeys.has(a.dedupe_key)) await q(db, 'UPDATE alert SET resolved_at=now() WHERE id=$1', [a.id]);
  return fired.length;
}
