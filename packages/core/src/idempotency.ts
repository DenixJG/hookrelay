import { createHash } from 'node:crypto';
import type { Queryable } from 'steadyq';

export type IdempotencyDecision =
  | { kind: 'fresh' }
  | { kind: 'replay'; status: number; body: unknown }
  | { kind: 'in_flight' }
  | { kind: 'mismatch' };

export function fingerprintOf(rawBody: string): Buffer {
  return createHash('sha256').update(rawBody, 'utf8').digest();
}

interface Row {
  fingerprint: Buffer;
  state: 'in_flight' | 'completed';
  status_code: number | null;
  response: unknown;
  created_at: Date;
}

/**
 * Reserving the key has to be its own committed statement, separate from the work
 * it guards. Inside the same transaction as the ingest, the in_flight row would be
 * invisible to everyone until commit and the conflict answer could never happen.
 */
export async function claimIdempotency(
  db: Queryable,
  input: {
    tenantId: string;
    key: string;
    fingerprint: Buffer;
    now: Date;
    takeoverAfterMs: number;
  },
): Promise<IdempotencyDecision> {
  const inserted = await db.query<{ key: string }>(
    `INSERT INTO hookrelay_idempotency (tenant_id, key, fingerprint, state, created_at)
     VALUES ($1, $2, $3, 'in_flight', $4)
     ON CONFLICT (tenant_id, key) DO NOTHING
     RETURNING key`,
    [input.tenantId, input.key, input.fingerprint, input.now],
  );
  if (inserted.rows.length === 1) {
    return { kind: 'fresh' };
  }

  const found = await db.query<Row>(
    `SELECT fingerprint, state, status_code, response, created_at
       FROM hookrelay_idempotency WHERE tenant_id = $1 AND key = $2`,
    [input.tenantId, input.key],
  );
  const row = found.rows[0];
  if (row === undefined) {
    // Purged between the two statements, so the key is free again.
    return { kind: 'fresh' };
  }

  // The body check comes first. A key reused with a different payload is a
  // mismatch regardless of what happened to the original request.
  if (!row.fingerprint.equals(input.fingerprint)) {
    return { kind: 'mismatch' };
  }

  if (row.state === 'completed') {
    return { kind: 'replay', status: row.status_code ?? 200, body: row.response };
  }

  if (input.now.getTime() - row.created_at.getTime() < input.takeoverAfterMs) {
    return { kind: 'in_flight' };
  }

  // Whoever reserved this key never finished. Take it over, with the state and the
  // old timestamp in the WHERE clause so two takers cannot both win.
  const takenOver = await db.query(
    `UPDATE hookrelay_idempotency SET created_at = $3
      WHERE tenant_id = $1 AND key = $2 AND state = 'in_flight' AND created_at = $4`,
    [input.tenantId, input.key, input.now, row.created_at],
  );
  return takenOver.rowCount === 1 ? { kind: 'fresh' } : { kind: 'in_flight' };
}

export async function completeIdempotency(
  db: Queryable,
  input: { tenantId: string; key: string; status: number; response: unknown },
): Promise<void> {
  await db.query(
    `UPDATE hookrelay_idempotency
        SET state = 'completed', status_code = $3, response = $4
      WHERE tenant_id = $1 AND key = $2`,
    [input.tenantId, input.key, input.status, JSON.stringify(input.response)],
  );
}
