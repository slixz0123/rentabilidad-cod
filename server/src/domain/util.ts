import crypto from 'node:crypto';
import { config } from '../config';

export const sha256 = (s: string) => crypto.createHash('sha256').update(s).digest('hex');

/** JSON estable (claves ordenadas) para hashes de payload deterministas. */
export function stableJson(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(stableJson).join(',')}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o).sort().filter((k) => o[k] !== undefined).map((k) => `${JSON.stringify(k)}:${stableJson(o[k])}`).join(',')}}`;
}
export const payloadHash = (p: unknown) => sha256(stableJson(p));

/** idempotency_key: ID del proveedor si existe; si no, hash(source + external_id + event_type + event_time + payload normalizado). */
export function idempotencyKey(source: string, eventType: string, providerEventId: string | null | undefined,
  externalId: string | null | undefined, eventTime: string | null | undefined, payload: unknown): string {
  if (providerEventId) return `${source}:${eventType}:${providerEventId}`;
  return `${source}:${eventType}:h:${sha256([source, externalId ?? '', eventType, eventTime ?? '', stableJson(payload)].join('|'))}`;
}

export function normalizePhone(raw: string | null | undefined, defaultCountryCode = '593'): string | null {
  if (!raw) return null;
  let d = raw.replace(/\D/g, '');
  if (!d) return null;
  if (d.startsWith('00')) d = d.slice(2);
  if (d.startsWith('0')) d = defaultCountryCode + d.slice(1);
  if (d.length <= 9) d = defaultCountryCode + d;
  return `+${d}`;
}
export function phoneHash(normalized: string | null): string | null {
  if (!normalized) return null;
  if (!config.piiHashKey) throw new Error('PII_HASH_KEY no configurada');
  return crypto.createHmac('sha256', config.piiHashKey).update(normalized).digest('hex');
}
export const maskPhone = (n: string | null) => (n ? `${n.slice(0, 4)}****${n.slice(-4)}` : null);

export const normStatusKey = (s: string) => s.trim().toUpperCase().replace(/\s+/g, ' ');
export const normName = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

function tzOffsetMs(tz: string, t: number) {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(new Date(t));
  const g = (k: string) => Number(parts.find((p) => p.type === k)!.value);
  return Date.UTC(g('year'), g('month') - 1, g('day'), g('hour'), g('minute'), g('second')) - t;
}
/** Hora local de una zona IANA -> instante UTC. */
export function zonedToUtc(y: number, mo: number, d: number, h: number, mi: number, s: number, tz: string): Date {
  const guess = Date.UTC(y, mo - 1, d, h, mi, s);
  return new Date(guess - tzOffsetMs(tz, guess - tzOffsetMs(tz, guess)));
}
