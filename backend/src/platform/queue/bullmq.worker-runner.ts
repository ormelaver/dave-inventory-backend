import { type BeforeApplicationShutdown, Inject, Injectable } from '@nestjs/common';
import { type Job, UnrecoverableError, Worker } from 'bullmq';
import { APP_CONFIG } from '../../config/config.module.ts';
import type { AppConfig } from '../../config/config.ts';
import { LogEvent } from '../logging/log-events.ts';
import { runInJob } from '../logging/job-context.ts';
import { type AppLogger, LOGGER, errorFields } from '../logging/logger.ts';
import { METRICS, type Metrics } from '../metrics/metrics.ts';
import { SpanKind, type TraceCarrier, continueTrace, inSpan } from '../tracing/tracing.ts';
import { BullJobQueue } from './bullmq.job-queue.ts';
import {
  type JobHandler,
  PermanentJobError,
  RateLimitedError,
  TRACE_FIELD,
  jobId,
} from './job-queue.ts';
import { DEAD_LETTER_SOURCES, jobIds, QUEUE_NAMES, type QueueName } from './queues.ts';
import { REDIS, type RedisConnections } from './redis.ts';

/** The same `worker.error` message is logged at most once in this many milliseconds. */
const ERROR_LOG_EVERY_MS = 10_000;

export interface WorkerSettings {
  /** Jobs this process handles at once on the queue. */
  concurrency: number;
  /** At most `max` jobs per `durationMs`, counted across all workers. */
  limiter?: { max: number; durationMs: number };
}

/** The BullMQ side of job handling: starts workers and maps our errors. */
@Injectable()
export class BullWorkerRunner implements BeforeApplicationShutdown {
  private readonly workers: Worker[] = [];
  /** When each error message was last logged. */
  private readonly errorLoggedAt = new Map<string, number>();

  constructor(
    @Inject(REDIS) private readonly redis: RedisConnections,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(BullJobQueue) private readonly queues: BullJobQueue,
    @Inject(LOGGER) private readonly logger: AppLogger,
    @Inject(METRICS) private readonly metrics: Metrics,
  ) {}

  /**
   * Starts handling `queue` in this process, if `WORKER_QUEUES` allows it.
   * `dead-letter` is always handled: a worker limited to some queues still
   * produces dead letters, and somebody has to store them.
   */
  register(queue: QueueName, handler: JobHandler, settings: WorkerSettings): void {
    const selected = this.config.workerQueues;
    const chosen = selected === 'all' || selected.includes(queue);
    if (!chosen && queue !== QUEUE_NAMES.deadLetter) return;

    const worker = new Worker(queue, (job: Job) => this.runJob(queue, handler, job), {
      connection: this.redis.worker,
      prefix: this.config.queuePrefix,
      concurrency: settings.concurrency,
      ...(settings.limiter && {
        limiter: { max: settings.limiter.max, duration: settings.limiter.durationMs },
      }),
    });

    worker.on('failed', (job, error) => this.logFailed(queue, job, error));
    // What BullMQ could not do on its own: renew a job's lock, record that
    // a job ended, add a schedule's next run, or reach Redis. It retries or
    // reconnects by itself, so this only makes the trouble visible.
    worker.on('error', (error) => this.logWorkerError(queue, error));
    this.workers.push(worker);
  }

  /** One try of one job: the handler inside a span and the job's log context. */
  private async runJob(queue: QueueName, handler: JobHandler, job: Job): Promise<void> {
    const data = (job.data ?? {}) as { tenantId?: string; [TRACE_FIELD]?: TraceCarrier };
    const attempt = job.attemptsMade + 1;
    try {
      // One span per try, continuing the trace the job was added in.
      await continueTrace(data[TRACE_FIELD], () =>
        inSpan(
          `job ${queue} ${job.name}`,
          {
            'job.queue': queue,
            'job.name': job.name,
            'job.id': job.id ?? '',
            'job.attempt': attempt,
            ...(typeof data.tenantId === 'string' && { 'tenant.id': data.tenantId }),
          },
          () =>
            runInJob({ jobId: job.id ?? '', attempt }, () =>
              handler({
                id: job.id ?? '',
                name: job.name,
                data: job.data as unknown,
                attempt,
                maxAttempts: job.opts.attempts ?? 1,
              }),
            ),
          SpanKind.CONSUMER,
          // Told to wait by a 429: the job goes back without using a try.
          (error) => error instanceof RateLimitedError,
        ),
      );
      // The other end of `job.retrying`, found by the same `jobId`.
      if (attempt > 1) {
        this.logger.info(
          {
            event: LogEvent.JobRetried,
            tenantId: data.tenantId,
            queue,
            jobName: job.name,
            jobId: job.id,
            attempt,
            ...jobIds(job.data),
          },
          'retried job ran to its end',
        );
      }
    } catch (error) {
      if (error instanceof RateLimitedError) {
        // The job returns to the queue without using an attempt, and no
        // worker takes another job from this queue until the wait is over.
        await this.queues.pause(queue, error.retryAfterMs);
        throw Worker.RateLimitError();
      }
      if (error instanceof PermanentJobError) throw new UnrecoverableError(error.message);
      throw error;
    }
  }

