import { assertSchemaName } from './identifiers.js';
import { claim, type ClaimContext, type ClaimOptions } from './claim.js';
import {
  ack,
  fail,
  nack,
  type CompleteContext,
  type FailOptions,
  type NackOptions,
  type NackOutcome,
} from './complete.js';
import {
  enqueue,
  enqueueBatch,
  type BatchItem,
  type BatchResult,
  type EnqueueContext,
} from './enqueue.js';
import { extendLease, type LeaseContext } from './lease.js';
import { stats, type QueueStats, type StatsContext } from './stats.js';
import type { EnqueueOptions, EnqueueResult, ExecutorOption, Job, QueueOptions } from './types.js';

export interface Queue {
  enqueue(
    queue: string,
    payload: unknown,
    opts?: EnqueueOptions & ExecutorOption,
  ): Promise<EnqueueResult>;
  claim(queue: string, opts: ClaimOptions): Promise<Job[]>;
  ack(job: Job): Promise<boolean>;
  nack(job: Job, opts: NackOptions): Promise<NackOutcome>;
  fail(job: Job, opts?: FailOptions): Promise<boolean>;
  extendLease(job: Job, ms: number): Promise<Job | null>;
  enqueueBatch(
    queue: string,
    items: readonly BatchItem[],
    opts?: ExecutorOption,
  ): Promise<BatchResult>;
  stats(queue: string): Promise<QueueStats>;
}

export function createQueue(opts: QueueOptions): Queue {
  const schema = opts.schema ?? 'public';
  assertSchemaName(schema);

  const ctx: EnqueueContext & ClaimContext & LeaseContext & StatsContext = {
    pool: opts.pool,
    schema,
    now: opts.now ?? ((): Date => new Date()),
  };

  const completeCtx: CompleteContext = {
    ...ctx,
    onComplete: opts.onComplete ?? 'archive',
  };

  return {
    enqueue: (queue, payload, enqueueOpts) => enqueue(ctx, queue, payload, enqueueOpts),
    claim: (queue, claimOpts) => claim(ctx, queue, claimOpts),
    ack: (job) => ack(completeCtx, job),
    nack: (job, nackOpts) => nack(completeCtx, job, nackOpts),
    fail: (job, failOpts) => fail(completeCtx, job, failOpts),
    extendLease: (job, ms) => extendLease(ctx, job, ms),
    enqueueBatch: (queue, items, batchOpts) => enqueueBatch(ctx, queue, items, batchOpts),
    stats: (queue) => stats(ctx, queue),
  };
}
