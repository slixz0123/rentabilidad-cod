import React, { useMemo, useState } from 'react';
import { api, download } from '../api';
import { FilterBar, Loading, qs, useApp, useFetch, fmt, Status, integrationStatus, Warnings } from '../ui';
import { DEFAULT_SCENARIO, runScenario, sensitivityGrid, type ScenarioInput } from '@shared/calculator';

const run = async (fn: () => Promise<any>, ok?: string) => { try { const r = await fn(); if (ok) alert(ok); return r; } catch (e: any) { alert(`Error: ${e.message}`); } };

// ------------------------------------------------------------ Liquidaciones
export function Settlements() {
  const { filters } = useApp();
  const { data, error, loading } = useFetch<any>(`/settlements${qs(filters)}`);
  return (<>
    <h2>Liquidaciones COD</h2>
    <FilterBar show={{}} exportName="settlements" />
    <div className="notice info">Entregado ≠ liquidado. Cargue el reporte de Wallet/liquidaciones en <a href="#/importaciones">Importaciones</a> si no existe API autorizada.</div>
    <Loading error={error} loading={loading && !data} />
    {data && <>
      <div className="grid">
        <div className="card"><div className="small muted">Liquidado bruto (periodo)</div><b>{fmt(data.totals.settled_gross, 'money')}</b></div>
        <div className="card"><div className="small muted">Comisiones</div><b>{fmt(data.totals.fees, 'money')}</b></div>
        <div className="card"><div className="small muted">Neto recibido</div><b>{fmt(data.totals.net, 'money')}</b></div>
        <div className="card"><div className="small muted">Movimientos sin pedido conciliado</div><b>{data.totals.unlinked}</b></div>
      </div>
      <h3 className="section">Conciliación de entregados en el periodo</h3>
      <div className="card small">COD esperado de entregados {fmt(data.reconciliation.delivered_expected, 'money')} · cobrado {fmt(data.reconciliation.collected, 'money')} · liquidado {fmt(data.reconciliation.settled, 'money')} · pendiente {fmt(data.reconciliation.delivered_expected - data.reconciliation.settled, 'money')} · liquidaciones con monto distinto al COD: {data.reconciliation.amount_mismatches}</div>
      <h3 className="section">Entregados sin liquidación ({data.delivered_without_settlement.length})</h3>
      <div className="tablewrap" style={{ maxHeight: 300 }}><table><thead><tr><th>Pedido</th><th>Entregado</th><th>Transportadora</th><th className="num">COD</th></tr></thead>
        <tbody>{data.delivered_without_settlement.map((r: any) => <tr key={r.root_order_id}><td>{r.refs}</td><td>{new Date(r.delivered_at).toLocaleDateString('es-EC')}</td><td>{r.carrier}</td><td className="num">{fmt(r.cod_amount, 'money')}</td></tr>)}</tbody></table></div>
      <h3 className="section">Movimientos</h3>
      <div className="tablewrap"><table><thead><tr><th>Fecha</th><th>Tipo</th><th>Pedido</th><th>Lote</th><th className="num">Bruto</th><th className="num">Fee</th><th className="num">Neto</th><th>Referencia</th></tr></thead>
        <tbody>{data.rows.map((r: any) => <tr key={r.id}><td>{new Date(r.settled_at).toLocaleDateString('es-EC')}</td><td>{r.movement_type}</td><td>{r.order_refs ?? <Status kind="critical" label={`sin conciliar (${r.external_order_ref ?? '—'})`} />}</td>
          <td>{r.settlement_batch}</td><td className="num">{fmt(r.amount_gross, 'money')}</td><td className="num">{fmt(r.fees, 'money')}</td><td className="num">{fmt(r.amount_net, 'money')}</td><td className="small">{r.source_reference}</td></tr>)}</tbody></table></div>
    </>}
  </>);
}

