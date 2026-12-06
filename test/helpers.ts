import { pool, q } from '../server/src/db/pool';
import { migrate } from '../server/src/db/migrate';
import { createBusiness } from '../server/src/admin';
import { getBiz } from '../server/src/domain/ingest';

export async function resetDb() {
  await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await migrate();
}
export async function newBiz(statusMap: Record<string, string> = {}, settings: Record<string, unknown> = {}) {
  const id = await createBusiness('Test');
  await q(pool, `UPDATE business SET settings = settings || $2::jsonb WHERE id=$1`, [id, JSON.stringify(settings)]);
  for (const [k, v] of Object.entries(statusMap)) for (const s of ['DROPI', 'EFLOW']) await q(pool, 'INSERT INTO status_mapping VALUES ($1,$2,$3,$4)', [id, s, k, v]);
  return getBiz(pool, id);
}
export const STATUS = { PENDIENTE: 'PENDING_CONFIRMATION', CONFIRMADO: 'CONFIRMED', DESPACHADO: 'DISPATCHED', 'EN REPARTO': 'DELIVERY_ATTEMPT', NOVEDAD: 'DELIVERY_EXCEPTION', ENTREGADO: 'DELIVERED', DEVUELTO: 'RETURNED' };
export { pool, q };
