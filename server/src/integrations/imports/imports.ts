// Importaciones CSV/XLSX con validación, vista previa, mapeo de columnas, idempotencia, detección de duplicados e historial.
import Papa from 'papaparse';
import ExcelJS from 'exceljs';
import type { Db } from '../../db/pool';
import { one, q, tx } from '../../db/pool';
import { sha256, normName, zonedToUtc } from '../../domain/util';
import {
  addAdjustment, audit, getBiz, ingestConversation, ingestOrder, ingestSettlement, ingestCollection, type Biz, type CanonicalOrder,
} from '../../domain/ingest';

type FieldType = 'string' | 'number' | 'datetime' | 'date';
interface FieldSpec { key: string; type: FieldType; required?: boolean; synonyms: string[]; help?: string }
interface KindSpec { label: string; fields: FieldSpec[]; dedupeKey: (r: Record<string, any>) => string; commit: (db: Db, biz: Biz, r: Record<string, any>, batchId: string) => Promise<'created' | 'duplicate' | 'orphan'> }

const F = (key: string, type: FieldType, synonyms: string[], required = false, help?: string): FieldSpec => ({ key, type, synonyms, required, help });

function orderFromRow(r: Record<string, any>, source: string, currency: string): CanonicalOrder {
  return {
    source, externalId: r.external_id, createdAt: r.created_at, codAmount: r.cod_amount, currency: r.currency ?? currency,
    status: r.status ?? null, statusTime: r.status_at ?? null, trackingNumber: r.tracking ?? null, carrier: r.carrier ?? null,
    phone: r.phone ?? null, city: r.city ?? null, province: r.province ?? null, conversationExternalId: r.conversation_id ?? null,
    attribution: r.ad_id || r.campaign_id ? { adExternalId: r.ad_id ?? null, campaignExternalId: r.campaign_id ?? null, method: `${source.toLowerCase()}_export_ad_id` } : null,
    relatedOrder: r.related_order_id ? { source, externalId: r.related_order_id, relation: String(r.relation ?? 'REDELIVERY').toUpperCase().startsWith('DUP') ? 'DUPLICATE' : 'REDELIVERY' } : null,
    aliases: r.dropi_order_id && source !== 'DROPI' ? [{ source: 'DROPI', externalId: r.dropi_order_id }] : [],
    items: r.sku || r.product_name ? [{ externalLineId: r.line_id ?? 'line-0', product: { sku: r.sku ?? null, name: r.product_name ?? null, externalId: r.product_external_id ?? null },
      quantity: r.quantity ?? 1, unitPrice: r.unit_price ?? r.cod_amount, unitCost: r.unit_cost ?? null }] : [],
    costs: [
      ...(r.shipping_cost !== null && r.shipping_cost !== undefined ? [{ type: 'OUTBOUND_SHIPPING', amount: r.shipping_cost, isActual: true, incurredAt: r.created_at, reference: `import:${r.external_id}:ship`, shipmentTracking: r.tracking ?? null }] : []),
      ...(r.return_cost ? [{ type: 'RETURN_SHIPPING', amount: r.return_cost, isActual: true, incurredAt: r.status_at ?? r.created_at, reference: `import:${r.external_id}:ret` }] : []),
    ],
    raw: r,
  };
}

const ORDER_FIELDS = [
  F('external_id', 'string', ['id', 'id pedido', 'pedido', 'order id', 'orden', 'numero pedido'], true),
  F('created_at', 'datetime', ['fecha', 'fecha creacion', 'created at', 'fecha pedido'], true),
  F('cod_amount', 'number', ['total', 'valor', 'monto', 'valor recaudo', 'cod', 'precio total'], true),
  F('status', 'string', ['estado', 'status', 'estatus']), F('status_at', 'datetime', ['fecha estado', 'fecha ultimo estado', 'updated at']),
  F('tracking', 'string', ['guia', 'numero guia', 'tracking']), F('carrier', 'string', ['transportadora', 'carrier', 'courier']),
  F('phone', 'string', ['telefono', 'celular', 'phone', 'whatsapp']), F('city', 'string', ['ciudad', 'city']), F('province', 'string', ['provincia', 'departamento', 'estado provincia']),
  F('sku', 'string', ['sku', 'codigo producto']), F('product_name', 'string', ['producto', 'nombre producto', 'product']),
  F('quantity', 'number', ['cantidad', 'qty', 'unidades']), F('unit_price', 'number', ['precio', 'precio unitario']),
  F('unit_cost', 'number', ['costo', 'costo producto', 'precio proveedor']), F('shipping_cost', 'number', ['flete', 'costo envio', 'valor flete']),
  F('return_cost', 'number', ['costo devolucion', 'flete devolucion']), F('related_order_id', 'string', ['pedido original', 'pedido relacionado']),
  F('relation', 'string', ['relacion', 'tipo relacion'], false, 'REDELIVERY o DUPLICATE'),
];

