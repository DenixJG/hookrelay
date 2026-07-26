/** Only digits, so 1.5, -30 and 12abc are all rejected rather than rounded. */
const DELAY_SECONDS = /^\d+$/;

/**
 * Reads the Retry-After header, which is defined as either a number of seconds or
 * an HTTP date. The integer form is tried first because it is overwhelmingly the
 * more common one.
 *
 * Returns milliseconds to wait, or null when there is nothing usable. A value in
 * the past, a negative number, or anything unparseable yields null rather than
 * zero, so a receiver with a broken clock cannot schedule an immediate retry loop
 * against us. The result is clamped, because a receiver asking for two weeks does
 * not get to set our retention policy.
 */
export function parseRetryAfter(
  value: string | undefined,
  now: Date,
  capMs: number,
): number | null {
  if (value === undefined) {
    return null;
  }
  const trimmed = value.trim();
  if (trimmed === '') {
    return null;
  }

  if (DELAY_SECONDS.test(trimmed)) {
    return Math.min(capMs, Number(trimmed) * 1000);
  }

  const at = Date.parse(trimmed);
  if (Number.isNaN(at)) {
    return null;
  }
  const waitMs = at - now.getTime();
  if (waitMs <= 0) {
    return null;
  }
  return Math.min(capMs, waitMs);
}
