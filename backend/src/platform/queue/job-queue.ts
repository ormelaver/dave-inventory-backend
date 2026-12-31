import { createHash } from 'node:crypto';
import type { JobName, JobPayloads, QueueName } from './queues.ts';

/**
 * The small interface the rest of the code uses to reach the queue.
 * BullMQ implements it in `bullmq.job-queue.ts` and `bullmq.worker-runner.ts`.
 * The guarantee relied on is at-least-once delivery and nothing more.
 */
export interface JobQueue {
  add<Q extends QueueName, N extends JobName<Q>>(
    queue: Q,
    name: N,
    data: JobPayloads[Q][N],
    options?: AddOptions,
  ): Promise<void>;

  /** Creates or updates a repeating job. Safe to call from every worker. */
  upsertSchedule<Q extends QueueName, N extends JobName<Q>>(
    queue: Q,
    scheduleId: string,
    everyMs: number,
    name: N,
    data: JobPayloads[Q][N],
  ): Promise<void>;
}

export interface AddOptions {
  /**
   * A job with the id of a job the queue still holds is not added again.
   * Build it with `jobId()`.
   */
  jobId?: string;
  /** 1 is the most urgent. Jobs without a priority go before all others. */
  priority?: number;
  /** Total tries. Defaults to the queue's setting in `QUEUE_DEFAULTS`. */
  attempts?: number;
  /**
   * Forget the job as soon as it finishes or fails for good. Its `jobId`
   * then blocks a second job only while the first is waiting or running.
   */
  removeWhenDone?: boolean;
}

/** The payload field that carries the trace across the queue. Handlers do not read it. */
export const TRACE_FIELD = '_trace';

/** What a handler receives. */
export interface ReceivedJob<Data = unknown> {
  id: string;
  name: string;
  data: Data;
  /** 1 on the first try. */
  attempt: number;
  maxAttempts: number;
}

export type JobHandler = (job: ReceivedJob) => Promise<void>;

/**
 * Thrown by a handler when the upstream said "slow down". The whole queue
 * waits `retryAfterMs` and the job goes back without using an attempt.
 */
export class RateLimitedError extends Error {
  constructor(readonly retryAfterMs: number) {
    super(`rate limited, retry after ${retryAfterMs} ms`);
    this.name = 'RateLimitedError';
  }
}

/** Thrown by a handler when retrying cannot help. The job fails at once. */
export class PermanentJobError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PermanentJobError';
  }
}

/**
 * Builds a job id from parts that may hold any character (ARNs contain `:`,
 * which BullMQ forbids in ids). The parts are hashed; the prefix stays
 * readable.
 */
export function jobId(prefix: string, ...parts: (string | number)[]): string {
  const hash = createHash('sha256').update(parts.join('\n')).digest('hex').slice(0, 32);
  return `${prefix}-${hash}`;
}

/** Injection token for `JobQueue`. */
export const JOB_QUEUE = Symbol('JOB_QUEUE');
