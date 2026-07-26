import { Agent } from 'undici';
import { classifyError, classifyStatus, type Classification } from '../delivery/policy.ts';
import { parseRetryAfter } from '../delivery/retry-after.ts';
import { createSafeConnector, type SafeConnectorOptions } from './connector.ts';

export class InvalidTargetError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = 'InvalidTargetError';
  }
}

export function assertDeliverableUrl(raw: string, opts: { allowHttp: boolean }): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new InvalidTargetError(`target is not a url: ${raw}`);
  }
  const allowed = opts.allowHttp ? ['https:', 'http:'] : ['https:'];
  if (!allowed.includes(url.protocol)) {
    throw new InvalidTargetError(`target scheme ${url.protocol} is not allowed`);
  }
  if (url.username !== '' || url.password !== '') {
    throw new InvalidTargetError('target must not carry credentials');
  }
  if (url.hostname === '') {
    throw new InvalidTargetError('target has no host');
  }
  return url;
}

export interface DeliveryRequest {
  url: string;
  headers: Record<string, string>;
  body: string;
}

export interface DeliveryOutcome {
  classification: Classification;
  status: number | null;
  reason: string | null;
  durationMs: number;
  /**
   * What the receiver asked for in Retry-After, in milliseconds, or null. Reading
   * the header belongs here. Deciding whether to obey it belongs to the caller.
   */
  retryAfterMs: number | null;
  /** First bytes of what the receiver answered, for the attempt record. */
  responseSnippet: string | null;
}

export interface DelivererOptions {
  allowHttp: boolean;
  timeoutMs: number;
  /** Bytes of response body read before the rest is discarded. */
  responseLimitBytes?: number;
  /** Longest wait a receiver can ask for through Retry-After. */
  retryAfterCapMs?: number;
  connector?: SafeConnectorOptions;
  now?: () => number;
}

export type Deliverer = (request: DeliveryRequest) => Promise<DeliveryOutcome>;

export function createDeliverer(opts: DelivererOptions): Deliverer {
  const agent = new Agent({
    connect: createSafeConnector(opts.connector ?? {}),
    headersTimeout: opts.timeoutMs,
    bodyTimeout: opts.timeoutMs,
    // One connection per destination, so a slow receiver cannot occupy the pool.
    connections: 1,
    pipelining: 0,
  });
  const limit = opts.responseLimitBytes ?? 8 * 1024;
  const retryAfterCap = opts.retryAfterCapMs ?? 12 * 60 * 60 * 1000;
  const clock = opts.now ?? ((): number => Date.now());

  return async (request) => {
    const startedAt = clock();

    try {
      const url = assertDeliverableUrl(request.url, { allowHttp: opts.allowHttp });
      // Redirects are not followed. undici leaves them alone unless the redirect
      // interceptor is composed in, and composing it would be the bug: a redirect
      // is the simplest way around any target validation.
      const response = await agent.request({
        origin: url.origin,
        path: `${url.pathname}${url.search}`,
        method: 'POST',
        headers: { ...request.headers, 'content-type': 'application/json' },
        body: request.body,
      });

      // A bounded read, because what the receiver said is the most useful thing
      // to have when investigating a failure, and a receiver answering with a
      // gigabyte must not be able to make us buffer it.
      let snippet: string | null = null;
      try {
        const chunks: Buffer[] = [];
        let total = 0;
        for await (const chunk of response.body) {
          chunks.push(Buffer.from(chunk as Uint8Array));
          total += chunks[chunks.length - 1]!.length;
          if (total >= limit) {
            break;
          }
        }
        snippet = Buffer.concat(chunks).subarray(0, limit).toString('utf8');
      } catch {
        // The status is already in hand, and failing to read changes nothing.
      }
      // Whatever is left has to go or the connection never frees up.
      try {
        await response.body.dump({ limit: 0 });
      } catch {
        // Already consumed or already destroyed.
      }

      const retryAfter = response.headers['retry-after'];
      return {
        classification: classifyStatus(response.statusCode),
        status: response.statusCode,
        reason: null,
        durationMs: clock() - startedAt,
        retryAfterMs: parseRetryAfter(
          Array.isArray(retryAfter) ? retryAfter[0] : retryAfter,
          new Date(clock()),
          retryAfterCap,
        ),
        responseSnippet: snippet,
      };
    } catch (error) {
      const { classification, reason } = classifyError(error);
      return {
        classification,
        status: null,
        reason,
        durationMs: clock() - startedAt,
        retryAfterMs: null,
        responseSnippet: null,
      };
    }
  };
}
