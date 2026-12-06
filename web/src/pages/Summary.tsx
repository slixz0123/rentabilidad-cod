import React from 'react';
import { FilterBar, Loading, Metric, qs, useApp, useFetch, Warnings, fmt } from '../ui';

const GROUPS: [string, string[]][] = [
  ['Publicidad', ['spend', 'meta_conversations', 'real_conversations', 'cost_per_meta_conversation', 'cost_per_real_conversation', 'unallocated_spend']],
  ['Pedidos (ventas únicas)', ['orders_generated', 'orders_confirmed', 'orders_dispatched', 'orders_delivered', 'open_orders', 'returns', 'redeliveries']],
  ['Logística', ['delivery_rate_dispatched', 'delivery_rate_closed', 'open_rate', 'return_rate', 'reattempt_rate']],
  ['Ingresos (proyectado ≠ entregado ≠ cobrado ≠ liquidado)', ['revenue_projected', 'revenue_delivered', 'revenue_collected', 'revenue_settled']],
  ['Eficiencia', ['cpa_generated', 'cpa_confirmed', 'cpa_dispatched', 'cpa_delivered', 'roas_meta', 'roas_delivered', 'roas_collected', 'roas_settled']],
  ['Rentabilidad', ['contribution_profit', 'contribution_margin', 'net_operating_profit']],
  ['Conversión', ['conversation_to_order', 'order_confirmation_rate', 'dispatch_rate', 'conversation_to_delivery']],
  ['Creativos de video (fórmulas internas)', ['hook_rate', 'hold_rate', 'hub_rate']],
];

export default function Summary() {
  const { filters, me } = useApp();
  const { data, error, loading } = useFetch<any>(`/summary${qs(filters)}`, []);
  const lastSync = me?.integrations.map((i) => `${i.provider}: ${i.last_success_at ? new Date(i.last_success_at).toLocaleString('es-EC') : i.adapter_kind === 'DEMO_FIXTURES' ? 'DEMO' : 'nunca'}`).join(' · ');
  const cohortLbl: any = { created: 'creación del pedido', confirmed: 'confirmación', dispatched: 'despacho', delivered: 'entrega' };
  return (
    <>
      <h2>Resumen ejecutivo</h2>
      <FilterBar exportName="summary" />
      <Loading error={error} loading={loading && !data} />
      {data && <>
        <div className="notice info">Cohorte seleccionada: <b>fecha de {cohortLbl[data.filter.cohort]}</b> ({data.filter.from} → {data.filter.to}, {data.timezone}). Gasto Meta por fecha del día de la cuenta publicitaria. Base de ingreso realizado: <b>{data.filter.basis}</b>.</div>
        {!data.adSpend.reconciliation.ok && <div className="notice crit">Diferencia de conciliación de gasto: {data.adSpend.reconciliation.difference}</div>}
        <Warnings items={data.warnings} />
        {GROUPS.map(([title, keys]) => (
          <div key={title}>
            <h3 className="section">{title}</h3>
            <div className="grid">
              {keys.map((k) => { const m = data.metrics.find((x: any) => x.key === k); return m ? <Metric key={k} m={m} currency={data.currency} lastSync={lastSync}
                onClick={k === 'contribution_profit' ? () => { location.hash = '#/rentabilidad'; } : undefined} /> : null; })}
            </div>
          </div>
        ))}
        <h3 className="section">Conciliación de gasto publicitario</h3>
        <div className="card small">Gasto Meta {fmt(data.adSpend.total, 'money')} = Asignado {fmt(data.adSpend.allocated, 'money')} + No asignado {fmt(data.adSpend.unallocated, 'money')} → {data.adSpend.reconciliation.ok ? '✓ cuadra' : `✕ diferencia ${data.adSpend.reconciliation.difference}`}</div>
      </>}
    </>
  );
}
