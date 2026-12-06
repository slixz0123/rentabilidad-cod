import React, { useState } from 'react';
import { api } from '../api';
import { FilterBar, Loading, qs, useApp, useFetch, Warnings, fmt, Status } from '../ui';
import { STATUS_LABEL_ES } from '@shared/statuses';

const M = (v: any, u?: string) => fmt(v, u);

export function Products() {
  const { filters } = useApp();
  const { data, error, loading } = useFetch<any>(`/products/report${qs(filters)}`);
  return (<>
    <h2>Rentabilidad por producto</h2>
    <FilterBar exportName="products" />
    <Loading error={error} loading={loading && !data} />
    {data && <>
      <div className="notice info">{data.note} Gasto total {M(data.total_spend, 'money')} = asignado {M(data.allocated_spend, 'money')} + <b>no asignado {M(data.unallocated_spend, 'money')}</b>.</div>
      <Warnings items={data.allocation_issues} />
      <div className="tablewrap"><table>
        <thead><tr>{['Producto', 'SKU', 'Gasto Ads', 'Conversaciones', 'Pedidos', 'Confirmados', 'Despachados', 'Entregados', 'DR s/desp.', 'DR s/cerr.', 'Ingresos liquidados', 'COGS', 'Flete', 'Retornos', 'Reentregas', 'Fees', 'CPA gen.', 'CPA entr.', 'ROAS real', 'Contribución', 'Margen', 'Muestra (desp.)', 'Calidad'].map((h, i) => <th key={h} className={i > 1 ? 'num' : ''}>{h}</th>)}</tr></thead>
        <tbody>{data.rows.map((r: any) => <tr key={r.product_id}>
          <td className="name">{r.name}</td><td>{r.sku}</td><td className="num">{M(r.ad_spend, 'money')}</td><td className="num">{r.conversations}</td><td className="num">{r.orders}</td><td className="num">{r.confirmed}</td>
          <td className="num">{r.dispatched}</td><td className="num">{r.delivered}</td><td className="num">{M(r.delivery_rate_dispatched, 'pct')}</td><td className="num">{M(r.delivery_rate_closed, 'pct')}</td>
          <td className="num">{M(r.revenue_settled, 'money')}</td><td className="num">{M(r.cogs, 'money')}</td><td className="num">{M(r.shipping, 'money')}</td><td className="num">{M(r.returns_cost, 'money')}</td>
          <td className="num">{M(r.redelivery_cost, 'money')}</td><td className="num">{M(r.fees, 'money')}</td><td className="num">{M(r.cpa_generated, 'money')}</td><td className="num">{M(r.cpa_delivered, 'money')}</td>
          <td className="num">{M(r.roas_real, 'ratio')}</td><td className="num"><b>{M(r.contribution_profit, 'money')}</b></td><td className="num">{M(r.contribution_margin, 'pct')}</td><td className="num">{r.sample_size}</td>
          <td className="small">{r.warnings.length ? <details><summary><Status kind="warning" label={`${r.warnings.length}`} /></summary>{r.warnings.map((w: string, i: number) => <div key={i}>• {w}</div>)}</details> : <Status kind="good" label="OK" />}</td>
        </tr>)}</tbody>
      </table></div>
    </>}
  </>);
}

