/**
 * The harness paces production itself now. It writes one line per dispatch token to the
 * adapter's stdin:
 *
 *     ENQUEUE <n>
 *
 * where n is how many jobs to insert through the bulk path in one call. Tokens arrive
 * about every PRODUCER_BATCH_MS. Moving the pacing into the harness means every adapter
 * stops re-implementing the same credit arithmetic, which is where at least one adapter
 * got it wrong and under metered its offered load by a fifth without anybody noticing.
 *
 * PRODUCER_PACING=adapter puts the local loop back, and that path still needs the
 * arithmetic in rate.ts.
 */
const TOKEN = /^ENQUEUE\s+(\d+)$/;

/**
 * The count in a token line, or null for anything else.
 *
 * Anything unrecognised is ignored rather than throwing. The harness owns this stream and
 * may grow other verbs on it, and an adapter that dies on a line it does not know would
 * fail the run over a protocol addition that did not concern it.
 */
export function parseEnqueueToken(line: string): number | null {
  const match = TOKEN.exec(line.trim());
  if (match === null) {
    return null;
  }
  const count = Number(match[1]);
  return Number.isSafeInteger(count) ? count : null;
}
