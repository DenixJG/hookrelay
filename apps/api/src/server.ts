import type { Config } from '@hookrelay/core';
import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import Fastify, {
  type FastifyError,
  type FastifyInstance,
  type preHandlerAsyncHookHandler,
} from 'fastify';
import type { Pool } from 'pg';
import type { Queue } from 'steadyq';
import { makeRequireTenant } from './auth.ts';
import { problem } from './problem.ts';
import { adminRoutes } from './routes/admin.ts';
import { eventRoutes } from './routes/events.ts';
import { subscriptionRoutes } from './routes/subscriptions.ts';

declare module 'fastify' {
  interface FastifyRequest {
    tenantId: string;
    rawBody: string;
  }
}

export interface ServerDeps {
  config: Config;
  pool: Pool;
  queue: Queue;
  now: () => Date;
}

export interface RouteDeps extends ServerDeps {
  requireTenant: preHandlerAsyncHookHandler;
}

export async function buildServer(deps: ServerDeps): Promise<FastifyInstance> {
  const app = Fastify({
    logger: { level: deps.config.logLevel },
    bodyLimit: deps.config.maxEventBytes,
    ajv: {
      customOptions: {
        // Fastify defaults to coercing types and quietly deleting unknown
        // properties. Both are wrong here: a numeric event type would arrive as
        // the string "42", and an unexpected field would vanish instead of being
        // reported. An API should refuse malformed input, not reinterpret it.
        coerceTypes: false,
        removeAdditional: false,
      },
    },
  }).withTypeProvider<TypeBoxTypeProvider>();

  app.decorateRequest('tenantId', '');
  app.decorateRequest('rawBody', '');

  // The raw text is kept because the idempotency fingerprint has to be taken over
  // the exact bytes the client sent, not over a reserialised object.
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (request, body, done) => {
    request.rawBody = body as string;
    try {
      done(null, JSON.parse(body as string));
    } catch {
      // Without a status the error handler would call this a server fault, and a
      // body the client typed badly is not our fault.
      const invalid = new Error('body is not valid JSON') as Error & { statusCode: number };
      invalid.statusCode = 400;
      done(invalid, undefined);
    }
  });

  app.setErrorHandler(async (error: FastifyError, request, reply) => {
    const status = error.statusCode ?? 500;
    if (status >= 500) {
      request.log.error({ err: error }, 'request failed');
      return problem(reply, { status: 500, title: 'Internal Server Error' });
    }
    return problem(reply, {
      status,
      title: status === 413 ? 'Content Too Large' : 'Bad Request',
      detail: error.message,
    });
  });

  app.setNotFoundHandler(async (_request, reply) =>
    problem(reply, { status: 404, title: 'Not Found' }),
  );

  app.get('/healthz', async () => {
    await deps.pool.query('SELECT 1');
    return { status: 'ok' };
  });

  const routeDeps: RouteDeps = { ...deps, requireTenant: makeRequireTenant(deps.pool) };
  await app.register(adminRoutes, routeDeps);
  await app.register(eventRoutes, routeDeps);
  await app.register(subscriptionRoutes, routeDeps);

  return app;
}