export function Campaigns() {
  const { filters } = useApp();
  const { data, error, loading } = useFetch<any>(`/campaigns${qs(filters)}`);
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const Row = ({ x, level, name, id }: { x: any; level: number; name: string; id: string }) => {
    const m = x.meta_reported, r = x.reconciled_actual;
    const has = level < 2 && (x.adsets || x.ads);
    return (<tr>
      <td className="name" style={{ paddingLeft: 8 + level * 18 }}>{has ? <button onClick={() => setOpen({ ...open, [id]: !open[id] })} aria-expanded={!!open[id]}>{open[id] ? '−' : '+'}</button> : null} {name}{x.creative ? <div className="small muted">{x.creative}</div> : null}</td>
      <td className="num">{M(m.spend, 'money')}</td><td className="num">{M(m.impressions, 'count')}</td><td className="num">{M(m.reach, 'count')}</td><td className="num">{M(m.frequency)}</td>
      <td className="num">{M(m.ctr, 'pct')}</td><td className="num">{M(m.cpc, 'money')}</td><td className="num">{M(m.cpm, 'money')}</td><td className="num">{M(m.conversations, 'count')}</td>
      <td className="num">{M(m.cost_per_conversation, 'money')}</td><td className="num">{M(m.hook_rate, 'pct')}</td><td className="num">{M(m.roas_meta, 'ratio')}</td>
      <td className="num" style={{ borderLeft: '2px solid var(--border)' }}>{M(r.real_conversations, 'count')}</td><td className="num">{M(r.cost_per_real_conversation, 'money')}</td><td className="num">{r.orders}</td><td className="num">{M(r.cpa, 'money')}</td>
      <td className="num">{r.deliveries}</td><td className="num">{M(r.delivered_cpa, 'money')}</td><td className="num">{M(r.delivery_rate, 'pct')}</td><td className="num">{M(r.real_roas, 'ratio')}</td>
      <td className="num"><b>{M(r.profit, 'money')}</b></td><td className="num">{M(r.profit_per_ad_dollar)}</td>
    </tr>);
  };
  return (<>
    <h2>Campañas</h2>
    <FilterBar exportName="campaigns" />
    <Loading error={error} loading={loading && !data} />
    {data && <>
      <Warnings items={data.warnings} />
      <div className="notice info">Izquierda: <b>Meta reported</b> (fuente Meta, atribución de Meta). Derecha: <b>Reconciled actual</b> (conversaciones eFlow, pedidos/entregas Dropi, liquidaciones). Pueden diferir legítimamente. La utilidad por campaña usa el gasto de la campaña completo.</div>
      <div className="tablewrap"><table>
        <thead>
          <tr><th></th><th colSpan={11} style={{ textAlign: 'center' }}>Meta reported</th><th colSpan={10} style={{ textAlign: 'center', borderLeft: '2px solid var(--border)' }}>Reconciled actual</th></tr>
          <tr>{['Campaña › Ad set › Anuncio', 'Gasto', 'Impr.', 'Alcance', 'Frec.', 'CTR', 'CPC', 'CPM', 'Conv. Meta', 'Costo/conv.', 'Hook rate', 'ROAS Meta', 'Conv. reales', 'Costo/conv. real', 'Pedidos', 'CPA', 'Entregas', 'CPA entr.', 'Delivery rate', 'ROAS real', 'Utilidad', 'Utilidad/$ ads'].map((h, i) => <th key={h} className={i ? 'num' : ''}>{h}</th>)}</tr>
        </thead>
        <tbody>{data.campaigns.map((c: any) => <React.Fragment key={c.id}>
          <Row x={c} level={0} name={c.name} id={c.id} />
          {open[c.id] && c.adsets.map((s: any) => <React.Fragment key={s.id}>
            <Row x={s} level={1} name={s.name} id={s.id} />
            {open[s.id] && s.ads.map((a: any) => <Row key={a.id} x={a} level={2} name={`${a.name} (${a.external_id})`} id={a.id} />)}
          </React.Fragment>)}
        </React.Fragment>)}</tbody>
      </table></div>
    </>}
  </>);
}

export function Funnel() {
  const { filters } = useApp();
  const { data, error, loading } = useFetch<any>(`/funnel${qs(filters)}`);
  const max = data ? Math.max(...data.stages.map((s: any) => s.count), 1) : 1;
  return (<>
    <h2>Embudo</h2>
    <FilterBar show={{ cohort: true }} />
    <Loading error={error} loading={loading && !data} />
    {data && <div className="card">
      <div className="small muted" style={{ marginBottom: 8 }}>{data.note} Escala logarítmica en las barras (las impresiones son órdenes de magnitud mayores); los valores exactos se muestran a la derecha.</div>
      {data.stages.map((s: any) => (
        <div className="bar-row" key={s.label} title={`${s.label}: ${s.count} · fuente ${s.source}`}>
          <div><b>{s.label}</b><div className="small muted">{s.source}</div></div>
          <div className="bar-track"><div className="bar" style={{ width: `${(Math.log10(s.count + 1) / Math.log10(max + 1)) * 100}%` }} /></div>
          <div className="small"><b>{fmt(s.count, 'count')}</b> · etapa {fmt(s.stepConversion, 'pct')} · acum. {fmt(s.cumulativeConversion, 'pct')}<br />costo acumulado por unidad {fmt(s.costPerUnit, 'money')}</div>
        </div>
      ))}
      <details style={{ marginTop: 10 }}><summary>Ver como tabla</summary>
        <table><thead><tr><th>Etapa</th><th className="num">Cantidad</th><th className="num">Etapa a etapa</th><th className="num">Acumulada</th><th className="num">Costo / unidad</th></tr></thead>
          <tbody>{data.stages.map((s: any) => <tr key={s.label}><td>{s.label}</td><td className="num">{fmt(s.count, 'count')}</td><td className="num">{fmt(s.stepConversion, 'pct')}</td><td className="num">{fmt(s.cumulativeConversion, 'pct')}</td><td className="num">{fmt(s.costPerUnit, 'money')}</td></tr>)}</tbody></table>
      </details>
    </div>}
  </>);
}

