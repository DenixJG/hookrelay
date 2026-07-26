import { createSubscription, listSubscriptions } from '@hookrelay/core';
import { Type } from '@sinclair/typebox';
import type { FastifyPluginAsync } from 'fastify';
import type { RouteDeps } from '../server.ts';

const SubscriptionBody = Type.Object(
  {
    url: Type.String({ minLength: 1, maxLength: 2048 }),
    eventTypes: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 255 }))),
  },
  { additionalProperties: false },
);

export const subscriptionRoutes: FastifyPluginAsync<RouteDeps> = async (app, deps) => {
  app.post<{ Body: { url: string; eventTypes?: string[] } }>(
    '/v1/subscriptions',
    { schema: { body: SubscriptionBody }, preHandler: deps.requireTenant },
    async (request, reply) => {
      // The url is validated inside createSubscription, which is the check that
      // decides. The schema above only bounds the shape and the length.
      const created = await createSubscription(deps.pool, {
        tenantId: request.tenantId,
        url: request.body.url,
        eventTypes: request.body.eventTypes ?? [],
        now: deps.now(),
        allowHttp: deps.config.unsafeAllowLocalTargets,
      });
      return reply.status(201).send(created);
    },
  );

  app.get('/v1/subscriptions', { preHandler: deps.requireTenant }, async (request) => ({
    subscriptions: await listSubscriptions(deps.pool, request.tenantId),
  }));
};
