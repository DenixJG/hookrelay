import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.ts';

const minimal = { DATABASE_URL: 'postgres://localhost/hookrelay' };

describe('loadConfig', () => {
  it('fills in defaults around the required database url', () => {
    expect(loadConfig(minimal)).toEqual({
      databaseUrl: 'postgres://localhost/hookrelay',
      port: 3000,
      logLevel: 'info',
      unsafeAllowLocalTargets: false,
      deliveryTimeoutMs: 10_000,
      maxEventBytes: 262_144,
      metricsPort: 9464,
      historyRetentionDays: 30,
      attemptRetentionDays: 30,
      // The design publishes this number because the IETF draft asks implementations to state
      // one, so the default is not free to drift without the documentation moving too.
      idempotencyRetentionHours: 24,
      retentionIntervalMs: 3_600_000,
    });
  });

  it('reads the retention windows from the environment', () => {
    const config = loadConfig({
      ...minimal,
      HISTORY_RETENTION_DAYS: '7',
      ATTEMPT_RETENTION_DAYS: '14',
      IDEMPOTENCY_RETENTION_HOURS: '48',
      RETENTION_INTERVAL_MS: '900000',
    });
    expect(config.historyRetentionDays).toBe(7);
    expect(config.attemptRetentionDays).toBe(14);
    expect(config.idempotencyRetentionHours).toBe(48);
    expect(config.retentionIntervalMs).toBe(900_000);
  });

  it('takes a zero interval, which means sweep once and exit', () => {
    // Zero is the only value with a second meaning, so it has to be reachable. A cron entry or a
    // CronJob wants one sweep, not a process that stays.
    expect(loadConfig({ ...minimal, RETENTION_INTERVAL_MS: '0' }).retentionIntervalMs).toBe(0);
  });

  it('refuses a retention window of zero days', () => {
    // Zero days would mean deleting today's rows, which is not retention.
    expect(() => loadConfig({ ...minimal, HISTORY_RETENTION_DAYS: '0' })).toThrow(
      /HISTORY_RETENTION_DAYS/,
    );
    expect(() => loadConfig({ ...minimal, IDEMPOTENCY_RETENTION_HOURS: '0' })).toThrow(
      /IDEMPOTENCY_RETENTION_HOURS/,
    );
  });

  it('refuses to start without a database url', () => {
    expect(() => loadConfig({})).toThrow(/DATABASE_URL/);
    expect(() => loadConfig({ DATABASE_URL: '' })).toThrow(/DATABASE_URL/);
  });

  it('rejects a port that is not an integer in range', () => {
    for (const port of ['nope', '0', '70000', '3000.5', '-1']) {
      expect(() => loadConfig({ ...minimal, PORT: port }), port).toThrow(/PORT/);
    }
    expect(loadConfig({ ...minimal, PORT: '8080' }).port).toBe(8080);
  });

  it('only opens local targets when the value is exactly true', () => {
    expect(
      loadConfig({ ...minimal, UNSAFE_ALLOW_LOCAL_TARGETS: 'true' }).unsafeAllowLocalTargets,
    ).toBe(true);
    for (const sloppy of ['yes', '1', 'TRUE', 'True', 'on', '']) {
      expect(
        loadConfig({ ...minimal, UNSAFE_ALLOW_LOCAL_TARGETS: sloppy }).unsafeAllowLocalTargets,
        sloppy,
      ).toBe(false);
    }
  });

  it('rejects an unknown log level instead of guessing', () => {
    expect(() => loadConfig({ ...minimal, LOG_LEVEL: 'chatty' })).toThrow(/LOG_LEVEL/);
    expect(loadConfig({ ...minimal, LOG_LEVEL: 'debug' }).logLevel).toBe('debug');
  });

  it('rejects timeouts and sizes that make no sense', () => {
    expect(() => loadConfig({ ...minimal, DELIVERY_TIMEOUT_MS: '0' })).toThrow(
      /DELIVERY_TIMEOUT_MS/,
    );
    expect(() => loadConfig({ ...minimal, MAX_EVENT_BYTES: '-5' })).toThrow(/MAX_EVENT_BYTES/);
  });
});
