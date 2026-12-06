// Fixtures DEMO realistas. Marcadas permanentemente como DEMO (business.environment='DEMO').
// Se niega a ejecutarse si APP_ENV no es demo. Usa la MISMA ingesta canónica que los datos reales.
import { pool, q, tx } from '../db/pool';
import { migrate } from '../db/migrate';
import { config } from '../config';
import { sha256 } from '../domain/util';
import { addAdjustment, getBiz, ingestAdInsight, ingestConversation, ingestLogisticsEvent, ingestOrder, ingestSettlement, findOrderByExternal } from '../domain/ingest';
import { createBusiness } from '../admin';
import { sweepQuality } from '../domain/quality';
import { evaluateAlerts } from '../analytics/alerts';
import { takeSnapshot } from '../analytics/snapshot';

function rng(seed: number) { return () => { seed |= 0; seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }

export const DEMO_STATUS_MAP: Record<string, string> = {
  PENDIENTE: 'PENDING_CONFIRMATION', CONFIRMADO: 'CONFIRMED', RECHAZADO: 'REJECTED', CANCELADO: 'CANCELLED_PRE_DISPATCH', 'GUIA GENERADA': 'DISPATCHED',
  'EN TRANSITO': 'IN_TRANSIT', 'EN REPARTO': 'DELIVERY_ATTEMPT', NOVEDAD: 'DELIVERY_EXCEPTION', REPROGRAMADO: 'RESCHEDULED', ENTREGADO: 'DELIVERED',
  'DEVOLUCION EN TRANSITO': 'RETURN_IN_TRANSIT', DEVUELTO: 'RETURNED', 'REENVIO PENDIENTE': 'REDELIVERY_PENDING',
};
// "EN BODEGA TRANSPORTADORA" queda deliberadamente SIN mapear para demostrar la detección de estados desconocidos.

export async function seedDemo(opts: { days?: number; now?: Date; quiet?: boolean } = {}) {
  if (!['demo', 'test'].includes(config.appEnv)) throw new Error('El seed DEMO solo puede ejecutarse con APP_ENV=demo (o test). Nunca en staging/producción.');
  const log = (...a: unknown[]) => { if (!opts.quiet) console.log(...a); };
  const now = opts.now ?? new Date();
  const days = opts.days ?? 35;
  const R = rng(42);
  const pick = <T,>(xs: T[]) => xs[Math.floor(R() * xs.length)];

  const bizId = await createBusiness('Tienda DEMO Ecuador');
  await q(pool, `UPDATE business SET settings = settings || $2::jsonb WHERE id=$1`, [bizId, JSON.stringify({ manual_delivery_rate: 0.65, demo: true })]);
  for (const [k, v] of Object.entries(DEMO_STATUS_MAP)) for (const src of ['DROPI', 'EFLOW'])
    await q(pool, 'INSERT INTO status_mapping VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING', [bizId, src, k, v]);
  for (const p of ['META', 'DROPI', 'EFLOW']) await q(pool, `INSERT INTO integration (business_id, provider, adapter_kind, status, config) VALUES ($1,$2,'DEMO_FIXTURES','DISCONNECTED','{"demo":true}')`, [bizId, p]);
  const keys = { owner: 'demo_owner_key', viewer: 'demo_viewer_key', logistics: 'demo_logistics_key' };
  await q(pool, `INSERT INTO app_user (business_id, email, role, api_key_hash) VALUES ($1,'owner@demo.local','OWNER',$2), ($1,'viewer@demo.local','VIEWER',$3), ($1,'logistica@demo.local','LOGISTICS',$4)`,
    [bizId, sha256(keys.owner), sha256(keys.viewer), sha256(keys.logistics)]);

  const products = [
    { sku: 'FAJA-01', name: 'Faja Moldeadora Reductora', cost: 9.5, price: 34.99 },
    { sku: 'MAS-02', name: 'Masajeador Cervical Eléctrico', cost: 11, price: 39.99 },
    { sku: 'LAMP-03', name: 'Lámpara Proyector Galaxia', cost: 7.2, price: 29.99 },
    { sku: 'ORG-04', name: 'Kit Organizador de Cocina', cost: null, price: 27.99 }, // sin costo: utilidad marcada como incompleta
  ];
  const pids: Record<string, string> = {};
  for (const p of products) {
    const r = await q<any>(pool, `INSERT INTO product (business_id, sku, name, default_unit_cost, cost_source) VALUES ($1,$2,$3,$4,'demo') RETURNING id`, [bizId, p.sku, p.name, p.cost]);
    pids[p.sku] = r[0].id;
  }
  const ads = [
    { ad: 'demo_ad_101', name: 'Faja - Video testimonio', adset: 'demo_as_11', cmp: 'demo_cmp_1', cmpName: 'CTWA | Faja | Mensajes', sku: 'FAJA-01', base: 32 },
    { ad: 'demo_ad_102', name: 'Faja - Antes/Después', adset: 'demo_as_11', cmp: 'demo_cmp_1', cmpName: 'CTWA | Faja | Mensajes', sku: 'FAJA-01', base: 18 },
    { ad: 'demo_ad_201', name: 'Masajeador - Demo uso', adset: 'demo_as_21', cmp: 'demo_cmp_2', cmpName: 'CTWA | Masajeador | Mensajes', sku: 'MAS-02', base: 26 },
    { ad: 'demo_ad_301', name: 'Lámpara - Ambiente', adset: 'demo_as_31', cmp: 'demo_cmp_3', cmpName: 'CTWA | Hogar | Multi-producto', sku: 'LAMP-03', base: 14 },
    { ad: 'demo_ad_302', name: 'Hogar - Carrusel multi-producto', adset: 'demo_as_31', cmp: 'demo_cmp_3', cmpName: 'CTWA | Hogar | Multi-producto', sku: null, base: 12 },
  ];
  const biz = await getBiz(pool, bizId);
  const attrCfg = { action_attribution_windows: ['7d_click', '1d_view'], demo: true };
  const dayStr = (d: Date) => new Intl.DateTimeFormat('en-CA', { timeZone: biz.timezone }).format(d);
  let orderSeq = 1000, convSeq = 1;
  const pendingSettlements: { ref: string; amount: number; at: Date }[] = [];

  for (let di = days; di >= 0; di--) {
    const day = new Date(now.getTime() - di * 86400e3);
    const date = dayStr(day);
    for (const a of ads) {
      const spend = Math.round(a.base * (0.75 + R() * 0.5) * 100) / 100 * (di === 0 ? 0.45 : 1);
      const impressions = Math.round(spend * (220 + R() * 80));
      const v3 = Math.round(impressions * (0.22 + R() * 0.12));
      const metaConv = Math.round(spend / (0.9 + R() * 0.6));
      await ingestAdInsight(pool, biz, {
        adAccountId: 'demo_act_001', accountTimezone: biz.timezone, currency: 'USD', date, campaignExternalId: a.cmp, campaignName: a.cmpName, adsetExternalId: a.adset, adsetName: `${a.cmpName} | AS`,
        adExternalId: a.ad, adName: a.name, attributionConfig: attrCfg, attributionConfigHash: 'demo-attr-7dc1dv', spend, impressions, reach: Math.round(impressions / 1.35), frequency: 1.35,
        clicks: Math.round(impressions * 0.018), inlineLinkClicks: Math.round(impressions * 0.012), video3s: v3, videoPlays: Math.round(v3 * 1.6), thruplays: Math.round(v3 * (0.18 + R() * 0.1)),
        metaConversations: metaConv, metaConversionValue: null, raw: { demo: true, a: a.ad, date, spend },
      });
      // Conversaciones reales (menos que las reportadas por Meta: no toda acción de Meta llega como conversación única)
      const realConv = Math.round(metaConv * (0.75 + R() * 0.15));
      for (let c = 0; c < realConv; c++) {
        const startedAt = new Date(day.getTime() - R() * 20 * 3600e3);
        if (startedAt > now) continue;
        const phone = `09${String(Math.floor(R() * 1e8)).padStart(8, '0')}`;
        const sku = a.sku ?? pick(['LAMP-03', 'ORG-04', 'ORG-04']);
        const convId = `demo_conv_${convSeq++}`;
        await ingestConversation(pool, biz, { source: 'EFLOW', externalId: convId, startedAt: startedAt.toISOString(), phone, adExternalId: R() < 0.92 ? a.ad : null, product: { sku } });
        if (R() > 0.34) continue; // ~34% de conversaciones generan pedido
        const created = new Date(startedAt.getTime() + (0.2 + R() * 3) * 3600e3);
        if (created > now) continue;
        const p = products.find((x) => x.sku === sku)!;
        const qty = R() < 0.12 ? 2 : 1;
        const cod = Math.round(p.price * qty * (qty > 1 ? 0.9 : 1) * 100) / 100;
        const eflowId = `EF-${orderSeq}`, dropiId = `DP-${orderSeq}`;
        orderSeq++;
        const city = pick(['Guayaquil', 'Quito', 'Cuenca', 'Machala', 'Manta', 'Ambato', 'Portoviejo', 'Loja']);
        const province = { Guayaquil: 'Guayas', Quito: 'Pichincha', Cuenca: 'Azuay', Machala: 'El Oro', Manta: 'Manabí', Ambato: 'Tungurahua', Portoviejo: 'Manabí', Loja: 'Loja' }[city]!;
        const carrier = pick(['Servientrega', 'Servientrega', 'Laar Courier', 'Tramaco']);
        await tx(async (db) => {
          const { orderId } = await ingestOrder(db, biz, {
            source: 'EFLOW', externalId: eflowId, createdAt: created.toISOString(), codAmount: cod, currency: 'USD', phone, city, province, conversationExternalId: convId, conversationSource: 'EFLOW',
            status: 'PENDIENTE', statusTime: created.toISOString(), aliases: [{ source: 'DROPI', externalId: dropiId }],
            items: [{ externalLineId: '1', product: { sku }, quantity: qty, unitPrice: cod / qty }], raw: { demo: true },
          });
          const ev = async (src: string, status: string, hoursAfter: number, tracking?: string) => {
            const t = new Date(created.getTime() + hoursAfter * 3600e3);
            if (t > now) return false;
            await ingestLogisticsEvent(db, biz, { orderId, source: src, sourceStatus: status, eventTime: t.toISOString(), trackingNumber: tracking ?? null, payload: { demo: true, status } });
            return true;
          };
          const r = R();
          if (r < 0.06) { await ev('EFLOW', 'RECHAZADO', 2); return; }
          if (r < 0.1) { await ev('EFLOW', 'CONFIRMADO', 1.5); await ev('DROPI', 'CANCELADO', 10); return; }
          if (!(await ev('EFLOW', 'CONFIRMADO', 1 + R()))) return;
          const guide = `${carrier.slice(0, 3).toUpperCase()}${orderSeq}${Math.floor(R() * 1000)}`;
          if (!(await ev('DROPI', 'GUIA GENERADA', 20 + R() * 10, guide))) return;
          // Dropi reporta costos reales de flete y producto (proveedor)
          await ingestOrder(db, biz, { source: 'DROPI', externalId: dropiId, createdAt: created.toISOString(), codAmount: cod, currency: 'USD', carrier, trackingNumber: guide,
            items: [{ externalLineId: '1', product: { sku }, quantity: qty, unitPrice: cod / qty, unitCost: p.cost }],
            costs: [{ type: 'OUTBOUND_SHIPPING', amount: carrier === 'Tramaco' ? 5.75 : 5.25, isActual: true, incurredAt: new Date(created.getTime() + 24 * 3600e3).toISOString(), reference: `${dropiId}:flete`, shipmentTracking: guide }] });
          if (R() < 0.04) await ev('DROPI', 'EN BODEGA TRANSPORTADORA', 30, guide);
          if (!(await ev('DROPI', 'EN TRANSITO', 40, guide))) return;
          const deliverP = carrier === 'Tramaco' ? 0.62 : 0.74;
          const tRep = 70 + R() * 20;
          if (!(await ev('DROPI', 'EN REPARTO', tRep, guide))) return;
          if (R() < deliverP) {
            if (await ev('DROPI', 'ENTREGADO', tRep + 2 + R() * 4, guide)) {
              const deliveredAt = new Date(created.getTime() + (tRep + 4) * 3600e3);
              if (R() < 0.9) pendingSettlements.push({ ref: dropiId, amount: cod, at: new Date(deliveredAt.getTime() + (4 + Math.floor(R() * 5)) * 86400e3) });
            }
            return;
          }
          await ev('DROPI', 'NOVEDAD', tRep + 3, guide);
          const branch = R();
          if (branch < 0.45) {
            // Reintento con la misma guía: mismo pedido, intento #2
            await ev('DROPI', 'REPROGRAMADO', tRep + 14, guide);
            if (!(await ev('DROPI', 'EN REPARTO', 118, guide))) return;
            if (R() < 0.55) {
              if (await ev('DROPI', 'ENTREGADO', 120, guide)) pendingSettlements.push({ ref: dropiId, amount: cod, at: new Date(created.getTime() + (9 + R() * 4) * 86400e3) });
              return;
            }
            await ev('DROPI', 'NOVEDAD', 122, guide);
          } else if (branch < 0.6) {
            // Reenvío con NUEVA guía: mismo pedido económico, envío #2 (no es venta nueva)
            const g2 = `${guide}-R`;
            await ev('DROPI', 'REENVIO PENDIENTE', 100, guide);
            if (!(await ev('DROPI', 'GUIA GENERADA', 110, g2))) return;
            await ingestOrder(db, biz, { source: 'DROPI', externalId: dropiId, createdAt: created.toISOString(), codAmount: cod, currency: 'USD', carrier, trackingNumber: g2, items: [],
              costs: [{ type: 'REDELIVERY_SHIPPING', amount: 4.5, isActual: true, incurredAt: new Date(created.getTime() + 110 * 3600e3).toISOString(), reference: `${dropiId}:reenvio`, shipmentTracking: g2 }] });
            await ev('DROPI', 'EN REPARTO', 150, g2);
            if (R() < 0.5) { if (await ev('DROPI', 'ENTREGADO', 152, g2)) pendingSettlements.push({ ref: dropiId, amount: cod, at: new Date(created.getTime() + 12 * 86400e3) }); return; }
            await ev('DROPI', 'NOVEDAD', 154, g2);
          }
          if (!(await ev('DROPI', 'DEVOLUCION EN TRANSITO', 170, guide))) return;
          if (await ev('DROPI', 'DEVUELTO', 230, guide)) {
            await ingestOrder(db, biz, { source: 'DROPI', externalId: dropiId, createdAt: created.toISOString(), codAmount: cod, currency: 'USD', items: [],
              costs: [{ type: 'RETURN_SHIPPING', amount: 4, isActual: true, incurredAt: new Date(created.getTime() + 230 * 3600e3).toISOString(), reference: `${dropiId}:retorno` }] });
          }
        });
      }
    }
  }
  log(`pedidos generados: ${orderSeq - 1000}`);

  // Liquidaciones COD (solo las ya ocurridas), comisión de recaudo 3%
  for (const s of pendingSettlements.filter((x) => x.at <= now)) {
    const fee = Math.round(s.amount * 0.03 * 100) / 100;
    await ingestSettlement(pool, biz, { orderExternalRef: s.ref, amountGross: s.amount, fees: fee, amountNet: s.amount - fee, settledAt: s.at.toISOString(), source: 'SETTLEMENT_IMPORT', batch: `CORTE-${dayStr(s.at)}`, reference: `demo-liq-${s.ref}` });
  }
  // Movimiento de Wallet sin pedido conciliable (debe aparecer como no conciliado)
  await ingestSettlement(pool, biz, { orderExternalRef: 'DP-999999', amountGross: 31.5, fees: 0.95, settledAt: new Date(now.getTime() - 3 * 86400e3).toISOString(), source: 'SETTLEMENT_IMPORT', reference: 'demo-liq-huerfana' });

  // Pedido duplicado accidental (mismo cliente, mismo producto): se vincula como DUPLICATE y no suma venta
  const dupSrc = await q<any>(pool, `SELECT o.id, x.external_id FROM orders o JOIN order_external_reference x ON x.order_id=o.id AND x.source_system='EFLOW' WHERE o.business_id=$1 ORDER BY o.created_at_source DESC OFFSET 40 LIMIT 1`, [bizId]);
  if (dupSrc[0]) {
    const o = await q<any>(pool, 'SELECT * FROM orders WHERE id=$1', [dupSrc[0].id]);
    await ingestOrder(pool, biz, { source: 'EFLOW', externalId: `${dupSrc[0].external_id}-DUP`, createdAt: new Date(new Date(o[0].created_at_source).getTime() + 600e3).toISOString(), codAmount: Number(o[0].cod_amount), currency: 'USD',
      status: 'PENDIENTE', relatedOrder: { source: 'EFLOW', externalId: dupSrc[0].external_id, relation: 'DUPLICATE' }, items: [{ externalLineId: '1', product: { sku: 'FAJA-01' }, quantity: 1, unitPrice: Number(o[0].cod_amount) }] });
  }
  // Reembolso posterior a un pedido entregado
  const refundTarget = await q<any>(pool, `SELECT o.id FROM orders o WHERE o.business_id=$1 AND o.delivered_at IS NOT NULL ORDER BY o.delivered_at LIMIT 1`, [bizId]);
  if (refundTarget[0]) await addAdjustment(pool, biz, { orderId: refundTarget[0].id, type: 'REFUND', amount: -15, effectiveAt: new Date(now.getTime() - 5 * 86400e3).toISOString(), source: 'manual', notes: 'Reembolso parcial por producto defectuoso (DEMO)', reference: 'demo-refund-1' });

  // Mapeos anuncio→producto: determinísticos para anuncios de un solo producto; el carrusel multi-producto queda SIN asignar a propósito.
  const adRows = await q<any>(pool, 'SELECT id, external_id FROM ad WHERE business_id=$1', [bizId]);
  const from = dayStr(new Date(now.getTime() - (days + 1) * 86400e3));
  for (const a of ads.filter((x) => x.sku)) {
    const adId = adRows.find((r) => r.external_id === a.ad).id;
    await q(pool, `INSERT INTO ad_product_mapping (business_id, ad_id, product_id, allocation_method, allocation_weight, valid_from, confidence, mapping_source, reviewed_by)
      VALUES ($1,$2,$3,'deterministic_single_product',1,$4,1,'demo','owner@demo.local')`, [bizId, adId, pids[a.sku!], from]);
  }
  // Costos fijos: solo el mes en curso (el periodo anterior queda sin cubrir => no se calcula utilidad operativa allí)
  const monthStart = dayStr(now).slice(0, 8) + '01';
  const monthEnd = new Date(Date.UTC(Number(monthStart.slice(0, 4)), Number(monthStart.slice(5, 7)), 0)).toISOString().slice(0, 10);
  for (const [cat, amt] of [['Plataformas SaaS (eFlow, etc.)', 120], ['Sueldo confirmadora', 450], ['Contabilidad', 80]] as const)
    await q(pool, `INSERT INTO fixed_cost (business_id, category, amount, currency, period_start, period_end, idempotency_key) VALUES ($1,$2,$3,'USD',$4,$5,$6)`, [bizId, cat, amt, monthStart, monthEnd, `demo:${cat}`]);

  await sweepQuality(pool, bizId);
  await takeSnapshot(pool, biz, dayStr(new Date(now.getTime() - 86400e3)));
  await evaluateAlerts(pool, await getBiz(pool, bizId), 7, now);
  log(`DEMO listo. business_id=${bizId}\nAPI keys DEMO (solo ambiente demo): OWNER=${keys.owner}  LOGISTICS=${keys.logistics}  VIEWER=${keys.viewer}`);
  return { bizId, keys };
}

if (require.main === module) {
  (async () => {
    await migrate();
    const exists = await q<any>(pool, `SELECT id FROM business WHERE environment='DEMO'`);
    if (exists.length && !process.argv.includes('--force')) { console.log('Ya existe un negocio DEMO. Use --force tras recrear la base para regenerar.'); await pool.end(); return; }
    await seedDemo();
    await pool.end();
  })().catch((e) => { console.error(e); process.exit(1); });
}
