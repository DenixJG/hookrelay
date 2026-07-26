import { describe, expect, it } from 'vitest';
import { buildEnvelope, generateSecret, sign, SignatureError, verify } from '../src/signing.js';

const secret = 'whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw';
const id = 'msg_2KWPBgLlAfxdpx2AI54pPJ85f4W';
const timestamp = new Date('2026-07-26T10:00:00.000Z');
const payload = '{"type":"contact.created","timestamp":"2026-07-26T10:00:00.000Z","data":{}}';

describe('sign', () => {
  it('produces the three headers with a v1 signature', () => {
    const headers = sign({ id, timestamp, payload, secrets: [secret] });
    expect(headers['webhook-id']).toBe(id);
    expect(headers['webhook-timestamp']).toBe(String(Math.floor(timestamp.getTime() / 1000)));
    expect(headers['webhook-signature']).toMatch(/^v1,[A-Za-z0-9+/]+=*$/);
  });

  it('is deterministic for the same inputs', () => {
    const a = sign({ id, timestamp, payload, secrets: [secret] });
    const b = sign({ id, timestamp, payload, secrets: [secret] });
    expect(a['webhook-signature']).toBe(b['webhook-signature']);
  });

  it('changes when any signed component changes', () => {
    const base = sign({ id, timestamp, payload, secrets: [secret] })['webhook-signature'];
    expect(
      sign({ id: 'msg_other', timestamp, payload, secrets: [secret] })['webhook-signature'],
    ).not.toBe(base);
    expect(
      sign({ id, timestamp: new Date(timestamp.getTime() + 1000), payload, secrets: [secret] })[
        'webhook-signature'
      ],
    ).not.toBe(base);
    expect(
      sign({ id, timestamp, payload: `${payload} `, secrets: [secret] })['webhook-signature'],
    ).not.toBe(base);
  });

  it('emits one space delimited signature per secret, for key rotation', () => {
    const second = generateSecret();
    const headers = sign({ id, timestamp, payload, secrets: [secret, second] });
    const parts = headers['webhook-signature'].split(' ');
    expect(parts).toHaveLength(2);
    expect(parts.every((part) => part.startsWith('v1,'))).toBe(true);
    expect(parts[0]).not.toBe(parts[1]);
  });

  it('refuses to sign with no secret at all', () => {
    expect(() => sign({ id, timestamp, payload, secrets: [] })).toThrow(/at least one secret/i);
  });
});

describe('generateSecret', () => {
  it('carries the whsec prefix and decodes to 24 bytes', () => {
    const generated = generateSecret();
    expect(generated.startsWith('whsec_')).toBe(true);
    expect(Buffer.from(generated.slice('whsec_'.length), 'base64')).toHaveLength(24);
  });

  it('does not repeat', () => {
    expect(new Set(Array.from({ length: 50 }, () => generateSecret())).size).toBe(50);
  });
});

describe('verify', () => {
  function headersFor(when: Date): Record<string, string> {
    return sign({ id, timestamp: when, payload, secrets: [secret] });
  }

  it('accepts a signature it just produced', () => {
    expect(() =>
      verify({ payload, headers: headersFor(timestamp), secret, now: timestamp }),
    ).not.toThrow();
  });

  it('accepts one signature out of several, which is what rotation needs', () => {
    const outgoing = generateSecret();
    const headers = sign({ id, timestamp, payload, secrets: [outgoing, secret] });
    expect(() => verify({ payload, headers, secret, now: timestamp })).not.toThrow();
  });

  it('rejects a tampered payload', () => {
    expect(() =>
      verify({ payload: `${payload}x`, headers: headersFor(timestamp), secret, now: timestamp }),
    ).toThrow(SignatureError);
  });

  it('rejects a signature made with another secret', () => {
    expect(() =>
      verify({ payload, headers: headersFor(timestamp), secret: generateSecret(), now: timestamp }),
    ).toThrow(/no matching signature/i);
  });

  it('rejects a timestamp outside the five minute tolerance, in both directions', () => {
    const headers = headersFor(timestamp);
    expect(() =>
      verify({ payload, headers, secret, now: new Date(timestamp.getTime() + 301_000) }),
    ).toThrow(/too old/i);
    expect(() =>
      verify({ payload, headers, secret, now: new Date(timestamp.getTime() - 301_000) }),
    ).toThrow(/too new/i);
    expect(() =>
      verify({ payload, headers, secret, now: new Date(timestamp.getTime() + 299_000) }),
    ).not.toThrow();
  });

  it('rejects a header set that is missing pieces', () => {
    expect(() => verify({ payload, headers: {}, secret, now: timestamp })).toThrow(/missing/i);
  });

  it('rejects a timestamp that is not an integer', () => {
    const headers = { ...headersFor(timestamp), 'webhook-timestamp': 'not-a-number' };
    expect(() => verify({ payload, headers, secret, now: timestamp })).toThrow(/integer/i);
  });

  it('ignores signature versions it does not understand', () => {
    const headers = headersFor(timestamp);
    headers['webhook-signature'] = `v9,nonsense ${headers['webhook-signature']}`;
    expect(() => verify({ payload, headers, secret, now: timestamp })).not.toThrow();
  });
});

describe('buildEnvelope', () => {
  it('emits type, an ISO 8601 timestamp and data, in that order', () => {
    expect(
      buildEnvelope({ type: 'contact.created', occurredAt: timestamp, data: { id: 42 } }),
    ).toBe('{"type":"contact.created","timestamp":"2026-07-26T10:00:00.000Z","data":{"id":42}}');
  });
});
