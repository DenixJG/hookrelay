import { resolveApiKey } from '@hookrelay/core';
import type { FastifyReply, FastifyRequest, preHandlerAsyncHookHandler } from 'fastify';
import type { Pool } from 'pg';
import { problem } from './problem.ts';

function bearer(request: FastifyRequest): string {
  const header = request.headers.authorization ?? '';
  return header.startsWith('Bearer ') ? header.slice('Bearer '.length) : '';
}

/**
 * Resolves the API key to a tenant and hangs it on the request. Every route that
 * touches tenant data uses this, and nothing downstream ever reads a tenant from
 * the request body.
 */
export function makeRequireTenant(pool: Pool): preHandlerAsyncHookHandler {
  return async function requireTenant(request: FastifyRequest, reply: FastifyReply) {
    const resolved = await resolveApiKey(pool, bearer(request));
    if (resolved === null) {
      await problem(reply, {
        status: 401,
        title: 'Unauthorized',
        detail: 'Missing or unknown API key',
      });
      return reply;
    }
    request.tenantId = resolved.tenantId;
    return undefined;
  };
}
