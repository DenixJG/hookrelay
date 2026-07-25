import { assertSchemaName } from './identifiers.js';
import { enqueue, type EnqueueContext } from './enqueue.js';
import type { EnqueueOptions, EnqueueResult, QueueOptions } from './types.js';

export interface Queue {
  enqueue(queue: string, payload: unknown, opts?: EnqueueOptions): Promise<EnqueueResult>;
}

export function createQueue(opts: QueueOptions): Queue {
  const schema = opts.schema ?? 'public';
  assertSchemaName(schema);

  const ctx: EnqueueContext = {
    pool: opts.pool,
    schema,
    now: opts.now ?? ((): Date => new Date()),
  };

  return {
    enqueue: (queue, payload, enqueueOpts) => enqueue(ctx, queue, payload, enqueueOpts),
  };
}
