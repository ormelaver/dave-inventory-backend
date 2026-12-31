import { Inject, Injectable, type OnApplicationShutdown } from '@nestjs/common';
import { type JobsOptions, Queue } from 'bullmq';
import { APP_CONFIG } from '../../config/config.module.ts';
import type { AppConfig } from '../../config/config.ts';
import { currentTrace } from '../tracing/tracing.ts';
import { type AddOptions, type JobQueue, TRACE_FIELD } from './job-queue.ts';
import { type JobName, type JobPayloads, QUEUE_NAMES, type QueueName } from './queues.ts';
import { REDIS, type RedisConnections } from './redis.ts';

/** The BullMQ side of `JobQueue`: adding jobs and schedules. */
@Injectable()
export class BullJobQueue implements JobQueue, OnApplicationShutdown {
  private readonly queues = new Map<QueueName, Queue>();
  private readonly defaults: Record<QueueName, JobsOptions>;

  constructor(
    @Inject(REDIS) private readonly redis: RedisConnections,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {
    this.defaults = queueDefaults(config);
  }

  async add<Q extends QueueName, N extends JobName<Q>>(
    queue: Q,
    name: N,
    data: JobPayloads[Q][N],
    options: AddOptions = {},
  ): Promise<void> {
    const target = await this.ready(queue);
    // With tracing on, the job carries where in the trace it was added.
    const carrier = currentTrace();
    const payload = carrier.traceparent ? { ...data, [TRACE_FIELD]: carrier } : data;
    await target.add(name, payload, {
      ...this.defaults[queue],
      ...(options.jobId !== undefined && { jobId: options.jobId }),
      ...(options.priority !== undefined && { priority: options.priority }),
      ...(options.attempts !== undefined && { attempts: options.attempts }),
      ...(options.removeWhenDone && { removeOnComplete: true, removeOnFail: true }),
    });
  }

  async upsertSchedule<Q extends QueueName, N extends JobName<Q>>(
    queue: Q,
    scheduleId: string,
    everyMs: number,
    name: N,
    data: JobPayloads[Q][N],
  ): Promise<void> {
    const target = await this.ready(queue);
    await target.upsertJobScheduler(
      scheduleId,
      { every: everyMs },
      { name, data, opts: this.defaults[queue] },
    );
  }

  /** Makes every worker of the queue wait before taking the next job. */
  async pause(queue: QueueName, ms: number): Promise<void> {
    const target = await this.ready(queue);
    // Redis takes whole milliseconds only; `Retry-After: 1.001` is 1000.9999999999999.
    await target.rateLimit(Math.ceil(ms));
  }

  /**
   * The queue, once its start-up has succeeded.
   *
   * A BullMQ `Queue` talks to Redis once when it is created and keeps the
   * result. If that first call fails (Redis down, fail-fast connection), the
   * object fails every later `add`, even after Redis is back. So a queue
   * whose start-up failed is thrown away and the next call builds a new one.
   */
  private async ready(name: QueueName): Promise<Queue> {
    const queue = this.queue(name);
    try {
      await queue.waitUntilReady();
      return queue;
    } catch (error) {
      if (this.queues.get(name) === queue) this.queues.delete(name);
      void queue.close().catch(() => undefined);
      throw error;
    }
  }

  /** The underlying BullMQ queue, for tests and maintenance commands. */
  queue(name: QueueName): Queue {
    let queue = this.queues.get(name);
    if (!queue) {
      queue = new Queue(name, {
        connection: this.redis.producer,
        prefix: this.config.queuePrefix,
        // With a fail-fast connection, do not hold `add` until Redis is back.
        skipWaitingForReady: true,
      });
      // A lost connection is reported per call; the listener only stops
      // Node from treating the event as unhandled.
      queue.on('error', () => undefined);
      this.queues.set(name, queue);
    }
    return queue;
  }

  async onApplicationShutdown(): Promise<void> {
    await Promise.allSettled([...this.queues.values()].map((queue) => queue.close()));
  }
}

/**
 * Retry and retention settings per queue.
 *
 * Retention matters for job ids: BullMQ refuses a second job with an id it
 * still holds, finished ones included. Page jobs are kept, so a page is not
 * queued twice. `evaluate` jobs, and jobs added with `removeWhenDone`, are
 * removed when they finish, so the same work can be asked for again.
 */
function queueDefaults(config: AppConfig): Record<QueueName, JobsOptions> {
  const backoff = (delay: number) => ({ type: 'exponential' as const, delay });
  return {
    [QUEUE_NAMES.events]: {
      // 8 tries, 0.5 s doubling: about a minute, so a short Postgres restart
      // does not turn every waiting event into a dead letter.
      attempts: 8,
      backoff: backoff(500),
      removeOnComplete: { count: 1000 },
      removeOnFail: { count: 5000 },
    },
    [QUEUE_NAMES.inventoryApi]: {
      attempts: config.inventory.maxAttempts,
      backoff: backoff(config.inventory.backoffMs),
      removeOnComplete: { count: 5000 },
      removeOnFail: { count: 5000 },
    },
    [QUEUE_NAMES.scanControl]: {
      attempts: 3,
      backoff: backoff(1000),
      removeOnComplete: { count: 100 },
      removeOnFail: { count: 100 },
    },
    // A run that fails is tried again after 1, 2, 4 and 8 seconds. While it
    // waits, its job id keeps the relay from queueing another. After the
    // fifth failure the job is removed and the relay starts over, so a
    // check that keeps failing runs about once every three seconds, not on
    // every relay pass. Removed when done so the same id can be queued again.
    [QUEUE_NAMES.evaluate]: {
      attempts: 5,
      backoff: backoff(1000),
      removeOnComplete: true,
      removeOnFail: true,
    },
    [QUEUE_NAMES.findingEvents]: {
      attempts: 5,
      backoff: backoff(500),
      removeOnComplete: { age: 24 * 3600, count: 100_000 },
      removeOnFail: { count: 5000 },
    },
    // If Postgres is down the row cannot be written. Eight tries over about
    // four minutes; after that the job stays in this queue's failed list.
    [QUEUE_NAMES.deadLetter]: {
      attempts: 8,
      backoff: backoff(2000),
      removeOnComplete: { count: 1000 },
      removeOnFail: { count: 5000 },
    },
    // Eight tries over about four minutes (2, 4, 8 ... 128 seconds), which
    // covers a Neo4j restart. After that the job fails for good, is kept as
    // a dead letter, and the graph misses those changes until it is
    // requeued or `graph:rebuild` is run.
    [QUEUE_NAMES.graphSync]: {
      attempts: 8,
      backoff: backoff(2000),
      removeOnComplete: { age: 24 * 3600, count: 10_000 },
      removeOnFail: { count: 5000 },
    },
  };
}