export const IMPORT_KINDS: Record<string, KindSpec> = {
  SETTLEMENTS: {
    label: 'Liquidaciones COD / Wallet',
    fields: [
      F('order_ref', 'string', ['pedido', 'id pedido', 'orden', 'guia', 'referencia pedido']),
      F('amount_gross', 'number', ['valor', 'monto', 'valor recaudo', 'monto bruto', 'amount'], true),
      F('fees', 'number', ['comision', 'fee', 'comision recaudo']), F('amount_net', 'number', ['neto', 'monto neto']),
      F('settled_at', 'datetime', ['fecha', 'fecha liquidacion', 'fecha movimiento'], true),
      F('movement_type', 'string', ['tipo', 'tipo movimiento', 'concepto'], false, 'COD_SETTLEMENT | FEE | ADJUSTMENT | RETURN_CHARGE | OTHER'),
      F('batch', 'string', ['lote', 'corte']), F('reference', 'string', ['id movimiento', 'referencia', 'transaccion']),
    ],
    dedupeKey: (r) => r.reference ?? `${r.order_ref}:${r.movement_type ?? ''}:${r.amount_gross}:${r.fees ?? 0}:${r.settled_at}`,
    commit: async (db, biz, r, batchId) => {
      const mt = String(r.movement_type ?? 'COD_SETTLEMENT').toUpperCase();
      const s = await ingestSettlement(db, biz, { orderExternalRef: r.order_ref, movementType: ['COD_SETTLEMENT', 'FEE', 'ADJUSTMENT', 'RETURN_CHARGE', 'OTHER'].includes(mt) ? mt : 'OTHER',
        batch: r.batch, amountGross: r.amount_gross, fees: r.fees, amountNet: r.amount_net, settledAt: r.settled_at, source: 'SETTLEMENT_IMPORT', reference: r.reference, importBatchId: batchId });
      return s.status === 'created' && !s.orderId && r.order_ref ? 'orphan' : s.status === 'created' ? 'created' : 'duplicate';
    },
  },
  COD_COLLECTIONS: {
    label: 'Recaudos COD (transportadora)',
    fields: [F('order_ref', 'string', ['pedido', 'guia', 'id pedido'], true), F('amount', 'number', ['valor', 'monto', 'recaudo'], true),
      F('collected_at', 'datetime', ['fecha', 'fecha recaudo'], true), F('collector', 'string', ['transportadora', 'recaudador']), F('reference', 'string', ['referencia', 'id'])],
    dedupeKey: (r) => r.reference ?? `${r.order_ref}:${r.amount}:${r.collected_at}`,
    commit: async (db, biz, r) => {
      const s = await ingestCollection(db, biz, { orderExternalRef: r.order_ref, amount: r.amount, collectedAt: r.collected_at, collector: r.collector, source: 'COLLECTION_IMPORT', reference: r.reference });
      return s.status;
    },
  },
  DROPI_ORDERS: {
    label: 'Pedidos Dropi (exportación)', fields: ORDER_FIELDS, dedupeKey: (r) => `${r.external_id}:${r.status ?? ''}:${r.status_at ?? ''}`,
    commit: async (db, biz, r) => ((await ingestOrder(db, biz, orderFromRow(r, 'DROPI', biz.currency))).created ? 'created' : 'duplicate'),
  },
  EFLOW_ORDERS: {
    label: 'Pedidos eFlow (exportación)',
    fields: [...ORDER_FIELDS.filter((f) => !['return_cost', 'shipping_cost', 'tracking', 'carrier'].includes(f.key)),
      F('conversation_id', 'string', ['conversacion', 'id conversacion', 'chat id']), F('ad_id', 'string', ['ad id', 'id anuncio', 'anuncio id']),
      F('campaign_id', 'string', ['campaign id', 'id campana']), F('dropi_order_id', 'string', ['id dropi', 'pedido dropi', 'dropi id'])],
    dedupeKey: (r) => `${r.external_id}:${r.status ?? ''}:${r.status_at ?? ''}`,
    commit: async (db, biz, r) => ((await ingestOrder(db, biz, orderFromRow(r, 'EFLOW', biz.currency))).created ? 'created' : 'duplicate'),
  },
  EFLOW_CONVERSATIONS: {
    label: 'Conversaciones eFlow (exportación)',
    fields: [F('conversation_id', 'string', ['id', 'conversacion', 'id conversacion', 'chat id'], true), F('started_at', 'datetime', ['fecha', 'inicio', 'fecha inicio'], true),
      F('phone', 'string', ['telefono', 'whatsapp', 'celular']), F('ad_id', 'string', ['ad id', 'id anuncio']), F('campaign_id', 'string', ['campaign id', 'id campana']),
      F('sku', 'string', ['sku']), F('product_name', 'string', ['producto'])],
    dedupeKey: (r) => r.conversation_id,
    commit: async (db, biz, r) => ((await ingestConversation(db, biz, { source: 'EFLOW', externalId: r.conversation_id, startedAt: r.started_at, phone: r.phone, adExternalId: r.ad_id,
      campaignExternalId: r.campaign_id, product: r.sku || r.product_name ? { sku: r.sku, name: r.product_name } : null })).created ? 'created' : 'duplicate'),
  },
  FIXED_COSTS: {
    label: 'Costos fijos',
    fields: [F('category', 'string', ['categoria', 'concepto'], true), F('amount', 'number', ['monto', 'valor'], true), F('period_start', 'date', ['desde', 'inicio'], true),
      F('period_end', 'date', ['hasta', 'fin'], true), F('notes', 'string', ['notas', 'detalle'])],
    dedupeKey: (r) => `${r.category}:${r.period_start}:${r.period_end}:${r.amount}`,
    commit: async (db, biz, r) => {
      const x = await one(db, `INSERT INTO fixed_cost (business_id, category, amount, currency, period_start, period_end, notes, idempotency_key) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
        ON CONFLICT (business_id, idempotency_key) DO NOTHING RETURNING id`, [biz.id, r.category, r.amount, biz.currency, r.period_start, r.period_end, r.notes ?? null, `fixed:${r.category}:${r.period_start}:${r.period_end}:${r.amount}`]);
      return x ? 'created' : 'duplicate';
    },
  },
  PRODUCTS: {
    label: 'Catálogo de productos y costos',
    fields: [F('sku', 'string', ['sku', 'codigo'], true), F('name', 'string', ['nombre', 'producto'], true), F('unit_cost', 'number', ['costo', 'costo unitario', 'precio proveedor'])],
    dedupeKey: (r) => r.sku,
    commit: async (db, biz, r) => {
      const x = await one<any>(db, `INSERT INTO product (business_id, sku, name, default_unit_cost, cost_source) VALUES ($1,$2,$3,$4,'import')
        ON CONFLICT (business_id, sku) DO UPDATE SET name=EXCLUDED.name, default_unit_cost=COALESCE(EXCLUDED.default_unit_cost, product.default_unit_cost) RETURNING (xmax=0) AS ins`,
        [biz.id, r.sku, r.name, r.unit_cost ?? null]);
      return x.ins ? 'created' : 'duplicate';
    },
  },
  ADJUSTMENTS: {
    label: 'Ajustes / reembolsos',
    fields: [F('order_ref', 'string', ['pedido', 'id pedido']), F('type', 'string', ['tipo'], true, 'REFUND | RECOVERY | DISCOUNT | CHARGEBACK | OTHER'),
      F('amount', 'number', ['monto', 'valor'], true, 'Con signo: negativo reduce utilidad'), F('effective_at', 'datetime', ['fecha'], true), F('reference', 'string', ['referencia']), F('notes', 'string', ['notas'])],
    dedupeKey: (r) => r.reference ?? `${r.order_ref}:${r.type}:${r.amount}:${r.effective_at}`,
    commit: async (db, biz, r) => {
      const oid = r.order_ref ? (await one<any>(db, 'SELECT order_id FROM order_external_reference WHERE business_id=$1 AND external_id=$2 LIMIT 1', [biz.id, r.order_ref]))?.order_id : null;
      if (r.order_ref && !oid) return 'orphan';
      const t = String(r.type).toUpperCase();
      const x = await addAdjustment(db, biz, { orderId: oid, type: ['REFUND', 'RECOVERY', 'DISCOUNT', 'CHARGEBACK'].includes(t) ? t : 'OTHER', amount: r.amount, effectiveAt: r.effective_at, source: 'ADJUSTMENT_IMPORT', reference: r.reference, notes: r.notes });
      return x ? 'created' : 'duplicate';
    },
  },
};

