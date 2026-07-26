import { lookup } from 'node:dns/promises';
import { buildConnector } from 'undici';
import { assertPublicAddress, BlockedAddressError } from './addresses.js';

export interface SafeConnectorOptions {
  connectTimeoutMs?: number;
  /** Injected in tests. Returns every address the name answers with. */
  resolve?: (hostname: string) => Promise<string[]>;
  /** Injected in tests. Defaults to the public address check. */
  assertAddress?: (ip: string) => void;
}

async function defaultResolve(hostname: string): Promise<string[]> {
  const answers = await lookup(hostname, { all: true, verbatim: true });
  return answers.map((answer) => answer.address);
}

/**
 * undici ignores Node's http.Agent and resolves the hostname again when it opens
 * the socket, which silently defeats the usual resolve once and pin the address
 * defence. The fix is to own the connect step: resolve here, check every answer,
 * and hand the base connector an address rather than a name. servername keeps SNI
 * and certificate validation pointed at the original hostname.
 */
export function createSafeConnector(opts: SafeConnectorOptions = {}): buildConnector.connector {
  const base = buildConnector({ timeout: opts.connectTimeoutMs ?? 3_000 });
  const resolve = opts.resolve ?? defaultResolve;
  const assertAddress = opts.assertAddress ?? assertPublicAddress;

  return (options, callback) => {
    void (async () => {
      try {
        const addresses = await resolve(options.hostname);
        if (addresses.length === 0) {
          throw new BlockedAddressError(options.hostname, 'unresolved');
        }
        // Every answer has to pass, not just the one we pick.
        for (const address of addresses) {
          assertAddress(address);
        }
        base(
          {
            ...options,
            hostname: addresses[0]!,
            servername: options.servername ?? options.hostname,
          },
          callback,
        );
      } catch (error) {
        callback(error instanceof Error ? error : new Error(String(error)), null);
      }
    })();
  };
}
