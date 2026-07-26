export type Classification = 'success' | 'retryable' | 'permanent';

/** Ten seconds up to twelve hours, which spans more than a day over 14 attempts. */
export const DEFAULT_BACKOFF = { baseMs: 10_000, capMs: 43_200_000 } as const;

const RETRYABLE_STATUSES = new Set([408, 425, 429]);

export function classifyStatus(status: number): Classification {
  if (status >= 200 && status < 300) {
    return 'success';
  }
  if (status >= 500 || RETRYABLE_STATUSES.has(status)) {
    return 'retryable';
  }
  // Everything else, redirects and the rest of 4xx included, is the receiver
  // rejecting the message rather than being unavailable. Retrying will not help.
  return 'permanent';
}

/**
 * Matched by error name rather than by importing the classes, so this module has
 * no dependency on the network layer.
 */
const PERMANENT_NAMES = new Set(['BlockedAddressError', 'InvalidTargetError']);

/**
 * Anything unrecognised is retryable. A bug on our side should not silently drop
 * a customer delivery, and the attempt ceiling is what keeps that bounded.
 */
export function classifyError(error: unknown): { classification: Classification; reason: string } {
  if (!(error instanceof Error)) {
    return { classification: 'retryable', reason: String(error) };
  }
  if (PERMANENT_NAMES.has(error.name)) {
    return { classification: 'permanent', reason: error.message };
  }
  const code = (error as Error & { code?: unknown }).code;
  return {
    classification: 'retryable',
    reason: typeof code === 'string' ? code : error.message,
  };
}

/**
 * Full jitter, a uniform pick between zero and an exponentially growing ceiling.
 * The jitter is not decoration: without it every subscription that failed during
 * the same outage retries in the same instant.
 */
export function backoffMs(
  attempt: number,
  opts: { baseMs: number; capMs: number; random: () => number },
): number {
  if (!Number.isInteger(attempt) || attempt < 1) {
    throw new Error(`backoff attempt must be a positive integer, got ${String(attempt)}`);
  }
  const ceiling = Math.min(opts.capMs, opts.baseMs * 2 ** (attempt - 1));
  return Math.floor(opts.random() * ceiling);
}
