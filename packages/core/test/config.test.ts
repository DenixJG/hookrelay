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
    });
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