export function Logistics() {
  const { filters, me } = useApp();
  const [f, setF] = useState<Record<string, string>>({});
  const { data, error, loading } = useFetch<any>(`/logistics${qs(filters, { ...f, limit: '500' })}`, [JSON.stringify(f)]);
  const [detail, setDetail] = useState<any>(null);
  const [linkTo, setLinkTo] = useState('');
  const canLink = ['OWNER', 'ADMIN', 'LOGISTICS'].includes(me?.user.role ?? '');
  const sel = (k: string, opts: [string, string][]) => <select value={f[k] ?? ''} onChange={(e) => setF({ ...f, [k]: e.target.value })}><option value="">Todos</option>{opts.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select>;
  return (<>
    <h2>Logística</h2>
    <FilterBar show={{ cohort: true }} exportName="logistics" />
    <div className="filters">
      <label>Transportadora {sel('carrier', (data?.carriers ?? []).filter((c: any) => c.carrier).map((c: any) => [c.carrier, c.carrier]))}</label>
      <label>Estado {sel('status', Object.entries(STATUS_LABEL_ES))}</label>
      <label>Antigüedad (abiertos) {sel('aging', [['0-2', '0-2 días'], ['3-5', '3-5'], ['6-8', '6-8'], ['9-14', '9-14'], ['15+', '15+']])}</label>
      <label>Intentos ≥ <input type="number" min={0} style={{ width: 60 }} value={f.minAttempts ?? ''} onChange={(e) => setF({ ...f, minAttempts: e.target.value })} /></label>
      <label>Ciudad <input value={f.city ?? ''} onChange={(e) => setF({ ...f, city: e.target.value })} style={{ width: 110 }} /></label>
      <label>Provincia <input value={f.province ?? ''} onChange={(e) => setF({ ...f, province: e.target.value })} style={{ width: 110 }} /></label>
    </div>
    <Loading error={error} loading={loading && !data} />
    {data && <>
      <div className="row">
        <div className="card"><h3>Pedidos abiertos por antigüedad (desde despacho)</h3>
          <table><tbody>{['0-2', '3-5', '6-8', '9-14', '15+'].map((b) => <tr key={b}><td>{b} días</td><td className="num">{data.aging.find((a: any) => a.bucket === b)?.n ?? 0}</td></tr>)}</tbody></table></div>
        <div className="card" style={{ flex: 1 }}><h3>Por transportadora (cohorte)</h3>
          <table><thead><tr><th>Transportadora</th><th className="num">Despachados</th><th className="num">Entregados</th><th className="num">Devueltos</th><th className="num">Delivery rate</th><th className="num">Devolución</th></tr></thead>
            <tbody>{data.carriers.filter((c: any) => c.carrier || c.dispatched > 0).map((c: any) => <tr key={c.carrier ?? '-'}><td>{c.carrier ?? '—'}</td><td className="num">{c.dispatched}</td><td className="num">{c.delivered}</td><td className="num">{c.returned}</td><td className="num">{fmt(c.delivery_rate, 'pct')}</td><td className="num">{fmt(c.return_rate, 'pct')}</td></tr>)}</tbody></table></div>
      </div>
      <h3 className="section">Pedidos ({data.rows.length}{data.rows.length >= 500 ? '+ — use exportación para ver todos' : ''})</h3>
      <div className="tablewrap"><table>
        <thead><tr>{['Pedido', 'Fecha', 'Producto', 'Cliente', 'Transportadora', 'Guía', 'Estado Dropi', 'Normalizado', 'Días tránsito', 'Intentos', 'Novedad', 'Reentrega', 'Flete ida', 'Retorno', 'Reintento', 'COD esperado', 'COD liquidado'].map((h) => <th key={h}>{h}</th>)}</tr></thead>
        <tbody>{data.rows.map((r: any) => <tr key={r.id}>
          <td><a href="#" onClick={async (e) => { e.preventDefault(); setDetail(await api(`/orders/${r.id}`)); }}>{r.external_refs}</a>{r.order_kind !== 'ORIGINAL' ? <div className="small muted">{r.order_kind}</div> : null}</td>
          <td>{new Date(r.created_at).toLocaleDateString('es-EC')}</td><td>{r.products}</td><td>{r.customer ?? '—'}</td><td>{r.carrier ?? '—'}</td><td className="small">{r.tracking ?? '—'}</td>
          <td className="small">{r.status_source ?? '—'}</td><td className="small">{r.status_normalized ? STATUS_LABEL_ES[r.status_normalized as keyof typeof STATUS_LABEL_ES] : <Status kind="warning" label="sin mapear" />}</td>
          <td className="num">{r.days_in_transit ?? '—'}</td><td className="num">{r.attempts}</td><td className="small">{r.last_exception ?? ''}</td><td>{r.is_redelivery ? 'Sí' : ''}</td>
          <td className="num">{fmt(r.cost_outbound, 'money')}</td><td className="num">{fmt(r.cost_return, 'money')}</td><td className="num">{fmt(r.cost_redelivery, 'money')}</td>
          <td className="num">{fmt(r.cod_amount, 'money')}</td><td className="num">{fmt(r.cod_settled, 'money')}{r.has_estimates ? <div className="small muted">costos estimados</div> : null}</td>
        </tr>)}</tbody>
      </table></div>
    </>}
    {detail && <div className="card" style={{ position: 'fixed', right: 16, top: 16, bottom: 16, width: 520, overflow: 'auto', zIndex: 30, boxShadow: '0 10px 40px rgba(0,0,0,.25)' }}>
      <button onClick={() => setDetail(null)} style={{ float: 'right' }}>Cerrar</button>
      <h3>Pedido {detail.refs.map((r: any) => `${r.source_system}:${r.external_id}`).join(' · ')}</h3>
      <div className="small">Tipo: {detail.order.order_kind} · Venta económica con {detail.economic_sale.length} pedido(s) · COD {fmt(detail.order.cod_amount, 'money')}</div>
      <div className="small">Atribución: {detail.attribution ? `nivel ${detail.attribution.attribution_level} (${detail.attribution.attribution_method})${detail.attribution.is_estimated ? ' — ESTIMADA' : ''} → ${detail.attribution.ad_name ?? '—'}` : '—'}</div>
      <h4>Eventos logísticos (historia completa)</h4>
      <table><tbody>{detail.events.map((e: any, i: number) => <tr key={i}><td className="small">{new Date(e.event_time).toLocaleString('es-EC')}</td><td className="small">{e.source_system}: {e.source_status}</td><td className="small">{e.normalized_status ?? 'sin mapear'}</td></tr>)}</tbody></table>
      <h4>Envíos e intentos</h4>
      {detail.shipments.map((s: any) => <div key={s.id} className="small">#{s.shipment_sequence} guía {s.tracking_number} {s.is_redelivery ? '(reenvío)' : ''} · intentos: {(s.attempts ?? []).map((a: any) => `${a.delivery_attempt_number}:${a.outcome}`).join(', ') || '—'}</div>)}
      <h4>Ledger de costos</h4>
      <table><tbody>{detail.costs.map((c: any, i: number) => <tr key={i} style={c.superseded_by ? { textDecoration: 'line-through', opacity: .6 } : undefined}><td className="small">{c.cost_type}</td><td className="num">{fmt(c.amount, 'money')}</td><td className="small">{c.is_actual ? 'real' : 'estimado'}{c.recovered_amount > 0 ? ` · recuperado ${fmt(c.recovered_amount, 'money')}` : ''}</td><td className="small">{c.source}</td></tr>)}</tbody></table>
      <h4>Liquidaciones</h4>
      {detail.settlements.length ? detail.settlements.map((s: any) => <div className="small" key={s.id}>{new Date(s.settled_at).toLocaleDateString('es-EC')} bruto {fmt(s.amount_gross, 'money')} fee {fmt(s.fees, 'money')} ({s.source_reference})</div>) : <div className="small muted">Sin liquidación</div>}
      {canLink && <><h4>Vincular a otro pedido</h4>
        <div className="small muted">Para reentregas con nuevo ID (misma venta) o duplicados accidentales. No suma pedidos ni ingresos.</div>
        <input placeholder="UUID del pedido original" value={linkTo} onChange={(e) => setLinkTo(e.target.value)} style={{ width: '100%' }} />
        <button onClick={async () => { await api(`/orders/${detail.order.id}/link`, { method: 'POST', body: JSON.stringify({ root_order_id: linkTo, relation: 'REDELIVERY' }) }); alert('Vinculado como reentrega'); }}>Es reentrega</button>{' '}
        <button onClick={async () => { await api(`/orders/${detail.order.id}/link`, { method: 'POST', body: JSON.stringify({ root_order_id: linkTo, relation: 'DUPLICATE' }) }); alert('Vinculado como duplicado'); }}>Es duplicado</button>
        <div className="small muted">ID interno de este pedido: <code>{detail.order.id}</code></div></>}
    </div>}
  </>);
}

export function Profitability() {
  const { filters } = useApp();
  const comp = useFetch<any>(`/composition${qs(filters)}`);
  const fc = useFetch<any>(`/forecast${qs(filters)}`);
  const [line, setLine] = useState<string | null>(null);
  const c = comp.data;
  return (<>
    <h2>Rentabilidad</h2>
    <FilterBar exportName="daily_pnl" />
    <Loading error={comp.error} loading={comp.loading && !c} />
    {c && <div className="row">
      <div className="card" style={{ flex: '1 1 460px' }}>
        <h3>Composición de la utilidad de contribución</h3>
        <table><tbody>
          {c.lines.map((l: any) => <tr key={l.label} onClick={() => setLine(l.label)} style={{ cursor: l.records ? 'pointer' : undefined }}>
            <td>{l.label}{l.records ? <span className="small muted"> · ver registros</span> : null}</td><td className="num">{l.amount === null ? 'DESCONOCIDO' : fmt(l.amount, 'money')}</td></tr>)}
          <tr><td><b>= Suma de líneas</b></td><td className="num"><b>{fmt(c.sum_of_lines, 'money')}</b></td></tr>
          <tr><td>Utilidad de contribución reportada</td><td className="num">{c.value === null ? 'N/D (incompleta)' : fmt(c.value, 'money')}</td></tr>
          <tr><td>Diferencia no conciliada</td><td className="num">{fmt(c.unreconciled_difference, 'money')}</td></tr>
        </tbody></table>
        <div className="small muted">Las diferencias nunca se ajustan automáticamente a "otros". Publicidad = gasto Meta del periodo (incluye no asignado {fmt(c.ad_spend.unallocated, 'money')}).</div>
        <Warnings items={c.warnings} />
      </div>
      <div className="card" style={{ flex: '1 1 380px' }}>
        <h3>Registros: {line ?? 'seleccione una línea'}</h3>
        {line && <table><thead><tr><th>Venta (refs)</th><th className="num">Monto</th></tr></thead><tbody>
          {(c.lines.find((l: any) => l.label === line)?.records ?? []).map((r: any) => <tr key={r.sale_id}><td className="small">{(r.refs ?? []).join(', ')}</td><td className="num">{fmt(r.amount, 'money')}</td></tr>)}
        </tbody></table>}
        {line && <div className="small muted">Top 50 por monto absoluto. Exporte "pedidos" para el detalle completo.</div>}
      </div>
    </div>}
    <h3 className="section">Rentabilidad esperada de cohortes abiertas</h3>
    <Loading error={fc.error} loading={fc.loading && !fc.data} />
    {fc.data && <div className="card">
      <div className="grid">
        <div><div className="muted small">Ventas abiertas</div><b>{fc.data.open_sales}</b></div>
        <div><div className="muted small">Ingreso esperado</div><b>{fmt(fc.data.expected_revenue, 'money')}</b></div>
        <div><div className="muted small">Costos ya incurridos</div><b>{fmt(fc.data.actual_costs_incurred, 'money')}</b></div>
        <div><div className="muted small">Costos restantes esperados</div><b>{fmt(fc.data.expected_remaining_costs, 'money')}</b></div>
        <div><div className="muted small">Contribución esperada (antes de ads)</div><b>{fmt(fc.data.expected_contribution_before_ads, 'money')}</b></div>
      </div>
      <div className="small muted" style={{ marginTop: 8 }}>{fc.data.note}</div>
      <div className="small">Bases de probabilidad usadas: {Object.entries(fc.data.detail.reduce((a: any, d: any) => { a[`${d.basis} (n=${d.sample})`] = (a[`${d.basis} (n=${d.sample})`] ?? 0) + 1; return a; }, {})).map(([k, v]) => `${k}: ${v}`).join(' · ')}</div>
    </div>}
  </>);
}
