import { describe, expect, it } from 'vitest';
import { assertDeliverableUrl, InvalidTargetError } from '../src/net/deliver.ts';

describe('assertDeliverableUrl', () => {
  it('accepts an ordinary https url', () => {
    expect(assertDeliverableUrl('https://hooks.example.com/x', { allowHttp: false }).host).toBe(
      'hooks.example.com',
    );
  });

  it('keeps the query string, since it can carry a routing token', () => {
    const url = assertDeliverableUrl('https://hooks.example.com/x?t=1', { allowHttp: false });
    expect(url.search).toBe('?t=1');
  });

  it('refuses plain http unless it is allowed', () => {
    expect(() => assertDeliverableUrl('http://hooks.example.com/x', { allowHttp: false })).toThrow(
      InvalidTargetError,
    );
    expect(() =>
      assertDeliverableUrl('http://hooks.example.com/x', { allowHttp: true }),
    ).not.toThrow();
  });

  it('refuses schemes that are not http at all', () => {
    for (const url of [
      'file:///etc/passwd',
      'gopher://example.com',
      'ftp://example.com',
      'data:text/plain,hello',
    ]) {
      expect(() => assertDeliverableUrl(url, { allowHttp: true }), url).toThrow(InvalidTargetError);
    }
  });

  it('refuses credentials embedded in the url', () => {
    // They would end up in logs, and they are a classic way to confuse a parser
    // about where the host actually starts.
    expect(() =>
      assertDeliverableUrl('https://user:pass@hooks.example.com/x', { allowHttp: false }),
    ).toThrow(/credentials/i);
    expect(() =>
      assertDeliverableUrl('https://user@hooks.example.com/x', { allowHttp: false }),
    ).toThrow(/credentials/i);
  });

  it('refuses something that is not a url', () => {
    for (const junk of ['', 'not a url', '://x', 'https://']) {
      expect(() => assertDeliverableUrl(junk, { allowHttp: true }), junk).toThrow(
        InvalidTargetError,
      );
    }
  });

  it('keeps the query string, since it can carry a routing token', () => {
    expect(assertDeliverableUrl('https://h.example.com/x?t=1', { allowHttp: false }).search).toBe(
      '?t=1',
    );
  });
});
