import React, { createContext, useContext, useEffect, useState } from 'react';
import { api, download } from './api';

export interface Filters { from: string; to: string; cohort: string; basis: string; estimated: boolean; preset: string }
export interface Me { user: { email: string; role: string }; business: any; is_demo: boolean; integrations: any[] }
export const Ctx = createContext<{ me: Me | null; filters: Filters; setFilters: (f: Filters) => void }>(null as any);
export const useApp = () => useContext(Ctx);

const fmtDate = (d: Date, tz: string) => new Intl.DateTimeFormat('en-CA', { timeZone: tz }).format(d);
export function presetRange(p: string, tz: string): { from: string; to: string } {
  const now = import.meta.env.VITE_DEMO_TODAY ? new Date(String(import.meta.env.VITE_DEMO_TODAY)) : new Date(); const t = fmtDate(now, tz); const day = 86400e3;
  if (p === 'today') return { from: t, to: t };
  if (p === 'yesterday') { const y = fmtDate(new Date(now.getTime() - day), tz); return { from: y, to: y }; }
  if (p === '7d') return { from: fmtDate(new Date(now.getTime() - 6 * day), tz), to: t };
  if (p === 'month') return { from: t.slice(0, 8) + '01', to: t };
  return { from: fmtDate(new Date(now.getTime() - 29 * day), tz), to: t };
}
export const qs = (f: Filters, extra: Record<string, string | undefined> = {}) => {
  const p = new URLSearchParams({ from: f.from, to: f.to, cohort: f.cohort, basis: f.basis, estimated: f.estimated ? '1' : '0' });
  for (const [k, v] of Object.entries(extra)) if (v) p.set(k, v);
  return `?${p}`;
};

export function useFetch<T = any>(path: string | null, deps: unknown[] = []) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [n, setN] = useState(0);
  useEffect(() => {
    if (!path) return;
    let alive = true; setLoading(true); setError(null);
    api<T>(path).then((d) => alive && setData(d)).catch((e) => alive && setError(e.message)).finally(() => alive && setLoading(false));
    return () => { alive = false; };
  }, [path, n, ...deps]);
  return { data, error, loading, reload: () => setN((x) => x + 1) };
}

const nf = (d = 2) => new Intl.NumberFormat('es-EC', { minimumFractionDigits: d, maximumFractionDigits: d });
export function fmt(v: number | null | undefined, unit?: string, currency = 'USD') {
  if (v === null || v === undefined || Number.isNaN(v)) return 'N/D';
  if (unit === 'money') { const s = new Intl.NumberFormat('es-EC', { style: 'currency', currency }).format(Math.abs(v)); return v < 0 ? '−' + s : s; }
  if (unit === 'pct') return `${nf(1).format(v)} %`;
  if (unit === 'ratio') return `${nf(2).format(v)}×`;
  if (unit === 'count') return nf(0).format(v);
  return nf(2).format(v);
}

export function Metric({ m, currency, lastSync, onClick }: { m: any; currency?: string; lastSync?: string; onClick?: () => void }) {
  const warn = (m.quality ?? []).filter((x: string) => !/^Hook Rate|^Hold Rate|^Solo atribución/.test(x));
  return (
    <div className="card tile" tabIndex={0} onClick={onClick} style={onClick ? { cursor: 'pointer' } : undefined}>
      <div className="lbl"><span>{m.label}</span><span aria-hidden>ⓘ</span></div>
      <div className="val">{fmt(m.value, m.unit, currency)}</div>
      {m.value === null && <div className="sub">{m.partial_value !== null && m.partial_value !== undefined ? `Parcial (costos conocidos): ${fmt(m.partial_value, 'money', currency)}` : m.display_null ?? 'N/D'}</div>}
      {m.denominator !== null && m.denominator !== undefined && m.unit !== 'money' && <div className="sub">n = {fmt(m.denominator, 'count')}</div>}
      {warn.length > 0 && <div className="warn"><Status kind="warning" label={`${warn.length} advertencia(s)`} /></div>}
      {onClick && <div className="sub" style={{ color: 'var(--accent)' }}>Ver composición →</div>}
      <dl className="tip" role="tooltip">
        <dt>Fórmula</dt><dd>{m.formula}</dd>
        <dt>Fuente</dt><dd>{m.source}</dd>
        <dt>Denominador</dt><dd>{m.denominator ?? '—'}</dd>
        <dt>Última actualización</dt><dd>{lastSync ?? '—'}</dd>
        <dt>Calidad de datos</dt><dd>{(m.quality ?? []).length ? m.quality.map((q: string, i: number) => <div key={i}>• {q}</div>) : 'Sin advertencias'}</dd>
      </dl>
    </div>
  );
}

