import { describe, expect, it } from 'vitest';
import { Webhook } from 'standardwebhooks';
import { generateSecret, sign } from '../src/signing.ts';

const id = 'msg_2KWPBgLlAfxdpx2AI54pPJ85f4W';
const payload = '{"type":"contact.created","timestamp":"2026-07-26T10:00:00.000Z","data":{}}';

/**
 * The independent check. standardwebhooks is a development dependency whose only
 * job is to be the arbiter of conformance, so these live in their own file and it
 * is obvious at a glance which assertions come from outside this repo.
 */
describe('Standard Webhooks conformance', () => {
  it('signatures we produce verify with the official library', () => {
    const secret = generateSecret();
    const headers = sign({ id, timestamp: new Date(), payload, secrets: [secret] });

    expect(() => new Webhook(secret).verify(payload, headers)).not.toThrow();
  });

  it('the official library rejects a payload we did not sign', () => {
    const secret = generateSecret();
    const headers = sign({ id, timestamp: new Date(), payload, secrets: [secret] });

    expect(() => new Webhook(secret).verify(`${payload}x`, headers)).toThrow();
  });

  it('the official library accepts either key while a rotation is in flight', () => {
    const outgoing = generateSecret();
    const incoming = generateSecret();
    const headers = sign({ id, timestamp: new Date(), payload, secrets: [outgoing, incoming] });

    expect(() => new Webhook(outgoing).verify(payload, headers)).not.toThrow();
    expect(() => new Webhook(incoming).verify(payload, headers)).not.toThrow();
    expect(() => new Webhook(generateSecret()).verify(payload, headers)).toThrow();
  });

  it('the official library rejects a signature outside its own tolerance', () => {
    const secret = generateSecret();
    const stale = new Date(Date.now() - 10 * 60 * 1000);
    const headers = sign({ id, timestamp: stale, payload, secrets: [secret] });

    expect(() => new Webhook(secret).verify(payload, headers)).toThrow();
  });
});
