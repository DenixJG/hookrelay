import { describe, expect, it } from 'vitest';
import { assertPublicAddress, BlockedAddressError, isPublicAddress } from '../src/net/addresses.ts';

describe('isPublicAddress', () => {
  it('accepts ordinary public addresses', () => {
    for (const ip of ['1.1.1.1', '93.184.216.34', '8.8.8.8', '2606:4700:4700::1111']) {
      expect(isPublicAddress(ip), ip).toBe(true);
    }
  });

  it('blocks loopback, private, link local and reserved ranges', () => {
    const blocked = [
      '127.0.0.1',
      '127.0.0.53',
      '0.0.0.0',
      '10.0.0.1',
      '172.16.0.1',
      '172.31.255.254',
      '192.168.1.1',
      '169.254.169.254',
      '100.64.0.1',
      '224.0.0.1',
      '255.255.255.255',
      '::1',
      'fe80::1',
      'fc00::1',
      'fd00::1',
      '::',
    ];
    for (const ip of blocked) {
      expect(isPublicAddress(ip), ip).toBe(false);
    }
  });

  it('unwraps IPv4 mapped IPv6 before deciding', () => {
    // Without unwrapping this reads as an IPv6 unicast address and walks straight
    // through the check into the loopback interface.
    expect(isPublicAddress('::ffff:127.0.0.1')).toBe(false);
    expect(isPublicAddress('::ffff:10.0.0.1')).toBe(false);
    expect(isPublicAddress('::ffff:1.1.1.1')).toBe(true);
  });

  it('treats anything unparseable as blocked rather than guessing', () => {
    for (const junk of ['', 'localhost', 'not an ip', '999.1.1.1', '1.1.1.1.1', ' 1.1.1.1']) {
      expect(isPublicAddress(junk), junk).toBe(false);
    }
  });

  it('refuses the loose IPv4 notations used to slip past this kind of check', () => {
    // ipaddr.js reads all of these, the way inet_aton does. They are refused not
    // because the parse is wrong but because our checker and whatever opens the
    // socket could disagree about what the string means.
    for (const loose of [
      '1.2.3', // short form, parses as 1.2.0.3
      '127.1', // short form for loopback
      '0177.0.0.1', // octal for 127.0.0.1
      '010.0.0.1', // octal with a leading zero
      '2130706433', // decimal for 127.0.0.1
      '0x7f.0.0.1', // hexadecimal
    ]) {
      expect(isPublicAddress(loose), loose).toBe(false);
    }
  });

  it('still accepts the canonical dotted quad and full IPv6 forms', () => {
    expect(isPublicAddress('1.0.0.1')).toBe(true);
    expect(isPublicAddress('2001:4860:4860::8888')).toBe(true);
  });
});

describe('assertPublicAddress', () => {
  it('says which address and which range it refused', () => {
    try {
      assertPublicAddress('10.1.2.3');
      expect.unreachable('should have thrown');
    } catch (error) {
      expect(error).toBeInstanceOf(BlockedAddressError);
      const blocked = error as BlockedAddressError;
      expect(blocked.address).toBe('10.1.2.3');
      expect(blocked.range).toBe('private');
      expect(blocked.message).toMatch(/private/);
    }
  });

  it('passes a public address through silently', () => {
    expect(() => assertPublicAddress('1.1.1.1')).not.toThrow();
  });
});
