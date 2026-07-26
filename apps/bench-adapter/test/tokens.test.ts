import { describe, expect, it } from 'vitest';
import { parseEnqueueToken } from '../src/tokens.ts';

describe('parseEnqueueToken', () => {
  it('reads the count out of a token line', () => {
    expect(parseEnqueueToken('ENQUEUE 128')).toBe(128);
  });

  it('tolerates the whitespace a line based protocol picks up', () => {
    expect(parseEnqueueToken('  ENQUEUE   7\r\n')).toBe(7);
  });

  it('accepts a token asking for nothing', () => {
    expect(parseEnqueueToken('ENQUEUE 0')).toBe(0);
  });

  it('ignores a verb it does not know instead of dying', () => {
    // The harness owns this stream and may grow other verbs on it. An adapter that
    // throws on an unknown line would fail the run over a protocol addition that did
    // not concern it.
    expect(parseEnqueueToken('PAUSE')).toBeNull();
    expect(parseEnqueueToken('ENQUEUE')).toBeNull();
    expect(parseEnqueueToken('')).toBeNull();
  });

  it('refuses anything that is not a plain count', () => {
    expect(parseEnqueueToken('ENQUEUE -5')).toBeNull();
    expect(parseEnqueueToken('ENQUEUE 1.5')).toBeNull();
    expect(parseEnqueueToken('ENQUEUE 0x10')).toBeNull();
    expect(parseEnqueueToken('ENQUEUE 12 34')).toBeNull();
  });

  it('refuses a count too large to be an exact integer', () => {
    // Past 2^53 the arithmetic that adds this to the outstanding debt stops being exact,
    // and a producer that quietly loses count is the failure this whole file exists to
    // avoid.
    expect(parseEnqueueToken('ENQUEUE 9007199254740993')).toBeNull();
  });
});
