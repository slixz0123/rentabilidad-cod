// CLI de administración (alta de negocio/usuarios). Las API keys se muestran UNA vez y se guardan solo como hash.
// Uso: npx tsx server/src/admin.ts create-business "Mi Tienda"   |   create-user <business_id> <email> <ROLE>
import crypto from 'node:crypto';
import { pool, one } from './db/pool';
import { migrate } from './db/migrate';
import { config, envToBusinessEnv } from './config';
import { sha256 } from './domain/util';
import { ensureDefaultRules } from './analytics/alerts';

export async function createBusiness(name: string, opts: { country?: string; currency?: string; timezone?: string } = {}) {
  const b = await one<any>(pool, `INSERT INTO business (name, country, currency, timezone, environment, settings) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
    [name, opts.country ?? 'EC', opts.currency ?? 'USD', opts.timezone ?? 'America/Guayaquil', envToBusinessEnv(config.appEnv),
      JSON.stringify({ product_cost_incurred_on: 'incurred_on_dispatch', missing_cost_policy: 'null', money_tolerance: 0.01, forecast_min_sample: 30, probabilistic_window_hours: 72, phone_country_code: '593' })]);
  await one(pool, `INSERT INTO store (business_id, name, country, currency, timezone) VALUES ($1,$2,$3,$4,$5) RETURNING id`, [b.id, name, opts.country ?? 'EC', opts.currency ?? 'USD', opts.timezone ?? 'America/Guayaquil']);
  await ensureDefaultRules(pool, b.id);
  return b.id as string;
}

export async function createUser(businessId: string, email: string, role: string) {
  const key = `cod_${crypto.randomBytes(24).toString('base64url')}`;
  await one(pool, `INSERT INTO app_user (business_id, email, role, api_key_hash) VALUES ($1,$2,$3,$4) RETURNING id`, [businessId, email, role, sha256(key)]);
  return key;
}

if (require.main === module) {
  (async () => {
    await migrate();
    const [cmd, ...a] = process.argv.slice(2);
    if (cmd === 'create-business') console.log('business_id:', await createBusiness(a[0] ?? 'Mi negocio'));
    else if (cmd === 'create-user') console.log('API key (guárdela ahora, no se vuelve a mostrar):', await createUser(a[0], a[1], (a[2] ?? 'VIEWER').toUpperCase()));
    else console.log('Comandos: create-business <nombre> | create-user <business_id> <email> <OWNER|ADMIN|ANALYST|LOGISTICS|VIEWER>');
    await pool.end();
  })().catch((e) => { console.error(e.message); process.exit(1); });
}