const STATUS: Record<string, { color: string; icon: string }> = {
  good: { color: 'var(--good)', icon: '✓' }, warning: { color: 'var(--warning)', icon: '!' }, serious: { color: 'var(--serious)', icon: '!!' }, critical: { color: 'var(--critical)', icon: '✕' }, neutral: { color: 'var(--text-secondary)', icon: '○' },
};
export function Status({ kind, label }: { kind: keyof typeof STATUS; label: string }) {
  const s = STATUS[kind];
  return <span className="status"><span className="dot" style={{ background: s.color }} /><span aria-hidden>{s.icon}</span>{label}</span>;
}
export const integrationStatus = (s: string) => ({ CONNECTED: ['good', 'Conectada'], PARTIAL: ['warning', 'Parcial'], ERROR: ['critical', 'Error'], PENDING_AUTHORIZATION: ['serious', 'Pendiente de autorización'], DISCONNECTED: ['neutral', 'Desconectada'] } as any)[s] ?? ['neutral', s];

export function SyncBar() {
  const { me } = useApp();
  if (!me) return null;
  return (
    <div className="syncbar" aria-label="Última sincronización">
      <span>Última sincronización:</span>
      {me.integrations.map((i) => {
        const [k, l] = integrationStatus(i.status);
        return <span key={i.provider} className="pill"><Status kind={k} label={`${i.provider}: ${l}`} /> · {i.adapter_kind === 'DEMO_FIXTURES' ? 'datos DEMO, sin conexión real' : i.last_success_at ? new Date(i.last_success_at).toLocaleString('es-EC', { timeZone: me.business.timezone }) : 'nunca'}</span>;
      })}
      <span className="pill">Zona: {me.business.timezone}</span>
    </div>
  );
}

export function FilterBar({ show = { cohort: true, basis: true, estimated: true }, exportName }: { show?: { cohort?: boolean; basis?: boolean; estimated?: boolean }; exportName?: string }) {
  const { me, filters, setFilters } = useApp();
  const tz = me?.business.timezone ?? 'America/Guayaquil';
  const presets: [string, string][] = [['today', 'Hoy'], ['yesterday', 'Ayer'], ['7d', 'Últimos 7 días'], ['30d', 'Últimos 30 días'], ['month', 'Mes actual']];
  return (
    <div className="filters">
      <div className="seg">{presets.map(([k, l]) => <button key={k} className={filters.preset === k ? 'on' : ''} onClick={() => setFilters({ ...filters, preset: k, ...presetRange(k, tz) })}>{l}</button>)}</div>
      <label>Desde <input type="date" value={filters.from} onChange={(e) => setFilters({ ...filters, preset: 'custom', from: e.target.value })} /></label>
      <label>Hasta <input type="date" value={filters.to} onChange={(e) => setFilters({ ...filters, preset: 'custom', to: e.target.value })} /></label>
      {show.cohort && <label>Cohorte por fecha de
        <select value={filters.cohort} onChange={(e) => setFilters({ ...filters, cohort: e.target.value })}>
          <option value="created">creación del pedido</option><option value="confirmed">confirmación</option><option value="dispatched">despacho</option><option value="delivered">entrega</option>
        </select></label>}
      {show.basis && <label>Ingreso realizado
        <select value={filters.basis} onChange={(e) => setFilters({ ...filters, basis: e.target.value })}>
          <option value="settled">Liquidado (recomendado)</option><option value="collected">Cobrado</option><option value="delivered">Entregado (no es dinero cobrado)</option>
        </select></label>}
      {show.estimated && <label><input type="checkbox" checked={filters.estimated} onChange={(e) => setFilters({ ...filters, estimated: e.target.checked })} /> Incluir atribución probabilística (estimada)</label>}
      {exportName && <span style={{ marginLeft: 'auto' }}><button onClick={() => download(`/export/${exportName}${qs(filters, { format: 'csv' })}`)}>CSV</button> <button onClick={() => download(`/export/${exportName}${qs(filters, { format: 'xlsx' })}`)}>XLSX</button></span>}
    </div>
  );
}

export const Loading = ({ error, loading }: { error?: string | null; loading?: boolean }) => error ? <div className="notice crit">Error: {error}</div> : loading ? <div className="muted">Cargando…</div> : null;
export const Warnings = ({ items }: { items?: string[] }) => <>{(items ?? []).map((w, i) => <div key={i} className="notice">{w}</div>)}</>;
