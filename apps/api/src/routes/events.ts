import { claimIdempotency, completeIdempotency, fingerprintOf, ingestEvent } from '@hookrelay/core';
import { currentTraceparent } from '@hookrelay/telemetry';
import { Type } from '@sinclair/typebox';
import type { FastifyPluginAsync } from 'fastify';
import { problem } from '../problem.ts';
import type { RouteDeps } from '../server.ts';

/** How long a reservation left behind by a dead process blocks the same key. */
const IDEMPOTENCY_TAKEOVER_MS = 60_000;

const EventBody = Type.Object(
  {
    type: Type.String({ minLength: 1, maxLength: 255, pattern: '^[a-z0-9]+(\\.[a-z0-9]+)*$' }),
    data: Type.Unknown(),
  },
  { additionalProperties: false },
);

export const eventRoutes: FastifyPluginAsync<RouteDeps> = async (app, deps) => {
  app.post<{ Body: { type: string; data: unknown } }>(
    '/v1/events',
    { schema: { body: EventBody }, preHandler: deps.requireTenant },
    async (request, reply) => {
      const key = request.headers['idempotency-key'];
      if (typeof key !== 'string' || key === '') {
        return problem(reply, {
          status: 400,
          title: 'Bad Request',
          detail: 'The Idempotency-Key header is required',
        });
      }

      const now = deps.now();
      const decision = await claimIdempotency(deps.pool, {
        tenantId: request.tenantId,
        key,
        fingerprint: fingerprintOf(request.rawBody),
        now,
        takeoverAfterMs: IDEMPOTENCY_TAKEOVER_MS,
      });

      if (decision.kind === 'mismatch') {
        return problem(reply, {
          status: 422,
          title: 'Unprocessable Content',
          detail: 'This Idempotency-Key was already used with a different request body',
        });
      }
      if (decision.kind === 'in_flight') {
        return problem(reply, {
          status: 409,
          title: 'Conflict',
          detail: 'A request with this Idempotency-Key is still being processed',
        });
      }
      if (decision.kind === 'replay') {
        return reply.status(decision.status).send(decision.body);
      }

      const traceparent = currentTraceparent();
      const result = await ingestEvent(
        { pool: deps.pool, queue: deps.queue },
        {
          tenantId: request.tenantId,
          type: request.body.type,
          data: request.body.data,
          now,
          ...(traceparent === undefined ? {} : { traceparent }),
        },
      );

      await completeIdempotency(deps.pool, {
        tenantId: request.tenantId,
        key,
        status: 202,
        response: result,
      });

      return reply.status(202).send(result);
    },
  );
};
