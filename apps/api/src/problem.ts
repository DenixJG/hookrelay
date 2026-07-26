import type { FastifyReply } from 'fastify';

export interface ProblemSpec {
  status: number;
  title: string;
  detail?: string;
  /** A URI reference. about:blank when there is nothing more specific to say. */
  type?: string;
}

/**
 * RFC 9457. The media type matters as much as the body: a client that sees
 * application/problem+json knows it is holding an error description and not the
 * resource it asked for.
 */
export function problem(reply: FastifyReply, spec: ProblemSpec): FastifyReply {
  return reply
    .status(spec.status)
    .type('application/problem+json')
    .send({
      type: spec.type ?? 'about:blank',
      title: spec.title,
      status: spec.status,
      ...(spec.detail === undefined ? {} : { detail: spec.detail }),
      instance: reply.request.url,
    });
}