// ---------------------------------------------------------------- parsing
export async function parseFile(filename: string, buf: Buffer): Promise<{ headers: string[]; rows: Record<string, string>[] }> {
  if (/\.xlsx$/i.test(filename)) {
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(buf as any);
    const ws = wb.worksheets[0];
    const headers: string[] = [];
    ws.getRow(1).eachCell({ includeEmpty: true }, (c, i) => { headers[i - 1] = String(c.text ?? '').trim(); });
    const rows: Record<string, string>[] = [];
    for (let i = 2; i <= ws.rowCount; i++) {
      const row = ws.getRow(i);
      const o: Record<string, string> = {};
      let any = false;
      headers.forEach((h, j) => { const c = row.getCell(j + 1); const v = c.value instanceof Date ? c.value.toISOString() : String(c.text ?? '').trim(); o[h] = v; if (v) any = true; });
      if (any) rows.push(o);
    }
    return { headers, rows };
  }
  const text = buf.toString('utf8').replace(/^﻿/, '');
  const r = Papa.parse<Record<string, string>>(text, { header: true, skipEmptyLines: 'greedy', transformHeader: (h) => h.trim() });
  return { headers: r.meta.fields ?? [], rows: r.data };
}

export function suggestMapping(kind: string, headers: string[]) {
  const spec = IMPORT_KINDS[kind];
  const out: Record<string, string | null> = {};
  for (const f of spec.fields) {
    const cands = [f.key, ...f.synonyms].map(normName);
    out[f.key] = headers.find((h) => cands.includes(normName(h))) ?? null;
  }
  return out;
}

