import React, { useEffect, useState } from 'react';
import { api, getKey, setKey, STATIC_DEMO } from './api';
import { Ctx, presetRange, SyncBar, type Filters, type Me } from './ui';
import Summary from './pages/Summary';
import { Campaigns, Funnel, Logistics, Products, Profitability } from './pages/Analytics';
import { Alerts, Calculator, Imports, Integrations, Mappings, Quality, Settings, Settlements } from './pages/Ops';

const ROUTES: [string, string, React.FC][] = [
  ['resumen', 'Resumen', Summary], ['productos', 'Productos', Products], ['campanas', 'Campañas', Campaigns], ['embudo', 'Embudo', Funnel],
  ['logistica', 'Logística', Logistics], ['rentabilidad', 'Rentabilidad', Profitability], ['liquidaciones', 'Liquidaciones', Settlements],
  ['calculadora', 'Calculadora', Calculator], ['alertas', 'Alertas', Alerts], ['calidad', 'Calidad de datos', Quality], ['mapeos', 'Mapeos pendientes', Mappings],
  ['importaciones', 'Importaciones', Imports], ['integraciones', 'Integraciones', Integrations], ['configuracion', 'Configuración', Settings],
];

function Login({ onDone }: { onDone: () => void }) {
  const [k, setK] = useState('');
  const [err, setErr] = useState('');
  return <div className="login card">
    <h2>Rentabilidad COD</h2>
    <p className="small muted">Ingrese su API key de usuario de la aplicación (creada con <code>npm run admin create-user</code>). Nunca ingrese aquí tokens de Meta, Dropi o eFlow: esos viven solo en el servidor.</p>
    <input type="password" value={k} onChange={(e) => setK(e.target.value)} style={{ width: '100%' }} placeholder="API key" />
    <button className="primary" style={{ marginTop: 8 }} onClick={async () => { setKey(k); try { await api('/me'); onDone(); } catch (e: any) { setErr(e.message); setKey(''); } }}>Entrar</button>
    {err && <div className="notice crit">{err}</div>}
  </div>;
}

export default function App() {
  const [route, setRoute] = useState(location.hash.replace('#/', '') || 'resumen');
  const [me, setMe] = useState<Me | null>(null);
  const [filters, setFilters] = useState<Filters>(() => ({ ...presetRange('30d', 'America/Guayaquil'), cohort: 'created', basis: 'settled', estimated: false, preset: '30d' }));
  const [authed, setAuthed] = useState(!!getKey());
  useEffect(() => { const h = () => setRoute(location.hash.replace('#/', '') || 'resumen'); addEventListener('hashchange', h); return () => removeEventListener('hashchange', h); }, []);
  useEffect(() => { if (authed) api<Me>('/me').then((m) => { setMe(m); setFilters((f) => ({ ...f, ...presetRange(f.preset, m.business.timezone) })); }).catch(() => setAuthed(false)); }, [authed]);
  if (!authed || route === 'login') return <Login onDone={() => { setAuthed(true); location.hash = '#/resumen'; }} />;
  const Page = (ROUTES.find((r) => r[0] === route) ?? ROUTES[0])[2];
  return (
    <Ctx.Provider value={{ me, filters, setFilters }}>
      {me?.is_demo && <div className="demo-banner" role="status">DEMO DATA — datos ficticios de demostración. No representan ninguna cuenta real.{STATIC_DEMO ? ' Vista previa estática: solo lectura, sin conexiones ni acciones.' : ''}</div>}
      <div className="layout">
        <nav className="side" aria-label="Navegación">
          <h1>Rentabilidad COD</h1>
          {ROUTES.map(([k, l]) => <a key={k} href={`#/${k}`} className={route === k ? 'active' : ''}>{l}</a>)}
          <div className="small muted" style={{ padding: 10 }}>{me?.business.name}<br />{me?.user.email} · {me?.user.role}<br />
            {!STATIC_DEMO && <a href="#/login" onClick={() => { setKey(''); setAuthed(false); }}>Salir</a>}</div>
        </nav>
        <main>{me && <><SyncBar /><Page /></>}</main>
      </div>
    </Ctx.Provider>
  );
}