// ------------------------------------------------------------ Importaciones
export function Imports() {
  const { data, reload } = useFetch<any>('/imports');
  const [kind, setKind] = useState('SETTLEMENTS');
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<any>(null);
  const [mapping, setMapping] = useState<Record<string, string | null> | null>(null);
  const doPreview = async (map: any = null) => {
    if (!file) return;
    const fd = new FormData(); fd.append('kind', kind); if (map) fd.append('mapping', JSON.stringify(map)); fd.append('file', file);
    const p = await run(() => api('/imports/preview', { method: 'POST', body: fd }));
    if (p) { setPreview(p); setMapping(p.mapping); }
  };
  return (<>
    <h2>Importaciones CSV / XLSX</h2>
    <div className="card">
      <div className="row">
        <label>Tipo <select value={kind} onChange={(e) => { setKind(e.target.value); setPreview(null); }}>{data && Object.entries(data.kinds).map(([k, v]: any) => <option key={k} value={k}>{v.label}</option>)}</select></label>
        <input type="file" accept=".csv,.xlsx" onChange={(e) => { setFile(e.target.files?.[0] ?? null); setPreview(null); }} />
        <button className="primary" disabled={!file} onClick={() => doPreview()}>Vista previa</button>
      </div>
      {data && <div className="small muted" style={{ marginTop: 6 }}>Campos: {data.kinds[kind].fields.map((f: any) => `${f.key}${f.required ? '*' : ''}${f.help ? ` (${f.help})` : ''}`).join(', ')}. Fechas sin zona horaria se interpretan en la zona del negocio.</div>}
    </div>
    {preview && mapping && <div className="card" style={{ marginTop: 12 }}>
      <h3>Mapeo de columnas</h3>
      <div className="grid">{preview.fields.map((f: any) => <label key={f.key} className="small">{f.key}{f.required ? ' *' : ''}<br />
        <select value={mapping[f.key] ?? ''} onChange={(e) => setMapping({ ...mapping, [f.key]: e.target.value || null })}><option value="">— no mapear —</option>{preview.headers.map((h: string) => <option key={h} value={h}>{h}</option>)}</select></label>)}</div>
      <button onClick={() => doPreview(mapping)} style={{ marginTop: 8 }}>Re-validar con este mapeo</button>
      <p>Filas: {preview.rows_total} · OK {preview.ok} · duplicadas en archivo {preview.duplicates_in_file} · con error {preview.errors}</p>
      {preview.file_already_committed && <div className="notice crit">Este archivo ya fue importado ({new Date(preview.file_already_committed.at).toLocaleString('es-EC')}). Confirmar será rechazado.</div>}
      <div className="tablewrap" style={{ maxHeight: 300 }}><table><thead><tr><th>Línea</th><th>Estado</th><th>Registro</th><th>Errores</th></tr></thead>
        <tbody>{preview.preview.map((r: any) => <tr key={r.line}><td>{r.line}</td><td>{r.status === 'OK' ? <Status kind="good" label="OK" /> : r.status === 'ERROR' ? <Status kind="critical" label="Error" /> : <Status kind="warning" label="Duplicada" />}</td>
          <td className="small"><code>{JSON.stringify(r.record)}</code></td><td className="small">{r.errors.join('; ')}</td></tr>)}</tbody></table></div>
      <button className="primary" style={{ marginTop: 8 }} disabled={!preview.ok} onClick={async () => {
        const r = await run(() => api(`/imports/${preview.batch_id}/commit`, { method: 'POST' }));
        if (r) { alert(`Importado: ${r.created} nuevos · ${r.duplicate} ya existían · ${r.orphan} sin pedido conciliable · ${r.failed} fallidos`); setPreview(null); reload(); }
      }}>Confirmar importación ({preview.ok} filas)</button>
    </div>}
    <h3 className="section">Historial</h3>
    {data && <div className="tablewrap"><table><thead><tr><th>Fecha</th><th>Tipo</th><th>Archivo</th><th>Estado</th><th className="num">Filas</th><th className="num">OK</th><th className="num">Dup.</th><th className="num">Errores</th><th>Usuario</th></tr></thead>
      <tbody>{data.history.map((h: any) => <tr key={h.id}><td>{new Date(h.created_at).toLocaleString('es-EC')}</td><td>{h.kind}</td><td>{h.filename}</td><td>{h.status}</td><td className="num">{h.rows_total}</td><td className="num">{h.rows_ok}</td><td className="num">{h.rows_duplicate}</td><td className="num">{h.rows_error}</td><td>{h.created_by}</td></tr>)}</tbody></table></div>}
  </>);
}

// ------------------------------------------------------------ Alertas
export function Alerts() {
  const { data, reload, error } = useFetch<any>('/alerts');
  const sev = (s: string) => (s === 'CRITICAL' ? 'critical' : s === 'WARNING' ? 'warning' : 'neutral') as any;
  return (<>
    <h2>Alertas</h2>
    <button onClick={async () => { await run(() => api('/alerts/evaluate', { method: 'POST' })); reload(); }}>Evaluar ahora (últimos 7 días)</button>
    <Loading error={error} />
    {data && <>
      <h3 className="section">Abiertas ({data.open.length})</h3>
      {data.open.length === 0 && <div className="muted">Sin alertas abiertas.</div>}
      {data.open.map((a: any) => <div key={a.id} className={`notice ${a.severity === 'CRITICAL' ? 'crit' : ''}`}><Status kind={sev(a.severity)} label={a.severity} /> {a.message} <span className="small muted">· {new Date(a.triggered_at).toLocaleString('es-EC')}</span></div>)}
      <h3 className="section">Reglas</h3>
      <table><thead><tr><th>Regla</th><th>Umbral</th><th>Activa</th><th></th></tr></thead><tbody>
        {data.rules.map((r: any) => <RuleRow key={r.id} r={r} onSaved={reload} />)}
      </tbody></table>
      <h3 className="section">Resueltas recientemente</h3>
      {data.recent_resolved.map((a: any) => <div key={a.id} className="small muted">✓ {a.message} — resuelta {new Date(a.resolved_at).toLocaleString('es-EC')}</div>)}
    </>}
  </>);
}
function RuleRow({ r, onSaved }: { r: any; onSaved: () => void }) {
  const [t, setT] = useState(String(r.threshold)); const [en, setEn] = useState(r.enabled);
  return <tr><td>{r.params?.label ?? r.rule_type}</td><td><input value={t} onChange={(e) => setT(e.target.value)} style={{ width: 90 }} /></td><td><input type="checkbox" checked={en} onChange={(e) => setEn(e.target.checked)} /></td>
    <td><button onClick={async () => { await run(() => api(`/alert-rules/${r.rule_type}`, { method: 'PUT', body: JSON.stringify({ threshold: Number(t), enabled: en }) }), 'Guardado'); onSaved(); }}>Guardar</button></td></tr>;
}

