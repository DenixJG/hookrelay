import { describe, expect, it } from 'vitest';
import { assertSchemaName } from '../src/identifiers.ts';

describe('assertSchemaName', () => {
  it('accepts plain lowercase identifiers', () => {
    expect(() => assertSchemaName('public')).not.toThrow();
    expect(() => assertSchemaName('steadyq_test_1')).not.toThrow();
    expect(() => assertSchemaName('_private')).not.toThrow();
  });

  it('rejects anything that could break out of an identifier', () => {
    for (const bad of ['public; drop table x', 'Public', 'a-b', '1abc', '', 'a'.repeat(64), 'ñ']) {
      expect(() => assertSchemaName(bad)).toThrow(/schema name/i);
    }
  });
});
