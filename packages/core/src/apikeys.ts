import { createHash, randomBytes } from 'node:crypto';
import type { Queryable } from 'steadyq';

const TOKEN_PREFIX = 'hrk_';

function hash(token: string): Buffer {
  return createHash('sha256').update(token, 'utf8').digest();
}

export async function createApiKey(
  db: Queryable,
  input: { tenantId: string; label: string; now: Date },
): Promise<{ token: string; label: string }> {
  const token = TOKEN_PREFIX + randomBytes(32).toString('base64url');
  await db.query(
    `INSERT INTO hookrelay_api_keys (token_sha256, tenant_id, label, created_at)
     VALUES ($1, $2, $3, $4)`,
    [hash(token), input.tenantId, input.label, input.now],
  );
  return { token, label: input.label };
}

/**
 * The lookup is by hash, so there is no secret to compare in constant time and a
 * dump of this table hands over hashes rather than working credentials.
 */
export async function resolveApiKey(
  db: Queryable,
  token: string,
): Promise<{ tenantId: string } | null> {
  if (token === '') {
    return null;
  }
  const found = await db.query<{ tenant_id: string }>(
    `SELECT tenant_id FROM hookrelay_api_keys
      WHERE token_sha256 = $1 AND revoked_at IS NULL`,
    [hash(token)],
  );
  const row = found.rows[0];
  return row === undefined ? null : { tenantId: row.tenant_id };
}
