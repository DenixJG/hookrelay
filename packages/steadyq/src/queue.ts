import { assertSchemaName } from './identifiers.js';
import { claim, type ClaimContext, type ClaimOptions } from './claim.js';
import { enqueue, type EnqueueContext } from './enqueue.js';
import type { EnqueueOptions, EnqueueResult, Job, QueueOptions } from './types.js';

export interface Queue {
  enqueue(queue: string, payload: unknown, opts?: EnqueueOptions): Promise<EnqueueResult>;
  claim(queue: string, opts: ClaimOptions): Promise<Job[]>;
}

export function createQueue(opts: QueueOptions): Queue {
  const schema = opts.schema ?? 'public';
  assertSchemaName(schema);

  const ctx: EnqueueContext & ClaimContext = {
    pool: opts.pool,
    schema,
    now: opts.now ?? ((): Date => new Date()),
  };

  return {
    enqueue: (queue, payload, enqueueOpts) => enqueue(ctx, queue, payload, enqueueOpts),
    claim: (queue, claimOpts) => claim(ctx, queue, claimOpts),
  };
}
