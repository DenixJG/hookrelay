import { beforeAll, describe, expect, it } from 'vitest';
import { createApiKey, resolveApiKey } from '../src/apikeys.js';
import { setupDatabase } from './helpers/db.js';

describe('api keys', () => {
  const db = setupDatabase();
  const now = new Date('2026-07-26T10:00:00.000Z');

  beforeAll(async () => {
    await db.pool.query(
      `INSERT INTO hookrelay_tenants (id, name, created_at) VALUES ('t1', 'One', $1)`,
      [now],
    );
  });

  it('resolves a freshly created token to its tenant', async () => {
    const { token } = await createApiKey(db.pool, { tenantId: 't1', label: 'ci', now });
    expect(token.startsWith('hrk_')).toBe(true);
    expect(await resolveApiKey(db.pool, token)).toEqual({ tenantId: 't1' });
  });

  it('stores only a hash, so a table dump hands over no working credentials', async () => {
    const { token } = await createApiKey(db.pool, { tenantId: 't1', label: 'hash', now });
    const stored = await db.pool.query<{ token_sha256: Buffer }>(
      `SELECT token_sha256 FROM hookrelay_api_keys WHERE label = 'hash'`,
    );
    expect(stored.rows[0]?.token_sha256).toHaveLength(32);
    expect(stored.rows[0]?.token_sha256.toString('utf8')).not.toContain(token);
  });

  it('returns null for a token that was never issued', async () => {
    expect(await resolveApiKey(db.pool, 'hrk_nope')).toBeNull();
    expect(await resolveApiKey(db.pool, '')).toBeNull();
  });

  it('stops resolving a revoked token', async () => {
    const { token } = await createApiKey(db.pool, { tenantId: 't1', label: 'revoked', now });
    expect(await resolveApiKey(db.pool, token)).not.toBeNull();
    await db.pool.query(`UPDATE hookrelay_api_keys SET revoked_at = $1 WHERE label = 'revoked'`, [
      now,
    ]);
    expect(await resolveApiKey(db.pool, token)).toBeNull();
  });

  it('issues tokens that do not repeat', async () => {
    const tokens = new Set<string>();
    for (let i = 0; i < 20; i += 1) {
      const { token } = await createApiKey(db.pool, {
        tenantId: 't1',
        label: `k${String(i)}`,
        now,
      });
      tokens.add(token);
    }
    expect(tokens.size).toBe(20);
  });
});
