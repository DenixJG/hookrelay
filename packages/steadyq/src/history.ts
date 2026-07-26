import type { Pool } from 'pg';
import { assertSchemaName } from './identifiers.ts';

const PARTITION_SUFFIX = /^steadyq_history_(\d{4})_(\d{2})_(\d{2})$/;

function startOfUtcDay(date: Date): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
}

export function partitionNameFor(date: Date): string {
  const day = startOfUtcDay(date).toISOString().slice(0, 10).replace(/-/g, '_');
  return `steadyq_history_${day}`;
}

/** Postgres raises duplicate_table when two sessions create the same table at once. */
const DUPLICATE_TABLE = '42P07';

/**
 * Daily partitions are created on demand rather than by a scheduled job, so the
 * library works with nothing running around it.
 *
 * The bounds are interpolated because Postgres takes no parameter in a
 * FOR VALUES clause. They come from a Date, not from anything a caller wrote.
 *
 * IF NOT EXISTS is not atomic against a concurrent create: two sessions can both pass
 * the existence check and one of them gets duplicate_table. Several workers finishing
 * their first job of the day at the same moment is exactly that situation, so the error
 * is treated as success. Somebody else made the partition, which is all this function
 * was asking for.
 */
export async function ensureHistoryPartition(
  pool: Pool,
  schema: string,
  date: Date,
): Promise<void> {
  // Exported, so the schema arrives from outside the library and gets the same
  // check the rest of the code path already applies.
  assertSchemaName(schema);
  const from = startOfUtcDay(date);
  const to = new Date(from.getTime() + 24 * 60 * 60 * 1000);
  const name = partitionNameFor(from);

  try {
    await pool.query(
      `CREATE TABLE IF NOT EXISTS ${schema}.${name}
         PARTITION OF ${schema}.steadyq_history
         FOR VALUES FROM ('${from.toISOString()}') TO ('${to.toISOString()}')`,
    );
  } catch (error) {
    if ((error as { code?: string }).code !== DUPLICATE_TABLE) {
      throw error;
    }
  }
}

/**
 * Retention drops entire partitions. A DELETE would leave dead tuples behind,
 * which is the failure mode this whole design exists to avoid.
 *
 * Returns the names of the partitions that were dropped.
 */
export async function dropHistoryBefore(
  pool: Pool,
  schema: string,
  cutoff: Date,
): Promise<string[]> {
  assertSchemaName(schema);
  const children = await pool.query<{ table_name: string }>(
    `SELECT c.relname AS table_name
       FROM pg_inherits i
       JOIN pg_class c ON c.oid = i.inhrelid
       JOIN pg_class p ON p.oid = i.inhparent
       JOIN pg_namespace n ON n.oid = p.relnamespace
      WHERE n.nspname = $1 AND p.relname = 'steadyq_history'`,
    [schema],
  );

  const limit = startOfUtcDay(cutoff).getTime();
  const dropped: string[] = [];

  for (const { table_name: name } of children.rows) {
    const match = PARTITION_SUFFIX.exec(name);
    if (match === null) {
      continue;
    }
    const [, year, month, day] = match;
    if (new Date(`${year!}-${month!}-${day!}T00:00:00.000Z`).getTime() < limit) {
      await pool.query(`DROP TABLE IF EXISTS ${schema}.${name}`);
      dropped.push(name);
    }
  }

  return dropped;
}
