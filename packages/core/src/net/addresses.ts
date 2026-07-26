import ipaddr from 'ipaddr.js';

/**
 * An allow list rather than a block list. ipaddr.js already classifies every
 * address into a named range, so demanding routable public unicast costs nothing
 * and fails closed: a range assigned to the internet in the future is refused
 * until someone deliberately allows it.
 */
const ALLOWED_RANGES = new Set(['unicast']);

/**
 * Four decimal octets, no leading zeros, nothing shorter.
 *
 * ipaddr.js happily reads 1.2.3 as 1.2.0.3 and 0177.0.0.1 as octal, the way
 * inet_aton does. That looseness is a classic SSRF bypass, not because the parse
 * is wrong but because our checker and whatever finally opens the socket can
 * disagree about what the same string means. Demanding the canonical form
 * removes the disagreement.
 */
const STRICT_IPV4 = /^(0|[1-9]\d{0,2})(\.(0|[1-9]\d{0,2})){3}$/;

function hasCanonicalForm(ip: string): boolean {
  if (!ip.includes(':')) {
    return STRICT_IPV4.test(ip);
  }
  // An IPv4 mapped address carries dotted quad text after the last colon.
  const tail = ip.slice(ip.lastIndexOf(':') + 1);
  return !tail.includes('.') || STRICT_IPV4.test(tail);
}

export class BlockedAddressError extends Error {
  readonly address: string;
  readonly range: string;

  constructor(address: string, range: string) {
    super(`refusing to connect to ${address}, which is in the ${range} range`);
    this.name = 'BlockedAddressError';
    this.address = address;
    this.range = range;
  }
}

export function assertPublicAddress(ip: string): void {
  if (!ipaddr.isValid(ip) || !hasCanonicalForm(ip)) {
    throw new BlockedAddressError(ip, 'unparseable');
  }

  // process() unwraps IPv4 mapped IPv6, so ::ffff:127.0.0.1 is judged as the
  // loopback address it actually is.
  const range = ipaddr.process(ip).range();
  if (!ALLOWED_RANGES.has(range)) {
    throw new BlockedAddressError(ip, range);
  }
}

export function isPublicAddress(ip: string): boolean {
  try {
    assertPublicAddress(ip);
    return true;
  } catch {
    return false;
  }
}
