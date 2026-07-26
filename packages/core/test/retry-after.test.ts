import { describe, expect, it } from 'vitest';
import { parseRetryAfter } from '../src/delivery/retry-after.ts';

const now = new Date('2026-07-26T10:00:00.000Z');
const cap = 12 * 60 * 60 * 1000;

describe('parseRetryAfter', () => {
  it('reads a plain number of seconds, which is the common form', () => {
    expect(parseRetryAfter('120', now, cap)).toBe(120_000);
    expect(parseRetryAfter('0', now, cap)).toBe(0);
    expect(parseRetryAfter('  45  ', now, cap)).toBe(45_000);
  });

  it('reads an http date and turns it into a wait', () => {
    expect(parseRetryAfter('Sun, 26 Jul 2026 10:05:00 GMT', now, cap)).toBe(300_000);
  });

  it('ignores a date that has already passed, rather than retrying at once', () => {
    // A receiver with a wrong clock must not be able to schedule an immediate
    // retry loop against us.
    expect(parseRetryAfter('Sun, 26 Jul 2026 09:55:00 GMT', now, cap)).toBeNull();
  });

  it('ignores anything it cannot make sense of', () => {
    for (const value of [undefined, '', 'soon', 'NaN', '-30', '1.5', '12abc', 'Mon, 99 Xxx']) {
      expect(parseRetryAfter(value, now, cap), String(value)).toBeNull();
    }
  });

  it('clamps to the cap, so a receiver does not set our retention policy', () => {
    expect(parseRetryAfter('1209600', now, cap)).toBe(cap);
    expect(parseRetryAfter('Fri, 26 Feb 2027 10:00:00 GMT', now, cap)).toBe(cap);
  });
});