// ------------------------------------------------------------ Calidad de datos
export function Quality() {
  const { data, error, reload } = useFetch<any>('/quality');
  const [type, setType] = useState('');
  return (<>
    <h2>Calidad de datos</h2>
    <button onClick={async () => { await run(() => api('/quality/sweep', { method: 'POST' })); reload(); }}>Revisar ahora</button>{' '}
    <button onClick={() => download('/export/data_quality?format=xlsx')}>Exportar XLSX</button>
    <Loading error={error} />
    {data && <>
      <div className="grid" style={{ marginTop: 10 }}>
        <div className="card"><div className="small muted">Completitud (ventas sin issues)</div><div style={{ fontSize: 24, fontWeight: 700 }}>{fmt(data.completeness_pct, 'pct')}</div><div className="small muted">{data.sales_with_issues} de {data.sales_total} ventas con algún problema</div></div>
        {data.by_type.map((t: any) => <div key={t.issue_type} className="card" style={{ cursor: 'pointer' }} onClick={() => setType(type === t.issue_type ? '' : t.issue_type)}><div className="small muted">{t.issue_type}</div><b>{t.n}</b></div>)}
      </div>
      <div className="notice info">Resuelva SKUs y estados en <a href="#/mapeos">Mapeos pendientes</a>; costos faltantes en Configuración → productos; liquidaciones faltantes en Importaciones.</div>
      <div className="tablewrap"><table><thead><tr><th>Tipo</th><th>Entidad</th><th>Clave</th><th>Detalle</th><th>Detectado</th></tr></thead>
        <tbody>{data.issues.filter((i: any) => !type || i.issue_type === type).map((i: any) => <tr key={i.id}><td>{i.issue_type}</td><td>{i.entity_type}</td><td className="small"><code>{i.entity_key}</code></td><td className="small"><code>{JSON.stringify(i.details)}</code></td><td className="small">{new Date(i.detected_at).toLocaleString('es-EC')}</td></tr>)}</tbody></table></div>
    </>}
  </>);
}

