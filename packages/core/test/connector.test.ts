import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Agent } from 'undici';
import { createSafeConnector } from '../src/net/connector.js';

let server: Server;
let port = 0;

beforeAll(async () => {
  server = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/plain' }).end('ok');
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  port = typeof address === 'object' && address !== null ? address.port : 0;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
});

describe('createSafeConnector', () => {
  it('refuses a hostname that resolves to a blocked address', async () => {
    const agent = new Agent({
      connect: createSafeConnector({ resolve: () => Promise.resolve(['127.0.0.1']) }),
    });
    await expect(
      agent.request({ origin: 'http://receiver.test', path: '/', method: 'GET' }),
    ).rejects.toThrow(/refusing to connect/i);
    await agent.close();
  });

  it('refuses when only one of several addresses is blocked', async () => {
    // A name answering with a public and a private address is exactly how this
    // attack is staged, so one bad answer poisons the whole name.
    const agent = new Agent({
      connect: createSafeConnector({
        resolve: () => Promise.resolve(['93.184.216.34', '169.254.169.254']),
      }),
    });
    await expect(
      agent.request({ origin: 'http://receiver.test', path: '/', method: 'GET' }),
    ).rejects.toThrow(/169\.254\.169\.254/);
    await agent.close();
  });

  it('refuses a hostname that resolves to nothing', async () => {
    const agent = new Agent({
      connect: createSafeConnector({ resolve: () => Promise.resolve([]) }),
    });
    await expect(
      agent.request({ origin: 'http://receiver.test', path: '/', method: 'GET' }),
    ).rejects.toThrow(/unresolved/i);
    await agent.close();
  });

  it('connects to the address it validated, not to the hostname', async () => {
    // The decisive test for pinning. The hostname is under .invalid, which no
    // resolver will ever answer, so this can only succeed if the connector used
    // the address our resolve returned instead of resolving again itself.
    const agent = new Agent({
      connect: createSafeConnector({
        resolve: () => Promise.resolve(['127.0.0.1']),
        assertAddress: () => undefined,
      }),
    });
    const response = await agent.request({
      origin: `http://pinned.invalid:${String(port)}`,
      path: '/',
      method: 'GET',
    });
    expect(response.statusCode).toBe(200);
    await response.body.dump();
    await agent.close();
  });

  it('uses the real resolver when none is injected, and still refuses localhost', async () => {
    const agent = new Agent({ connect: createSafeConnector() });
    await expect(
      agent.request({ origin: `http://localhost:${String(port)}`, path: '/', method: 'GET' }),
    ).rejects.toThrow(/refusing to connect/i);
    await agent.close();
  });

  it('surfaces a resolver failure instead of swallowing it', async () => {
    const agent = new Agent({
      connect: createSafeConnector({ resolve: () => Promise.reject(new Error('dns exploded')) }),
    });
    await expect(
      agent.request({ origin: 'http://receiver.test', path: '/', method: 'GET' }),
    ).rejects.toThrow(/dns exploded/);
    await agent.close();
  });
});