  /** Logs a failed try, and keeps the job as a dead letter if it was the last one. */
  private logFailed(queue: QueueName, job: Job | undefined, error: Error): void {
    const data = (job?.data ?? {}) as { tenantId?: string };
    const final =
      !job || error instanceof UnrecoverableError || job.attemptsMade >= (job.opts.attempts ?? 1);
    this.metrics.jobFailed(queue, final);
    this.logger[final ? 'error' : 'warn'](
      {
        event: final ? LogEvent.JobFailed : LogEvent.JobRetrying,
        tenantId: data.tenantId,
        queue,
        jobName: job?.name,
        jobId: job?.id,
        attempt: job?.attemptsMade,
        maxAttempts: job?.opts.attempts ?? 1,
        ...jobIds(job?.data),
        ...errorFields(error),
      },
      final ? 'job failed for good' : 'job failed, will retry',
    );
    if (final && job && DEAD_LETTER_SOURCES.includes(queue)) void this.keep(queue, job, error);
  }

  /**
   * While Redis is down every queue's worker reports the same error over
   * and over, so one message is logged once every ten seconds, with the
   * queue that reported it first.
   */
  private logWorkerError(queue: QueueName, error: Error): void {
    const now = Date.now();
    for (const [message, at] of this.errorLoggedAt) {
      if (now - at >= ERROR_LOG_EVERY_MS) this.errorLoggedAt.delete(message);
    }
    if (this.errorLoggedAt.has(error.message)) return;
    this.errorLoggedAt.set(error.message, now);
    this.logger.warn(
      { event: LogEvent.WorkerError, queue, ...errorFields(error) },
      'queue worker error; BullMQ carries on',
    );
  }

  /**
   * Puts a job that failed for good on the `dead-letter` queue, from where
   * a worker stores it in Postgres. A worker's Redis connection waits while
   * Redis is down, so this normally only arrives late. If the add fails for
   * another reason, the job is still in BullMQ's own failed list and in
   * the log.
   */
  private async keep(queue: QueueName, job: Job, error: Error): Promise<void> {
    const data = (job.data ?? {}) as { tenantId?: unknown };
    const failedAt = new Date(job.finishedOn ?? Date.now()).toISOString();
    try {
      await this.queues.add(
        QUEUE_NAMES.deadLetter,
        'job.dead',
        {
          tenantId: typeof data.tenantId === 'string' ? data.tenantId : 'unknown',
          queue,
          jobName: job.name,
          jobId: job.id ?? '',
          payload: job.data as unknown,
          error: error.message,
          attempts: job.attemptsMade,
          failedAt,
        },
        // One failure, one dead letter, however often this listener fires.
        { jobId: jobId('dead', queue, job.id ?? '', failedAt) },
      );
    } catch (addError) {
      this.logger.error(
        { event: LogEvent.DeadLetterLost, queue, jobId: job.id, ...errorFields(addError) },
        'a failed job could not be put on the dead-letter queue',
      );
    }
  }

  /**
   * Waits for running jobs to finish. Nest runs every `before` hook ahead
   * of the `onApplicationShutdown` hooks that close Postgres, Redis and
   * Neo4j, so a job that is finishing still has its connections. A job that
   * does not finish is retried by another worker once its lock has expired.
   */
  async beforeApplicationShutdown(): Promise<void> {
    await Promise.allSettled(this.workers.map((worker) => worker.close()));
  }
}
