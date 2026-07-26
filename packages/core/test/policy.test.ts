import { describe, expect, it } from 'vitest';
import {
  backoffMs,
  classifyError,
  classifyStatus,
  DEFAULT_BACKOFF,
} from '../src/delivery/policy.js';

describe('classifyStatus', () => {
  it('treats every 2xx as success', () => {
    for (const status of [200, 201, 202, 204, 299]) {
      expect(classifyStatus(status), String(status)).toBe('success');
    }
  });

  it('retries the statuses that mean come back later', () => {
    for (const status of [408, 425, 429, 500, 502, 503, 504, 599]) {
      expect(classifyStatus(status), String(status)).toBe('retryable');
    }
  });

  it('treats the rest of 4xx as permanent, because the receiver is rejecting the message', () => {
    for (const status of [400, 401, 403, 404, 410, 415, 422]) {
      expect(classifyStatus(status), String(status)).toBe('permanent');
    }
  });

  it('treats a redirect as permanent, since redirects are never followed', () => {
    for (const status of [301, 302, 307, 308]) {
      expect(classifyStatus(status), String(status)).toBe('permanent');
    }
  });

  it('treats 1xx as permanent, because it should never arrive as a final status', () => {
    expect(classifyStatus(100)).toBe('permanent');
  });
});

describe('classifyError', () => {
  function withCode(code: string): Error {
    const error = new Error(code);
    (error as Error & { code: string }).code = code;
    return error;
  }

  it('retries timeouts, resets and dns failures', () => {
    for (const code of [
      'UND_ERR_CONNECT_TIMEOUT',
      'UND_ERR_HEADERS_TIMEOUT',
      'UND_ERR_BODY_TIMEOUT',
      'ECONNRESET',
      'ECONNREFUSED',
      'ETIMEDOUT',
      'ENOTFOUND',
      'EAI_AGAIN',
      'EHOSTUNREACH',
    ]) {
      expect(classifyError(withCode(code)).classification, code).toBe('retryable');
    }
  });

  it('retries tls failures, because an expired certificate gets renewed', () => {
    for (const code of ['CERT_HAS_EXPIRED', 'ERR_TLS_CERT_ALTNAME_INVALID']) {
      expect(classifyError(withCode(code)).classification, code).toBe('retryable');
    }
  });

  it('never retries a blocked address or an unusable target', () => {
    const blocked = new Error('refusing to connect to 10.0.0.1');
    blocked.name = 'BlockedAddressError';
    expect(classifyError(blocked).classification).toBe('permanent');
    expect(classifyError(blocked).reason).toMatch(/10\.0\.0\.1/);

    const invalid = new Error('target scheme file: is not allowed');
    invalid.name = 'InvalidTargetError';
    expect(classifyError(invalid).classification).toBe('permanent');
  });

  it('falls back to retryable for anything it does not recognise', () => {
    // A bug on our side must not silently drop a customer delivery. The attempt
    // ceiling is what stops it from looping forever.
    expect(classifyError(new TypeError('undefined is not a function')).classification).toBe(
      'retryable',
    );
    expect(classifyError('a string, somehow').classification).toBe('retryable');
  });

  it('always returns a short reason worth putting in a log line', () => {
    expect(classifyError(withCode('ECONNRESET')).reason).toBe('ECONNRESET');
    expect(classifyError('boom').reason).toBe('boom');
  });
});

describe('backoffMs', () => {
  const opts = { baseMs: 10_000, capMs: 43_200_000 };

  it('returns zero when the injected random returns zero, which is full jitter', () => {
    expect(backoffMs(1, { ...opts, random: () => 0 })).toBe(0);
  });

  it('doubles the ceiling on each attempt', () => {
    const random = (): number => 1;
    expect(backoffMs(1, { ...opts, random })).toBe(10_000);
    expect(backoffMs(2, { ...opts, random })).toBe(20_000);
    expect(backoffMs(3, { ...opts, random })).toBe(40_000);
    expect(backoffMs(4, { ...opts, random })).toBe(80_000);
  });

  it('reaches the cap at the fourteenth attempt and never passes it', () => {
    const random = (): number => 1;
    // The ceiling is still under the cap at attempt 13, at 40960000 ms.
    expect(backoffMs(13, { ...opts, random })).toBeLessThan(opts.capMs);
    for (const attempt of [14, 30, 100, 1000]) {
      expect(backoffMs(attempt, { ...opts, random }), String(attempt)).toBe(opts.capMs);
    }
  });

  it('stays inside zero and the ceiling for any random value', () => {
    for (let attempt = 1; attempt <= 20; attempt += 1) {
      for (const r of [0, 0.13, 0.5, 0.87, 0.999999]) {
        const value = backoffMs(attempt, { ...opts, random: () => r });
        const ceiling = Math.min(opts.capMs, opts.baseMs * 2 ** (attempt - 1));
        expect(value).toBeGreaterThanOrEqual(0);
        expect(value).toBeLessThanOrEqual(ceiling);
      }
    }
  });

  it('spreads values out instead of clustering, which is the point of the jitter', () => {
    // Without jitter every subscription that failed during the same outage
    // retries in the same instant and becomes a coordinated attack on the
    // destination the moment it comes back up.
    const values = new Set(
      Array.from({ length: 200 }, () => backoffMs(5, { ...opts, random: Math.random })),
    );
    expect(values.size).toBeGreaterThan(150);
  });

  it('rejects an attempt number that is not a positive integer', () => {
    for (const attempt of [0, -1, 1.5, Number.NaN]) {
      expect(() => backoffMs(attempt, { ...opts, random: () => 0.5 }), String(attempt)).toThrow(
        /attempt/i,
      );
    }
  });

  it('publishes defaults whose total window covers a night of downtime', () => {
    let total = 0;
    for (let attempt = 1; attempt <= 14; attempt += 1) {
      total += backoffMs(attempt, { ...DEFAULT_BACKOFF, random: () => 1 });
    }
    expect(total).toBeGreaterThan(24 * 60 * 60 * 1000);
  });
});
