/**
 * Creates a tenant and prints an API key for it. There is deliberately no route
 * that does this: issuing the first credential is an operator action, not
 * something the public api should offer.
 *
 *   pnpm --filter @hookrelay/api exec node src/bootstrap.ts acme "Acme Inc"
 */
import { createApiKey, createPool, loadConfig, migrateCore } from '@hookrelay/core';

const [tenantId, name] = process.argv.slice(2);
if (tenantId === undefined || tenantId === '') {
  process.stderr.write('usage: node src/bootstrap.ts <tenant-id> [name]\n');
  process.exit(1);
}

const config = loadConfig(process.env);
const pool = createPool(config);
await migrateCore(pool);

const now = new Date();
await pool.query(
  `INSERT INTO hookrelay_tenants (id, name, created_at) VALUES ($1, $2, $3)
   ON CONFLICT (id) DO NOTHING`,
  [tenantId, name ?? tenantId, now],
);
const { token } = await createApiKey(pool, { tenantId, label: 'bootstrap', now });
await pool.end();

// Printed once and never recoverable, since only the hash is stored.
process.stdout.write(`${token}\n`);