function coerce(v: string | undefined, t: FieldType, tz: string): { ok: boolean; value: any; error?: string } {
  if (v === undefined || v === null || String(v).trim() === '') return { ok: true, value: null };
  const s = String(v).trim();
  if (t === 'number') {
    // Acepta "1.234,56" y "1,234.56"
    const norm = /,\d{1,2}$/.test(s) ? s.replace(/\./g, '').replace(',', '.') : s.replace(/,/g, '');
    const n = Number(norm.replace(/[^\d.-]/g, ''));
    return Number.isFinite(n) ? { ok: true, value: n } : { ok: false, value: null, error: `número inválido "${s}"` };
  }
  if (t === 'datetime' || t === 'date') {
    // Fechas sin zona horaria se interpretan en la zona del negocio (nunca en la del servidor).
    const dmy = s.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/);
    const ymd = s.match(/^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/);
    const parts = dmy ? [dmy[3], dmy[2], dmy[1], dmy[4], dmy[5], dmy[6]] : ymd ? [ymd[1], ymd[2], ymd[3], ymd[4], ymd[5], ymd[6]] : null;
    const d = parts ? zonedToUtc(+parts[0], +parts[1], +parts[2], +(parts[3] ?? 12), +(parts[4] ?? 0), +(parts[5] ?? 0), tz) : new Date(s);
    if (t === 'date' && parts) return { ok: true, value: `${parts[0]}-${String(parts[1]).padStart(2, '0')}-${String(parts[2]).padStart(2, '0')}` };
    if (Number.isNaN(d.getTime())) return { ok: false, value: null, error: `fecha inválida "${s}"` };
    return { ok: true, value: t === 'date' ? d.toISOString().slice(0, 10) : d.toISOString() };
  }
  return { ok: true, value: s };
}

