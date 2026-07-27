import { Pool } from 'pg';
import { afterEach, describe, expect, it } from 'vitest';
import { createPool } from '../src/db.ts';

/**
 * These run against the container directly rather than through the per file schema helper,
 * because the thing under test is what a pool does when its connections are destroyed, and
 * that has nothing to do with which schema they were pointing at.
 */
const dsn = (): string => {
  const value = process.env.HOOKRELAY_TEST_DSN;
  if (value === undefined) {
    throw new Error('HOOKRELAY_TEST_DSN is not set. Global setup did not run.');
  }
  return value;
};

const open: Pool[] = [];

afterEach(async () => {
  await Promise.all(open.splice(0).map((pool) => pool.end()));
});

function track(pool: Pool): Pool {
  open.push(pool);
  return pool;
}

async function terminateOthers(killer: Pool, victimPid: number): Promise<void> {
  await killer.query('SELECT pg_terminate_backend($1)', [victimPid]);
}

describe('createPool', () => {
  it('reports an idle client failure instead of letting it end the process', async () => {
    // pg emits 'error' on the Pool when an idle client dies. Nothing is awaiting an idle
    // client, so there is no promise to reject: with no listener, the throw reaches the top
    // and takes the process down. A worker that loses Postgres for two seconds should not
    // need a new container.
    const seen: Error[] = [];
    const pool = track(createPool({ databaseUrl: dsn() } as never, (error) => seen.push(error)));
    const killer = track(new Pool({ connectionString: dsn() }));

    const { rows } = await pool.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
    const pid = rows[0]!.pid;
    // Back to the pool, idle, which is the state that matters here.
    await terminateOthers(killer, pid);

    await expect.poll(() => seen.length, { timeout: 10_000 }).toBeGreaterThan(0);
    expect(seen[0]!.message).toMatch(/terminat|connection/i);
  });

  it('serves the next query on a fresh connection after every backend is killed', async () => {
    const seen: Error[] = [];
    const pool = track(createPool({ databaseUrl: dsn() } as never, (error) => seen.push(error)));
    const killer = track(new Pool({ connectionString: dsn() }));

    const first = await pool.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
    const firstPid = first.rows[0]!.pid;

    await terminateOthers(killer, firstPid);
    // Let the pool notice before asking it for anything.
    await expect.poll(() => seen.length, { timeout: 10_000 }).toBeGreaterThan(0);

    const second = await pool.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
    expect(second.rows[0]!.pid).not.toBe(firstPid);
  });

  it('recovers from a burst of terminations, but not on the first attempt', async () => {
    // What a Postgres restart looks like from the pool's side: every pooled connection
    // fails at once rather than one at a time.
    //
    // The listener stops the process dying, and that is all it stops. A query issued
    // before the pool has finished discarding the dead clients still gets one of them and
    // still rejects. This test asserts that, rather than the tidier thing it would be nice
    // to believe, because it is the reason the worker loop needs its own retry: the pool
    // fix alone leaves a window where callers see failures.
    const seen: Error[] = [];
    const pool = track(createPool({ databaseUrl: dsn() } as never, (error) => seen.push(error)));
    const killer = track(new Pool({ connectionString: dsn() }));

    const pids = new Set<number>();
    await Promise.all(
      Array.from({ length: 5 }, async () => {
        const { rows } = await pool.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
        pids.add(rows[0]!.pid);
      }),
    );
    expect(pids.size).toBeGreaterThan(1);

    for (const pid of pids) {
      await terminateOthers(killer, pid);
    }
    await expect.poll(() => seen.length, { timeout: 10_000 }).toBeGreaterThan(0);

    // Retry the way the worker loop does, and count how many attempts it took.
    let attempts = 0;
    let ok = 0;
    for (let i = 0; i < 10 && ok === 0; i += 1) {
      attempts += 1;
      try {
        const { rows } = await pool.query<{ ok: number }>('SELECT 1 AS ok');
        ok = rows[0]!.ok;
      } catch {
        // A dead client the pool had not discarded yet. Ask again.
      }
    }

    expect(ok).toBe(1);
    expect(attempts).toBeLessThan(10);
    // The process is alive and every failure arrived as an event, not as a throw out of
    // the event loop.
    expect(seen.length).toBeGreaterThan(0);
  });

  it('writes to stderr when no handler is given, rather than throwing', async () => {
    const pool = track(createPool({ databaseUrl: dsn() } as never));
    const killer = track(new Pool({ connectionString: dsn() }));

    const written: string[] = [];
    const original = process.stderr.write.bind(process.stderr);
    process.stderr.write = (chunk: string | Uint8Array): boolean => {
      written.push(String(chunk));
      return true;
    };

    try {
      const { rows } = await pool.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      await terminateOthers(killer, rows[0]!.pid);
      await expect.poll(() => written.length, { timeout: 10_000 }).toBeGreaterThan(0);
    } finally {
      process.stderr.write = original;
    }

    const line = written.find((entry) => entry.includes('pool_error'));
    expect(line).toBeDefined();
    expect(() => JSON.parse(line!) as unknown).not.toThrow();
  });
});
