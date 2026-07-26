import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { Socket } from 'node:net';

export type ReceiverMode =
  | 'ok'
  | 'error500'
  | 'notFound'
  | 'tooManyRequests'
  | 'neverAnswers'
  | 'abruptClose'
  | 'redirectToPrivate'
  | 'hugeBody';

export interface ReceivedRequest {
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

export interface TestReceiver {
  url: string;
  setMode(mode: ReceiverMode): void;
  received: ReceivedRequest[];
  close(): Promise<void>;
}

/**
 * A receiver that misbehaves on demand. Real endpoints do all of this, and a
 * delivery pipeline that only ever meets a well behaved server is untested.
 */
export async function startTestReceiver(): Promise<TestReceiver> {
  let mode: ReceiverMode = 'ok';
  const received: ReceivedRequest[] = [];
  const sockets = new Set<Socket>();

  const server: Server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      received.push({ headers: request.headers, body: Buffer.concat(chunks).toString('utf8') });

      switch (mode) {
        case 'ok':
          response.writeHead(204).end();
          return;
        case 'error500':
          response.writeHead(500).end('boom');
          return;
        case 'notFound':
          response.writeHead(404).end('no such hook');
          return;
        case 'tooManyRequests':
          response.writeHead(429).end();
          return;
        case 'neverAnswers':
          // Deliberately no reply, so the delivery has to time out.
          return;
        case 'abruptClose':
          response.socket?.destroy();
          return;
        case 'redirectToPrivate':
          response.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data/' }).end();
          return;
        case 'hugeBody':
          response.writeHead(200, { 'content-type': 'text/plain' });
          // Far more than the read limit, to prove we never buffer it.
          for (let i = 0; i < 200; i += 1) {
            response.write('x'.repeat(64 * 1024));
          }
          response.end();
          return;
      }
    });
  });

  server.on('connection', (socket: Socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;

  return {
    url: `http://127.0.0.1:${String(port)}/hook`,
    setMode: (next) => {
      mode = next;
    },
    received,
    close: async () => {
      // Sockets left hanging by neverAnswers would keep the teardown waiting.
      for (const socket of sockets) {
        socket.destroy();
      }
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    },
  };
}