export function validateRows(kind: string, rows: Record<string, string>[], mapping: Record<string, string | null>, tz = 'America/Guayaquil') {
  const spec = IMPORT_KINDS[kind];
  const seen = new Set<string>();
  const out = rows.map((raw, i) => {
    const errors: string[] = [];
    const rec: Record<string, any> = {};
    for (const f of spec.fields) {
      const col = mapping[f.key];
      const c = coerce(col ? raw[col] : undefined, f.type, tz);
      if (!c.ok) errors.push(`${f.key}: ${c.error}`);
      if (f.required && (c.value === null || c.value === undefined)) errors.push(`${f.key}: requerido`);
      rec[f.key] = c.value;
    }
    const key = errors.length ? null : spec.dedupeKey(rec);
    const dupInFile = key !== null && seen.has(key);
    if (key) seen.add(key);
    return { line: i + 2, record: rec, errors, status: errors.length ? 'ERROR' : dupInFile ? 'DUPLICATE_IN_FILE' : 'OK', key };
  });
  return out;
}

export async function createPreview(db: Db, bizId: string, kind: string, filename: string, buf: Buffer, mapping: Record<string, string | null> | null, actor: string) {
  if (!IMPORT_KINDS[kind]) throw new Error(`Tipo de importación desconocido: ${kind}`);
  const { headers, rows } = await parseFile(filename, buf);
  const map = mapping ?? suggestMapping(kind, headers);
  const biz = await getBiz(db, bizId);
  const v = validateRows(kind, rows, map, biz.timezone);
  const fileHash = sha256(buf.toString('base64'));
  const already = await one<any>(db, `SELECT id, committed_at FROM import_batch WHERE business_id=$1 AND kind=$2 AND file_hash=$3 AND status='COMMITTED'`, [bizId, kind, fileHash]);
  const b = await one<any>(db, `INSERT INTO import_batch (business_id, kind, filename, file_hash, column_mapping, rows_total, rows_ok, rows_duplicate, rows_error, errors, rows, created_by)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id`,
    [bizId, kind, filename, fileHash, JSON.stringify(map), v.length, v.filter((x) => x.status === 'OK').length, v.filter((x) => x.status === 'DUPLICATE_IN_FILE').length,
      v.filter((x) => x.status === 'ERROR').length, JSON.stringify(v.filter((x) => x.errors.length).slice(0, 500).map((x) => ({ line: x.line, errors: x.errors }))),
      JSON.stringify(v), actor]);
  return {
    batch_id: b.id, kind, headers, mapping: map, fields: IMPORT_KINDS[kind].fields, rows_total: v.length,
    ok: v.filter((x) => x.status === 'OK').length, duplicates_in_file: v.filter((x) => x.status === 'DUPLICATE_IN_FILE').length, errors: v.filter((x) => x.status === 'ERROR').length,
    file_already_committed: already ? { batch_id: already.id, at: already.committed_at } : null,
    preview: v.slice(0, 50),
  };
}

/** Confirma la importación. Idempotente: filas ya importadas (por idempotency key) cuentan como duplicadas y no se duplican. */
export async function commitBatch(db: Db, bizId: string, batchId: string, actor: string) {
  const b = await one<any>(db, 'SELECT * FROM import_batch WHERE id=$1 AND business_id=$2', [batchId, bizId]);
  if (!b) throw new Error('Lote no encontrado');
  if (b.status !== 'PREVIEW') throw new Error(`Lote en estado ${b.status}`);
  const dupFile = await one<any>(db, `SELECT id FROM import_batch WHERE business_id=$1 AND kind=$2 AND file_hash=$3 AND status='COMMITTED'`, [bizId, b.kind, b.file_hash]);
  if (dupFile) throw new Error(`Este archivo ya fue importado (lote ${dupFile.id}). Reprocesar no duplica, pero se bloquea para evitar confusión.`);
  const spec = IMPORT_KINDS[b.kind];
  const rows = (b.rows as any[]).filter((r) => r.status === 'OK');
  const res = { created: 0, duplicate: 0, orphan: 0, failed: 0, errors: [] as any[] };
  const biz = await getBiz(db, bizId);
  for (const r of rows) {
    try {
      // Cada fila en su propia transacción: un error no invalida el resto, y nada queda a medias.
      const st = await tx((c) => spec.commit(c, biz, r.record, batchId));
      res[st]++;
    } catch (e: any) { res.failed++; res.errors.push({ line: r.line, error: e.message }); }
  }
  await q(db, `UPDATE import_batch SET status='COMMITTED', committed_at=now(), rows_duplicate=rows_duplicate+$2, errors=errors || $3::jsonb WHERE id=$1`,
    [batchId, res.duplicate, JSON.stringify(res.errors)]);
  await audit(db, bizId, actor, 'import.commit', 'import_batch', batchId, null, res);
  return res;
}
