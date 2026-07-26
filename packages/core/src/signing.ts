import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

const SECRET_PREFIX = 'whsec_';
const DEFAULT_TOLERANCE_SECONDS = 5 * 60;

export class SignatureError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = 'SignatureError';
  }
}

/**
 * A type alias rather than an interface on purpose. Object type aliases get an
 * implicit index signature, so these headers can be handed to anything expecting
 * Record<string, string>. An interface cannot, which is a TypeScript subtlety that
 * only shows up at the call site.
 */
export type SignedHeaders = {
  'webhook-id': string;
  'webhook-timestamp': string;
  'webhook-signature': string;
};

export function generateSecret(): string {
  return SECRET_PREFIX + randomBytes(24).toString('base64');
}

/**
 * The secret is base64 after the prefix, and the decoded bytes are the HMAC key.
 * That is what the reference implementation does, and matching it is what makes
 * our signatures verifiable with the official libraries.
 */
function keyBytes(secret: string): Buffer {
  const raw = secret.startsWith(SECRET_PREFIX) ? secret.slice(SECRET_PREFIX.length) : secret;
  return Buffer.from(raw, 'base64');
}

function signatureFor(secret: string, signedContent: string): string {
  const digest = createHmac('sha256', keyBytes(secret))
    .update(signedContent, 'utf8')
    .digest('base64');
  return `v1,${digest}`;
}

export function sign(input: {
  id: string;
  timestamp: Date;
  payload: string;
  secrets: readonly string[];
}): SignedHeaders {
  if (input.secrets.length === 0) {
    throw new Error('sign needs at least one secret');
  }
  const seconds = Math.floor(input.timestamp.getTime() / 1000);
  const signedContent = `${input.id}.${String(seconds)}.${input.payload}`;

  return {
    'webhook-id': input.id,
    'webhook-timestamp': String(seconds),
    // Several signatures let a subscription rotate its secret with no gap, since
    // the receiver accepts while either key is still in play.
    'webhook-signature': input.secrets
      .map((secret) => signatureFor(secret, signedContent))
      .join(' '),
  };
}

function equals(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  return left.length === right.length && timingSafeEqual(left, right);
}

/**
 * The receiver side. It lives here so the hostile receiver in the tests exercises
 * the same code path a real consumer would.
 */
export function verify(input: {
  payload: string;
  headers: Record<string, string | undefined>;
  secret: string;
  now: Date;
  toleranceSeconds?: number;
}): void {
  const id = input.headers['webhook-id'];
  const timestamp = input.headers['webhook-timestamp'];
  const header = input.headers['webhook-signature'];
  if (id === undefined || timestamp === undefined || header === undefined) {
    throw new SignatureError('missing one of webhook-id, webhook-timestamp or webhook-signature');
  }

  const seconds = Number(timestamp);
  if (!Number.isInteger(seconds)) {
    throw new SignatureError('webhook-timestamp is not an integer');
  }
  const tolerance = input.toleranceSeconds ?? DEFAULT_TOLERANCE_SECONDS;
  const drift = Math.floor(input.now.getTime() / 1000) - seconds;
  if (drift > tolerance) {
    throw new SignatureError('message timestamp too old');
  }
  if (drift < -tolerance) {
    throw new SignatureError('message timestamp too new');
  }

  const expected = signatureFor(input.secret, `${id}.${timestamp}.${input.payload}`);
  // Unknown versions are skipped rather than rejected, so adding a scheme later
  // does not break receivers that only understand this one.
  const matched = header
    .split(' ')
    .some((part) => part.startsWith('v1,') && equals(part, expected));
  if (!matched) {
    throw new SignatureError('no matching signature');
  }
}

/**
 * The canonical body. Serialised once, and that exact string is both what gets
 * signed and what gets sent, because the receiver verifies over the bytes it
 * received.
 */
export function buildEnvelope(input: { type: string; occurredAt: Date; data: unknown }): string {
  return JSON.stringify({
    type: input.type,
    timestamp: input.occurredAt.toISOString(),
    data: input.data,
  });
}
