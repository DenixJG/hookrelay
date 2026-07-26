import {
  DELIVERY_QUEUE,
  getDelivery,
  InvalidCursorError,
  listDeliveries,
  retryDeliveries,
  retryDelivery,
  withTransaction,
  type Delivery,
  type DeliveryJobPayload,
  type DeliveryState,
} from '@hookrelay/core';
import { Type } from '@sinclair/typebox';
import type { FastifyPluginAsync } from 'fastify';
import type { PoolClient } from 'pg';
import { problem } from '../problem.ts';
import type { RouteDeps } from '../server.ts';

const MAX_LIMIT = 100;
const DEFAULT_LIMIT = 25;
const MAX_BULK = 500;

/**
 * Query values arrive as strings and type coercion is off, so numbers are declared
 * as digit strings and parsed here. Turning coercion back on would also make the
 * request bodies permissive, and refusing malformed input matters more there.
 */
const ListQuery = Type.Object(
  {
    state: Type.Optional(
      Type.Union([
        Type.Literal('pending'),
        Type.Literal('delivered'),
        Type.Literal('failed'),
        Type.Literal('dead'),
      ]),
    ),
    subscriptionId: Type.Optional(Type.String({ format: 'uuid' })),
    limit: Type.Optional(Type.String({ pattern: '^[1-9][0-9]{0,2}$' })),
    cursor: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
  },
  { additionalProperties: false },
);

const IdParam = Type.Object(
  { id: Type.String({ format: 'uuid' }) },
  { additionalProperties: false },
);

const BulkRetryBody = Type.Object(
  {
    subscriptionId: Type.Optional(Type.String({ format: 'uuid' })),
    since: Type.Optional(Type.String({ format: 'date-time' })),
    limit: Type.Optional(Type.Integer({ minimum: 1, maximum: MAX_BULK })),
  },
  { additionalProperties: false },
);

export const adminRoutes: FastifyPluginAsync<RouteDeps> = async (app, deps) => {
  /** Re-enqueues inside the transaction that changed the state, as the ingest does. */
  function enqueueInto(client: PoolClient, tenantId: string) {
    return async (delivery: Delivery): Promise<void> => {
      await deps.queue.enqueue(
        DELIVERY_QUEUE,
        { deliveryId: delivery.id, tenantId } satisfies DeliveryJobPayload,
        { dedupeKey: delivery.id, partitionKey: delivery.subscriptionId, executor: client },
      );
    };
  }

  app.get<{
    Querystring: {
      state?: DeliveryState;
      subscriptionId?: string;
      limit?: string;
      cursor?: string;
    };
  }>(
    '/v1/deliveries',
    { schema: { querystring: ListQuery }, preHandler: deps.requireTenant },
    async (request, reply) => {
      const limit = Math.min(MAX_LIMIT, Number(request.query.limit ?? DEFAULT_LIMIT));
      try {
        return await listDeliveries(deps.pool, {
          tenantId: request.tenantId,
          limit,
          ...(request.query.state === undefined ? {} : { state: request.query.state }),
          ...(request.query.subscriptionId === undefined
            ? {}
            : { subscriptionId: request.query.subscriptionId }),
          ...(request.query.cursor === undefined ? {} : { cursor: request.query.cursor }),
        });
      } catch (error) {
        if (error instanceof InvalidCursorError) {
          return problem(reply, { status: 400, title: 'Bad Request', detail: error.message });
        }
        throw error;
      }
    },
  );

  app.post<{ Body: { subscriptionId?: string; since?: string; limit?: number } }>(
    '/v1/deliveries/retry',
    { schema: { body: BulkRetryBody }, preHandler: deps.requireTenant },
    async (request) =>
      withTransaction(deps.pool, async (client) =>
        retryDeliveries(client, enqueueInto(client, request.tenantId), {
          tenantId: request.tenantId,
          limit: request.body.limit ?? MAX_BULK,
          now: deps.now(),
          ...(request.body.subscriptionId === undefined
            ? {}
            : { subscriptionId: request.body.subscriptionId }),
          ...(request.body.since === undefined ? {} : { since: new Date(request.body.since) }),
        }),
      ),
  );

  app.get<{ Params: { id: string } }>(
    '/v1/deliveries/:id',
    { schema: { params: IdParam }, preHandler: deps.requireTenant },
    async (request, reply) => {
      const found = await getDelivery(deps.pool, request.tenantId, request.params.id);
      if (found === null) {
        return problem(reply, { status: 404, title: 'Not Found' });
      }
      return found;
    },
  );

  app.post<{ Params: { id: string } }>(
    '/v1/deliveries/:id/retry',
    { schema: { params: IdParam }, preHandler: deps.requireTenant },
    async (request, reply) => {
      const outcome = await withTransaction(deps.pool, async (client) =>
        retryDelivery(client, enqueueInto(client, request.tenantId), {
          tenantId: request.tenantId,
          id: request.params.id,
          now: deps.now(),
        }),
      );

      if (outcome.kind === 'not-found') {
        return problem(reply, { status: 404, title: 'Not Found' });
      }
      if (outcome.kind === 'already-pending') {
        return problem(reply, {
          status: 409,
          title: 'Conflict',
          detail:
            'This delivery is not waiting for anyone. A pending delivery already has a retry scheduled, and a delivered one needs no retry.',
        });
      }
      return reply.status(202).send(outcome.delivery);
    },
  );
};