// ------------------------------------------------------------ Mapeos
export function Mappings() {
  const pend = useFetch<any>('/mappings/pending');
  const prods = useFetch<any[]>('/products');
  const ads = useFetch<any[]>('/ads');
  const maps = useFetch<any[]>('/ad-product-mappings');
  const [sel, setSel] = useState<Record<string, string>>({});
  const [nm, setNm] = useState<any>({ allocation_method: 'deterministic_single_product', allocation_weight: 1, valid_from: new Date().toISOString().slice(0, 10) });
  return (<>
    <h2>Mapeos pendientes</h2>
    <div className="notice">La coincidencia por nombre es solo una <b>sugerencia</b>: nada se contabiliza hasta que alguien la apruebe.</div>
    <h3 className="section">Productos externos sin mapear</h3>
    {pend.data && <div className="tablewrap"><table><thead><tr><th>Origen</th><th>ID externo</th><th>SKU / nombre externo</th><th>Sugerencia</th><th className="num">Confianza</th><th className="num">Ítems afectados</th><th>Producto</th><th></th></tr></thead>
      <tbody>{pend.data.skus.map((s: any) => <tr key={s.id}><td>{s.source_system}</td><td className="small">{s.external_id}</td><td>{s.external_sku ?? ''} {s.external_name ?? ''}</td><td>{s.suggested_name ?? '—'}</td><td className="num">{s.confidence ? fmt(s.confidence * 100, 'pct') : '—'}</td><td className="num">{s.affected_items}</td>
        <td><select value={sel[s.id] ?? s.suggested_product_id ?? ''} onChange={(e) => setSel({ ...sel, [s.id]: e.target.value })}><option value="">—</option>{(prods.data ?? []).map((p) => <option key={p.id} value={p.id}>{p.sku} · {p.name}</option>)}</select></td>
        <td><button className="primary" onClick={async () => { await run(() => api(`/mappings/sku/${s.id}/approve`, { method: 'POST', body: JSON.stringify({ product_id: sel[s.id] ?? s.suggested_product_id }) })); pend.reload(); }}>Aprobar</button>{' '}
          <button onClick={async () => { await run(() => api(`/mappings/sku/${s.id}/reject`, { method: 'POST' })); pend.reload(); }}>Rechazar</button></td></tr>)}
        {pend.data.skus.length === 0 && <tr><td colSpan={8} className="muted">Sin pendientes.</td></tr>}</tbody></table></div>}
    <h3 className="section">Estados logísticos sin mapear</h3>
    {pend.data && <table><thead><tr><th>Origen</th><th>Estado original</th><th className="num">Eventos</th><th>Estado normalizado</th><th></th></tr></thead>
      <tbody>{pend.data.statuses.map((s: any) => { const k = `${s.source_system}:${s.source_status}`; return <tr key={k}><td>{s.source_system}</td><td>{s.source_status}</td><td className="num">{s.events}</td>
        <td><select value={sel[k] ?? ''} onChange={(e) => setSel({ ...sel, [k]: e.target.value })}><option value="">—</option>{pend.data.normalized_statuses.map((n: string) => <option key={n}>{n}</option>)}</select></td>
        <td><button className="primary" disabled={!sel[k]} onClick={async () => { const r = await run(() => api('/status-mappings', { method: 'PUT', body: JSON.stringify({ source_system: s.source_system, source_status: s.source_status, normalized_status: sel[k] }) })); if (r) alert(`${r.orders_recomputed} pedidos recalculados`); pend.reload(); }}>Guardar</button></td></tr>; })}
        {pend.data.statuses.length === 0 && <tr><td colSpan={5} className="muted">Todos los estados recibidos están mapeados.</td></tr>}</tbody></table>}
    <details><summary className="small">Ver tabla de estados mapeados ({pend.data?.status_mappings.length ?? 0})</summary>
      <table><tbody>{pend.data?.status_mappings.map((m: any) => <tr key={m.source_system + m.source_status}><td>{m.source_system}</td><td>{m.source_status}</td><td>{m.normalized_status}</td></tr>)}</tbody></table></details>

    <h3 className="section">Asignación de gasto: anuncio/campaña → producto</h3>
    <div className="card">
      <div className="row small">
        <label>Anuncio <select value={nm.ad_id ?? ''} onChange={(e) => setNm({ ...nm, ad_id: e.target.value || null })}><option value="">— (usar campaña) —</option>{(ads.data ?? []).map((a) => <option key={a.id} value={a.id}>{a.campaign_name} › {a.name} {a.mappings ? '' : '⚠ sin mapeo'}</option>)}</select></label>
        <label>o Campaña <select value={nm.campaign_id ?? ''} onChange={(e) => setNm({ ...nm, campaign_id: e.target.value || null })}><option value="">—</option>{[...new Map((ads.data ?? []).map((a) => [a.campaign_id, a.campaign_name])).entries()].map(([id, n]) => <option key={id} value={id}>{n}</option>)}</select></label>
        <label>Producto <select value={nm.product_id ?? ''} onChange={(e) => setNm({ ...nm, product_id: e.target.value || null })}><option value="">—</option>{(prods.data ?? []).map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select></label>
        <label>Método <select value={nm.allocation_method} onChange={(e) => setNm({ ...nm, allocation_method: e.target.value })}>{['deterministic_single_product', 'eflow_attributed_product', 'landing_page_sku', 'utm_or_referral', 'manual_mapping', 'proportional_orders', 'proportional_revenue', 'unallocated'].map((m) => <option key={m}>{m}</option>)}</select></label>
        <label>Peso <input type="number" step="0.05" min="0" max="1" value={nm.allocation_weight} onChange={(e) => setNm({ ...nm, allocation_weight: Number(e.target.value) })} style={{ width: 70 }} /></label>
        <label>Desde <input type="date" value={nm.valid_from} onChange={(e) => setNm({ ...nm, valid_from: e.target.value })} /></label>
        <button className="primary" onClick={async () => { await run(() => api('/ad-product-mappings', { method: 'POST', body: JSON.stringify(nm) }), 'Mapeo creado'); maps.reload(); ads.reload(); }}>Crear</button>
      </div>
      <div className="small muted">Preferir métodos determinísticos. Los proporcionales reparten según pedidos/ingresos atribuidos al anuncio; sin pedidos, el gasto queda sin asignar (nunca se oculta).</div>
    </div>
    <div className="tablewrap" style={{ marginTop: 8 }}><table><thead><tr><th>Anuncio / campaña</th><th>Producto</th><th>Método</th><th className="num">Peso</th><th>Vigencia</th><th>Revisado por</th><th></th></tr></thead>
      <tbody>{(maps.data ?? []).map((m) => <tr key={m.id}><td>{m.ad_name ?? `Campaña: ${m.campaign_name}`}</td><td>{m.product_name ?? '—'}</td><td>{m.allocation_method}</td><td className="num">{m.allocation_weight ?? '—'}</td><td>{m.valid_from} → {m.valid_to ?? '∞'}</td><td>{m.reviewed_by}</td>
        <td>{!m.valid_to && <button onClick={async () => { const d = prompt('Cerrar vigencia en fecha (AAAA-MM-DD)', new Date().toISOString().slice(0, 10)); if (d) { await run(() => api(`/ad-product-mappings/${m.id}/close`, { method: 'POST', body: JSON.stringify({ valid_to: d }) })); maps.reload(); } }}>Cerrar</button>}</td></tr>)}</tbody></table></div>
  </>);
}

// ------------------------------------------------------------ Integraciones
const EFLOW_QUESTIONS = [
  ['api_official', '¿eFlow ofrece una API oficial para tu cuenta?'], ['api_private_docs', '¿Existe documentación de API privada? (URL o referencia)'],
  ['webhooks', '¿Puede generar webhooks cuando se crea o actualiza un pedido?'], ['conversation_id', '¿Puede devolver conversation_id?'],
  ['meta_ids', '¿Puede devolver Meta campaign_id / adset_id / ad_id?'], ['referral', '¿Conserva el referral / ad source de WhatsApp?'],
  ['def_generated', '¿Cómo define "pedido generado"?'], ['def_confirmed', '¿Cómo define "confirmado"?'],
  ['product_id', '¿Cuál es el ID estable del producto/SKU?'], ['exports', '¿Permite exportar todos los pedidos y conversaciones?'],
  ['auth', 'Método de autenticación (OAuth / API key) y scopes disponibles'], ['timestamps', 'Timestamps disponibles y zona horaria'],
];

export function Integrations() {
  const { data, reload, error } = useFetch<any>('/integrations');
  const { me } = useApp();
  const [edit, setEdit] = useState<{ provider: string; text: string } | null>(null);
  const get = (p: string) => data?.integrations.find((i: any) => i.provider === p);
  const eflow = get('EFLOW');
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const TEMPLATES: Record<string, any> = {
    META: { adapter_kind: 'MetaInsightsAdapter', secret_ref: 'META_ACCESS_TOKEN', config: { ad_account_ids: ['<ID de cuenta publicitaria>'], attribution: { action_attribution_windows: ['7d_click', '1d_view'], action_report_time: 'mixed' },
      conversation_action_types: ['onsite_conversion.messaging_conversation_started_7d'], conversion_value_action_types: [], rolling_days: 7, initial_backfill_days: 30 } },
    DROPI: { adapter_kind: 'DropiConfiguredApiAdapter', secret_ref: 'DROPI_API_TOKEN', config: { reconcile_lookback_days: 45, webhook_secret_ref: 'DROPI_WEBHOOK_SECRET', rest: { base_url: '<host oficial de tu país según documentación>', auth: { header_name: '<según documentación>', prefix: '' },
      endpoints: { orders: { path: '<ruta documentada>', data_path: '<ruta a la lista>', date_from_param: '', date_to_param: '', page_param: '', page_size_param: '', page_size: 100 } },
      field_map: { external_id: '', created_at: '', cod_amount: '', status: '', status_at: '', tracking: '', carrier: '', phone: '', city: '', province: '', items_path: '', item_sku: '', item_name: '', item_qty: '', item_price: '', item_cost: '', shipping_cost: '' },
      webhook: { signature_header: '<si la documentación lo define>', token_param: 'token', event_id_path: '' }, verified_against_docs: false, docs_reference: '' } } },
    EFLOW: { adapter_kind: 'EflowCsvImportAdapter', secret_ref: null, config: {} },
  };
  return (<>
    <h2>Integraciones</h2>
    {me?.is_demo && <div className="notice">Ambiente DEMO: las integraciones muestran "DEMO_FIXTURES". No existe conexión real con Meta, Dropi ni eFlow en este ambiente.</div>}
    <Loading error={error} />
    {data && <>
      <div className="grid">{['META', 'DROPI', 'EFLOW'].map((p) => { const i = get(p); const [k, l] = integrationStatus(i?.status ?? 'DISCONNECTED'); return (
        <div key={p} className="card"><h3>{p}</h3>
          <Status kind={k} label={l} />
          <div className="small">Adaptador: <code>{i?.adapter_kind ?? '—'}</code></div>
          <div className="small">Credencial (backend): {i?.secret_ref ? <>{i.secret_ref} {i.secret_configured ? '✓ presente' : '✕ falta en servidor'}</> : '—'}</div>
          <div className="small">Último éxito: {i?.last_success_at ? new Date(i.last_success_at).toLocaleString('es-EC') : 'nunca'}</div>
          {i?.last_error && <div className="small" style={{ color: 'var(--critical)' }}>Error: {i.last_error}</div>}
          <div className="row" style={{ marginTop: 6 }}>
            <button onClick={() => setEdit({ provider: p, text: JSON.stringify(i ? { adapter_kind: i.adapter_kind, secret_ref: i.secret_ref, config: i.config } : TEMPLATES[p], null, 2) })}>Configurar</button>
            {i && <button onClick={async () => { const r = await run(() => api(`/integrations/${p}/test`, { method: 'POST' })); if (r) alert(JSON.stringify(r, null, 2)); reload(); }}>Probar</button>}
            {i && <button onClick={async () => { const r = await run(() => api(`/integrations/${p}/sync?inline=1`, { method: 'POST' })); if (r) alert(JSON.stringify(r, null, 2)); reload(); }}>Sincronizar ahora</button>}
          </div>
        </div>); })}</div>
      {edit && <div className="card" style={{ marginTop: 12 }}>
        <h3>Configuración {edit.provider} (sin secretos: solo el NOMBRE de la variable del servidor)</h3>
        {edit.provider === 'DROPI' && <div className="notice">No incluimos endpoints de Dropi: complete host, rutas, autenticación, paginación y campos según la documentación oficial disponible en SU cuenta/país y marque <code>verified_against_docs: true</code>. Sin eso, el conector no ejecuta llamadas. Alternativa: importaciones CSV/XLSX.</div>}
        {edit.provider === 'META' && <div className="notice info">Solo lectura con <code>ads_read</code> (System User recomendado). Versión de Graph API por variable <code>META_GRAPH_VERSION</code> o <code>graph_version</code>. Verifique en su cuenta los action types de conversación de mensajes.</div>}
        <textarea value={edit.text} onChange={(e) => setEdit({ ...edit, text: e.target.value })} rows={18} style={{ width: '100%', fontFamily: 'monospace', fontSize: 12 }} />
        <button className="primary" onClick={async () => { let body; try { body = JSON.parse(edit.text); } catch { return alert('JSON inválido'); } await run(() => api(`/integrations/${edit.provider}`, { method: 'PUT', body: JSON.stringify(body) }), 'Guardado'); setEdit(null); reload(); }}>Guardar</button>{' '}
        <button onClick={() => setEdit(null)}>Cancelar</button>
      </div>}
      <h3 className="section">Verificación de integración eFlow</h3>
      <div className="card">
        <div className="notice">Necesitamos confirmar el método oficial de extracción de eFlow IA. No se encontró documentación pública de API para terceros: no se inventan endpoints. Hasta confirmarlo, eFlow opera por importaciones (y webhooks si el proveedor los ofrece).</div>
        {EFLOW_QUESTIONS.map(([k, q]) => <label key={k} className="small" style={{ display: 'block', margin: '6px 0' }}>{q}<br />
          <input style={{ width: '100%' }} value={answers[k] ?? eflow?.verification?.[k] ?? ''} onChange={(e) => setAnswers({ ...answers, [k]: e.target.value })} /></label>)}
        <button className="primary" onClick={async () => { await run(() => api('/integrations/EFLOW/verification', { method: 'PUT', body: JSON.stringify({ ...(eflow?.verification ?? {}), ...answers }) }), 'Respuestas guardadas'); reload(); }}>Guardar respuestas</button>
        {eflow?.verification?.updated_at && <div className="small muted">Última actualización: {eflow.verification.updated_by} · {new Date(eflow.verification.updated_at).toLocaleString('es-EC')}</div>}
      </div>
      <h3 className="section">Ejecuciones de sincronización</h3>
      {data.dead_letter.length > 0 && <div className="notice crit">Dead-letter: {data.dead_letter.map((d: any) => `${d.queue}: ${d.n}`).join(' · ')}</div>}
      <div className="tablewrap" style={{ maxHeight: 320 }}><table><thead><tr><th>Inicio</th><th>Proveedor</th><th>Entidad</th><th>Estado</th><th className="num">Recibidos</th><th className="num">Creados</th><th className="num">Actualizados</th><th className="num">Fallidos</th><th>Error</th></tr></thead>
        <tbody>{data.runs.map((r: any) => <tr key={r.id}><td>{new Date(r.started_at).toLocaleString('es-EC')}</td><td>{r.provider}</td><td>{r.entity}</td><td>{r.status}</td><td className="num">{r.records_received}</td><td className="num">{r.records_created}</td><td className="num">{r.records_updated}</td><td className="num">{r.records_failed}</td><td className="small">{r.error}</td></tr>)}
          {data.runs.length === 0 && <tr><td colSpan={9} className="muted">Sin ejecuciones.</td></tr>}</tbody></table></div>
    </>}
  </>);
}

// ------------------------------------------------------------ Configuración
export function Settings() {
  const { data, reload } = useFetch<any>('/settings');
  const prods = useFetch<any[]>('/products');
  const fixed = useFetch<any[]>('/fixed-costs');
  const [s, setS] = useState<any>(null);
  const [np, setNp] = useState<any>({});
  const [fc, setFc] = useState<any>({});
  const cur = s ?? data;
  if (!cur) return <div className="muted">Cargando…</div>;
  const set = (k: string, v: any) => setS({ ...cur, settings: { ...cur.settings, [k]: v } });
  const hub = cur.settings.hub_rate_definition;
  return (<>
    <h2>Configuración</h2>
    <div className="card">
      <div className="grid">
        <label className="small">Nombre<br /><input value={cur.name} onChange={(e) => setS({ ...cur, name: e.target.value })} /></label>
        <label className="small">País<br /><input value={cur.country} onChange={(e) => setS({ ...cur, country: e.target.value })} /></label>
        <label className="small">Moneda<br /><input value={cur.currency} onChange={(e) => setS({ ...cur, currency: e.target.value })} /></label>
        <label className="small">Zona horaria<br /><input value={cur.timezone} onChange={(e) => setS({ ...cur, timezone: e.target.value })} /></label>
        <label className="small">Costo de producto se incurre<br /><select value={cur.settings.product_cost_incurred_on ?? 'incurred_on_dispatch'} onChange={(e) => set('product_cost_incurred_on', e.target.value)}>
          <option value="incurred_on_dispatch">al despachar</option><option value="incurred_on_delivery">al entregar</option><option value="incurred_on_supplier_charge">cuando el proveedor cobra (solo costos reales)</option></select></label>
        <label className="small">Política costo faltante<br /><select value={cur.settings.missing_cost_policy ?? 'null'} onChange={(e) => set('missing_cost_policy', e.target.value)}><option value="null">Utilidad N/D (recomendado)</option><option value="partial">Mostrar parcial etiquetada</option></select></label>
        <label className="small">Tasa de entrega manual (supuesto)<br /><input type="number" step="0.01" value={cur.settings.manual_delivery_rate ?? ''} onChange={(e) => set('manual_delivery_rate', e.target.value === '' ? null : Number(e.target.value))} /></label>
        <label className="small">Muestra mínima pronóstico<br /><input type="number" value={cur.settings.forecast_min_sample ?? 30} onChange={(e) => set('forecast_min_sample', Number(e.target.value))} /></label>
        <label className="small">Ventana atribución probabilística (h)<br /><input type="number" value={cur.settings.probabilistic_window_hours ?? 72} onChange={(e) => set('probabilistic_window_hours', Number(e.target.value))} /></label>
        <label className="small">Tolerancia conciliación (USD)<br /><input type="number" step="0.01" value={cur.settings.money_tolerance ?? 0.01} onChange={(e) => set('money_tolerance', Number(e.target.value))} /></label>
        <label className="small">Flete estimado ida / retorno / reentrega (si la fuente no reporta)<br />
          {['outbound', 'return', 'redelivery'].map((k) => <input key={k} type="number" step="0.01" placeholder={k} style={{ width: 70 }} value={cur.settings.shipping_estimates?.[k] ?? ''} onChange={(e) => set('shipping_estimates', { ...(cur.settings.shipping_estimates ?? {}), [k]: e.target.value === '' ? undefined : Number(e.target.value) })} />)}</label>
      </div>
      <h3 className="section">Hub rate (pendiente de definición)</h3>
      <div className="notice">"Hub rate" no es una métrica oficial de Meta en la documentación revisada. No se calcula ni se asume que sea hook rate hasta que el negocio la defina.</div>
      <label className="small">¿Qué significa "hub rate" para su negocio?<br /><input style={{ width: '100%' }} value={cur.settings.hub_rate_business_meaning ?? ''} onChange={(e) => set('hub_rate_business_meaning', e.target.value)} /></label>
      <div className="row small" style={{ marginTop: 6 }}>
        <label><input type="checkbox" checked={!!hub} onChange={(e) => set('hub_rate_definition', e.target.checked ? { numerator: 'video_3s_views', denominator: 'impressions', label: 'Hub rate (definido por el negocio)' } : null)} /> Definir fórmula</label>
        {hub && <>
          {(['numerator', 'denominator'] as const).map((k) => <label key={k}>{k === 'numerator' ? 'Numerador' : 'Denominador'} <select value={hub[k]} onChange={(e) => set('hub_rate_definition', { ...hub, [k]: e.target.value })}>{['video_3s_views', 'impressions', 'thruplays', 'video_plays', 'reach', 'clicks', 'inline_link_clicks'].map((f) => <option key={f}>{f}</option>)}</select></label>)}
          <label>Etiqueta <input value={hub.label} onChange={(e) => set('hub_rate_definition', { ...hub, label: e.target.value })} /></label></>}
      </div>
      <button className="primary" style={{ marginTop: 10 }} onClick={async () => { await run(() => api('/settings', { method: 'PUT', body: JSON.stringify({ name: cur.name, country: cur.country, currency: cur.currency, timezone: cur.timezone, settings: cur.settings }) }), 'Guardado'); setS(null); reload(); }}>Guardar configuración</button>
    </div>
    <h3 className="section">Productos y costos</h3>
    <div className="card">
      <div className="row small"><input placeholder="SKU" onChange={(e) => setNp({ ...np, sku: e.target.value })} /><input placeholder="Nombre" onChange={(e) => setNp({ ...np, name: e.target.value })} />
        <input placeholder="Costo unitario (vacío = desconocido)" type="number" step="0.01" onChange={(e) => setNp({ ...np, default_unit_cost: e.target.value === '' ? null : Number(e.target.value) })} />
        <button className="primary" onClick={async () => { await run(() => api('/products', { method: 'POST', body: JSON.stringify(np) }), 'Producto guardado; costos recalculados'); prods.reload(); }}>Guardar producto</button></div>
      <table><thead><tr><th>SKU</th><th>Nombre</th><th className="num">Costo unitario</th><th>Recuperable en devolución</th></tr></thead>
        <tbody>{(prods.data ?? []).map((p) => <tr key={p.id}><td>{p.sku}</td><td>{p.name}</td><td className="num">{p.default_unit_cost === null ? <Status kind="warning" label="desconocido" /> : fmt(p.default_unit_cost, 'money')}</td><td>{p.product_cost_recoverable_on_return ? 'Sí' : 'No'}</td></tr>)}</tbody></table>
    </div>
    <h3 className="section">Costos fijos</h3>
    <div className="card">
      <div className="row small"><input placeholder="Categoría" onChange={(e) => setFc({ ...fc, category: e.target.value })} /><input type="number" placeholder="Monto" onChange={(e) => setFc({ ...fc, amount: Number(e.target.value) })} />
        <input type="date" onChange={(e) => setFc({ ...fc, period_start: e.target.value })} /><input type="date" onChange={(e) => setFc({ ...fc, period_end: e.target.value })} />
        <button className="primary" onClick={async () => { await run(() => api('/fixed-costs', { method: 'POST', body: JSON.stringify(fc) }), 'Guardado'); fixed.reload(); }}>Agregar</button></div>
      <div className="small muted">La utilidad operativa solo se calcula cuando los costos fijos cubren el 100% del periodo consultado.</div>
      <table><tbody>{(fixed.data ?? []).map((f) => <tr key={f.id}><td>{f.category}</td><td className="num">{fmt(f.amount, 'money')}</td><td>{f.period_start} → {f.period_end}</td></tr>)}</tbody></table>
    </div>
  </>);
}

// ------------------------------------------------------------ Calculadora
const FIELDS: [keyof ScenarioInput, string, number, number, number][] = [
  ['price', 'Precio COD', 0, 200, 0.5], ['productCostSuccess', 'Costo producto (si entrega)', 0, 100, 0.5], ['productCostFailNet', 'Costo producto NO recuperado si falla', 0, 100, 0.5],
  ['shippingSuccess', 'Envío ida (éxito)', 0, 30, 0.25], ['failureLogisticsCost', 'Costo logístico si falla (ida+retorno)', 0, 40, 0.25], ['recoveriesOnFail', 'Recuperaciones si falla', 0, 40, 0.25],
  ['codFee', 'Fee COD si entrega', 0, 20, 0.1], ['taxesOnDelivery', 'Impuestos variables', 0, 20, 0.1], ['otherCostsSuccess', 'Otros costos variables', 0, 20, 0.1],
  ['deliveryRate', 'Tasa de entrega', 0, 1, 0.01], ['cpa', 'CPA por pedido generado', 0, 50, 0.25],
  ['redeliveryShareOfFailures', 'Tasa de reentrega (de fallidos)', 0, 1, 0.01], ['redeliverySuccess', 'Éxito de reentrega', 0, 1, 0.01], ['redeliveryCost', 'Costo reentrega', 0, 20, 0.25], ['redeliveryExtraFailCost', 'Costo extra si vuelve a fallar', 0, 20, 0.25],
];
export function Calculator() {
  const [i, setI] = useState<ScenarioInput>(DEFAULT_SCENARIO);
  const r = useMemo(() => runScenario(i), [i]);
  const rates = [0.4, 0.5, 0.6, 0.7, 0.8, 0.9]; const cpas = [4, 6, 8, 10, 12, 15, 20];
  const grid = useMemo(() => sensitivityGrid(i, rates, cpas), [i]);
  const maxAbs = Math.max(...grid.flatMap((g) => g.values.map(Math.abs)), 1);
  const cell = (v: number) => { const t = Math.min(Math.abs(v) / maxAbs, 1) * 0.85; return `color-mix(in srgb, ${v >= 0 ? 'var(--div-pos)' : 'var(--div-neg)'} ${Math.round(t * 100)}%, var(--div-mid))`; };
  return (<>
    <h2>Calculadora de escenarios</h2>
    <div className="row">
      <div className="card" style={{ flex: '1 1 380px' }}>
        {FIELDS.map(([k, l, min, max, step]) => <div key={k} style={{ display: 'grid', gridTemplateColumns: '1fr 140px 70px', gap: 8, alignItems: 'center', margin: '4px 0' }}>
          <label className="small" htmlFor={k}>{l}</label>
          <input id={k} type="range" min={min} max={max} step={step} value={i[k]} onChange={(e) => setI({ ...i, [k]: Number(e.target.value) })} />
          <input type="number" step={step} value={i[k]} onChange={(e) => setI({ ...i, [k]: Number(e.target.value) })} />
        </div>)}
        <button onClick={() => setI(DEFAULT_SCENARIO)}>Restablecer ejemplo</button>
      </div>
      <div className="card" style={{ flex: '1 1 360px' }}>
        <table><tbody>
          <tr><td>Resultado si entrega (antes de ads)</td><td className="num">{fmt(r.successProfitBeforeAds, 'money')}</td></tr>
          <tr><td>Resultado si falla (antes de ads)</td><td className="num">{fmt(r.failureResultBeforeAds, 'money')}</td></tr>
          <tr><td><b>Utilidad esperada por pedido generado</b></td><td className="num"><b>{fmt(r.expectedProfitPerOrder, 'money')}</b></td></tr>
          <tr><td>Por 100 pedidos</td><td className="num">{fmt(r.expectedProfitPer100, 'money')}</td></tr>
          <tr><td>CPA máximo break-even</td><td className="num">{fmt(r.breakEvenCpa, 'money')}</td></tr>
          <tr><td>Tasa de entrega break-even</td><td className="num">{r.breakEvenDeliveryRate === null ? 'Sin solución en 0–100 %' : fmt(r.breakEvenDeliveryRate * 100, 'pct')}</td></tr>
          <tr><td>ROAS esperado</td><td className="num">{fmt(r.expectedRoas, 'ratio')}</td></tr>
          <tr><td>Margen esperado</td><td className="num">{fmt(r.expectedMarginPct, 'pct')}</td></tr>
          <tr><td colSpan={2}><b>Reentrega</b> (no es venta nueva; no cambia el CPA original)</td></tr>
          <tr><td>Margen incremental si se rescata</td><td className="num">{fmt(r.redelivery.incrementalMargin, 'money')}</td></tr>
          <tr><td>EV de reentrega</td><td className="num">{fmt(r.redelivery.ev, 'money')} {r.redelivery.ev >= 0 ? '✓ conviene' : '✕ no conviene'}</td></tr>
          <tr><td>Probabilidad mínima de rescate</td><td className="num">{r.redelivery.minProbability === null ? 'N/D' : fmt(r.redelivery.minProbability * 100, 'pct')}</td></tr>
          <tr><td>Costo máximo de reentrega</td><td className="num">{fmt(r.redelivery.maxCost, 'money')}</td></tr>
        </tbody></table>
        <div className="small muted">Fórmula: r·(P − C − S − F) + (1−r)·(−C_fail − S_fail + recuperaciones) − CPA.</div>
      </div>
    </div>
    <h3 className="section">Sensibilidad: utilidad esperada por pedido (tasa de entrega × CPA)</h3>
    <div className="small muted">Azul = ganancia, rojo = pérdida, gris = punto de equilibrio. El valor está escrito en cada celda.</div>
    <table className="hm" style={{ maxWidth: 760 }}><thead><tr><th>Entrega \ CPA</th>{cpas.map((c) => <th key={c} className="num">{fmt(c, 'money')}</th>)}</tr></thead>
      <tbody>{grid.map((g) => <tr key={g.deliveryRate}><th>{fmt(g.deliveryRate * 100, 'pct')}</th>{g.values.map((v, j) => <td key={j} style={{ background: cell(v) }} title={`Entrega ${g.deliveryRate * 100}% · CPA ${cpas[j]} → ${v}`}>{fmt(v, 'money')}</td>)}</tr>)}</tbody></table>
  </>);
}
