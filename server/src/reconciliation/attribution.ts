// Atribución pedido ← conversación ← anuncio.
// A determinística: ad ID entregado por la fuente o referral del anuncio guardado al entrar la conversación.
// B fuerte: la conversación que creó el pedido tiene un touch de anuncio (no referral de entrada).
// C probabilística: mismo cliente con conversación desde anuncio dentro de la ventana. Marcada como ESTIMADA.
import type { Db } from '../db/pool';
import { one, q } from '../db/pool';
import { raiseIssue, resolveIssue } from '../domain/quality';
import type { Biz } from '../domain/ingest';

export async function computeAttribution(db: Db, biz: Biz, orderId: string, sourceAttr: { adExternalId?: string | null; method?: string | null; evidence?: unknown } | null) {
  const o = await one<any>(db, 'SELECT * FROM orders WHERE id=$1', [orderId]);
  if (o.order_kind !== 'ORIGINAL') return; // reentregas/duplicados heredan la atribución de la venta raíz
  let level: 'A' | 'B' | 'C' | 'NONE' = 'NONE', method = 'none', chosen: string | null = null, first: string | null = null, last: string | null = null;
  let evidence: any = {}, confidence = 0, at: string | null = null;
  const windowH = Number(biz.settings?.probabilistic_window_hours ?? 72);

  if (sourceAttr?.adExternalId) {
    const ad = await one<any>(db, 'SELECT id FROM ad WHERE business_id=$1 AND external_id=$2', [biz.id, sourceAttr.adExternalId]);
    if (ad) { level = 'A'; method = sourceAttr.method ?? 'source_ad_id'; chosen = first = last = ad.id; confidence = 1; evidence = { source: sourceAttr }; at = o.created_at_source; }
    else evidence.unresolved_ad_external_id = sourceAttr.adExternalId;
  }
  if (level === 'NONE' && o.conversation_id) {
    const cv = await one<any>(db, 'SELECT * FROM conversation WHERE id=$1', [o.conversation_id]);
    const touches = await q<any>(db, 'SELECT * FROM conversation_touch WHERE conversation_id=$1 AND ad_id IS NOT NULL ORDER BY touch_time', [o.conversation_id]);
    if (cv?.entry_ad_id) {
      level = 'A'; method = 'conversation_entry_referral'; chosen = cv.entry_ad_id; first = cv.entry_ad_id; last = touches.at(-1)?.ad_id ?? cv.entry_ad_id;
      confidence = 1; at = cv.started_at; evidence = { conversation_id: cv.id, referral: cv.referral };
    } else if (touches.length) {
      level = 'B'; method = 'same_conversation_touch'; first = touches[0].ad_id; last = touches.at(-1).ad_id; chosen = last; confidence = 0.9; at = touches.at(-1).touch_time;
      evidence = { conversation_id: cv.id, touches: touches.length };
    }
  }
  if (level === 'NONE' && o.customer_id) {
    const cand = await q<any>(db, `SELECT c.* FROM conversation c WHERE c.business_id=$1 AND c.customer_id=$2 AND c.entry_ad_id IS NOT NULL
      AND c.started_at <= $3 AND c.started_at >= $3::timestamptz - ($4 || ' hours')::interval ORDER BY c.started_at DESC`, [biz.id, o.customer_id, o.created_at_source, String(windowH)]);
    if (cand.length) {
      level = 'C'; method = 'customer_time_window'; chosen = cand[0].entry_ad_id; first = cand.at(-1).entry_ad_id; last = cand[0].entry_ad_id;
      confidence = cand.length === 1 ? 0.6 : 0.4; at = cand[0].started_at; evidence = { conversations: cand.map((c) => c.id), window_hours: windowH };
    }
  }
  await q(db, `INSERT INTO order_attribution (order_id, attribution_level, attribution_method, attribution_confidence, first_touch_ad_id, last_touch_ad_id, chosen_ad_id, attribution_timestamp, attribution_window, is_estimated, raw_evidence, updated_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,now())
    ON CONFLICT (order_id) DO UPDATE SET attribution_level=EXCLUDED.attribution_level, attribution_method=EXCLUDED.attribution_method, attribution_confidence=EXCLUDED.attribution_confidence,
      first_touch_ad_id=EXCLUDED.first_touch_ad_id, last_touch_ad_id=EXCLUDED.last_touch_ad_id, chosen_ad_id=EXCLUDED.chosen_ad_id, attribution_timestamp=EXCLUDED.attribution_timestamp,
      attribution_window=EXCLUDED.attribution_window, is_estimated=EXCLUDED.is_estimated, raw_evidence=EXCLUDED.raw_evidence, updated_at=now()
    WHERE order_attribution.attribution_level >= EXCLUDED.attribution_level OR order_attribution.attribution_level='NONE'`,
    [orderId, level, method, confidence || null, first, last, chosen, at, level === 'C' ? `${windowH}h` : null, level === 'C', JSON.stringify(evidence)]);
  const final = await one<any>(db, 'SELECT attribution_level FROM order_attribution WHERE order_id=$1', [orderId]);
  if (final.attribution_level === 'NONE') await raiseIssue(db, biz.id, 'MISSING_ATTRIBUTION', 'order', orderId, evidence);
  else await resolveIssue(db, biz.id, 'MISSING_ATTRIBUTION', 'order', orderId);
}

/** Recalcula atribución de pedidos sin atribución determinística (p.ej. tras sincronizar anuncios o conversaciones nuevas). */
export async function recomputeAttributions(db: Db, biz: Biz) {
  const rows = await q<any>(db, `SELECT o.id FROM orders o LEFT JOIN order_attribution a ON a.order_id=o.id
    WHERE o.business_id=$1 AND o.order_kind='ORIGINAL' AND (a.id IS NULL OR a.attribution_level IN ('C','NONE'))`, [biz.id]);
  for (const r of rows) {
    const src = await one<any>(db, `SELECT payload FROM source_event se JOIN order_external_reference x ON x.external_id=se.external_id AND x.source_system=se.source_system
      WHERE se.business_id=$1 AND se.event_type='order_attribution' AND x.order_id=$2 ORDER BY se.received_at DESC LIMIT 1`, [biz.id, r.id]);
    await computeAttribution(db, biz, r.id, src?.payload ?? null);
  }
  return rows.length;
}
