// Cola en PostgreSQL con SKIP LOCKED, backoff exponencial con jitter, respeto de throttling y dead-letter (status DEAD).
import { pool, one, q } from '../db/pool';
import { backoffMs, RateLimitError, AuthError } from '../integrations/common';

export type Handler = (payload: any) => Promise<void>;

export async function enqueue(queue: string, payload: unknown, opts: { dedupeKey?: string; runAt?: Date; maxAttempts?: number } = {}) {
  return one(pool, `INSERT INTO job (queue, payload, dedupe_key, run_at, max_attempts) VALUES ($1,$2,$3,$4,$5)
    ON CONFLICT (queue, dedupe_key) WHERE status IN ('QUEUED','RUNNING') DO NOTHING RETURNING id`,
    [queue, JSON.stringify(payload ?? {}), opts.dedupeKey ?? null, opts.runAt ?? new Date(), opts.maxAttempts ?? 6]);
}

export async function runOnce(handlers: Record<string, Handler>): Promise<boolean> {
  const job = await one<any>(pool, `UPDATE job SET status='RUNNING', locked_at=now(), attempts=attempts+1 WHERE id = (
      SELECT id FROM job WHERE status='QUEUED' AND run_at <= now() AND queue = ANY($1) ORDER BY run_at LIMIT 1 FOR UPDATE SKIP LOCKED) RETURNING *`, [Object.keys(handlers)]);
  if (!job) return false;
  try {
    await handlers[job.queue](job.payload);
    await q(pool, `UPDATE job SET status='DONE', finished_at=now(), last_error=NULL WHERE id=$1`, [job.id]);
  } catch (e: any) {
    const dead = e instanceof AuthError || job.attempts >= job.max_attempts; // credencial inválida: no insistir, requiere acción humana
    const delay = e instanceof RateLimitError ? e.retryAfterMs : backoffMs(job.attempts);
    await q(pool, `UPDATE job SET status=$2, run_at=now() + ($3 || ' milliseconds')::interval, last_error=$4, locked_at=NULL WHERE id=$1`,
      [job.id, dead ? 'DEAD' : 'QUEUED', String(delay), String(e?.message ?? e).slice(0, 2000)]);
    console.error(JSON.stringify({ level: 'error', job: job.queue, id: job.id, attempt: job.attempts, dead, error: String(e?.message ?? e) }));
  }
  return true;
}

/** Libera trabajos bloqueados por un worker caído. */
export async function reapStuck(minutes = 30) {
  await q(pool, `UPDATE job SET status='QUEUED', locked_at=NULL WHERE status='RUNNING' AND locked_at < now() - ($1 || ' minutes')::interval`, [String(minutes)]);
}
