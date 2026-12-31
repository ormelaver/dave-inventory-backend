import { afterEach, describe, expect, inject, it } from 'vitest';
import { loadConfig } from '../../src/config/config.ts';
import { jobFields } from '../../src/platform/logging/job-context.ts';
import { LogEvent } from '../../src/platform/logging/log-events.ts';
import { type AppLogger, silentLogger } from '../../src/platform/logging/logger.ts';
import { Metrics } from '../../src/platform/metrics/metrics.ts';
import { BullJobQueue } from '../../src/platform/queue/bullmq.job-queue.ts';
import { BullWorkerRunner } from '../../src/platform/queue/bullmq.worker-runner.ts';
import {
  PermanentJobError,
  RateLimitedError,
  type ReceivedJob,
  jobId,
} from '../../src/platform/queue/job-queue.ts';
import { QUEUE_NAMES } from '../../src/platform/queue/queues.ts';
import { RedisConnections } from '../../src/platform/queue/redis.ts';
import { RecordingLogger } from './support/harness.ts';
import { until } from './support/until.ts';

/**
 * Checks the BullMQ behaviour the design leans on,
 * against a real Redis, so a library upgrade that changes it fails here.
 */
describe('queue adapter', () => {
  const closers: (() => Promise<void>)[] = [];

  function setup(overrides: Record<string, string> = {}, logger: AppLogger = silentLogger) {
    const config = loadConfig({
      REDIS_URL: inject('redisUrl'),
      QUEUE_PREFIX: `test-${Math.random().toString(36).slice(2)}`,
      INVENTORY_BACKOFF_MS: '10',
      ...overrides,
    });
    const redis = new RedisConnections(config.redisUrl, { failFast: false });
    const queues = new BullJobQueue(redis, config);
    const runner = new BullWorkerRunner(redis, config, queues, logger, new Metrics('test'));
    closers.push(async () => {
      await runner.beforeApplicationShutdown();
      await queues.onApplicationShutdown();
      redis.close();
    });
    return { queues, runner };
  }

  afterEach(async () => {
    for (const close of closers.splice(0)) await close();
  });

  const page = (n: number) => ({
    tenantId: 't1',
    scanId: 's1',
    type: 'ec2:vpc',
    region: 'us-east-1',
    cursor: null,
    page: n,
  });

  it('a new schedule runs at once and then every interval; registering it again adds no run', async () => {
    const { queues, runner } = setup();
    const startedAt = Date.now();
    const runs: number[] = [];
    runner.register(
      QUEUE_NAMES.scanControl,
      () => Promise.resolve(void runs.push(Date.now() - startedAt)),
      { concurrency: 1 },
    );
    const register = () =>
      queues.upsertSchedule(QUEUE_NAMES.scanControl, 'rescan-t1', 1000, 'scan.start', {
        tenantId: 't1',
        trigger: 'schedule',
      });

    const at = (ms: number) =>
      new Promise((resolve) => setTimeout(resolve, ms - (Date.now() - startedAt)));

    await register();
    await until(() => runs.length === 1, 800, 'the first run');
    // Half-way to the second run, two more workers start and register it too.
    await at(500);
    await register();
    await register();
    await at(2500);

    // Runs at about 0, 1 and 2 seconds: nothing extra at 0.5, and the second
    // run was not pushed back to 1.5.
    expect(runs).toHaveLength(3);
    expect(runs[1]).toBeGreaterThan(800);
    expect(runs[1]).toBeLessThan(1350);
  });

  it('delivers a job to the handler with its payload', async () => {
    const { queues, runner } = setup();
    const seen: ReceivedJob[] = [];
    runner.register(QUEUE_NAMES.inventoryApi, (job) => Promise.resolve(void seen.push(job)), {
      concurrency: 1,
    });
    await queues.add(QUEUE_NAMES.inventoryApi, 'list-page', page(1));
    await until(() => seen.length === 1);
    expect(seen[0]).toMatchObject({ name: 'list-page', data: page(1), attempt: 1, maxAttempts: 5 });
  });

  it('a job, its failed tries and the try that worked are logged under one job id', async () => {
    const logger = new RecordingLogger();
    const { queues, runner } = setup({}, logger);
    const id = jobId('page', 's1', 'ec2:vpc', 'us-east-1', 1);
    const insideTheJob: unknown[] = [];
    runner.register(
      QUEUE_NAMES.inventoryApi,
      async (job) => {
        await new Promise((resolve) => setTimeout(resolve, 1));
        insideTheJob.push(jobFields());
        if (job.attempt < 3) throw new Error(`boom ${job.attempt}`);
      },
      { concurrency: 1 },
    );
    await queues.add(QUEUE_NAMES.inventoryApi, 'list-page', page(1), { jobId: id });
    await until(() => logger.of(LogEvent.JobRetried).length === 1);

    expect(logger.lines).toMatchObject([
      { event: LogEvent.JobRetrying, jobId: id, attempt: 1, error: 'boom 1' },
      { event: LogEvent.JobRetrying, jobId: id, attempt: 2, error: 'boom 2' },
      { event: LogEvent.JobRetried, jobId: id, attempt: 3, jobName: 'list-page' },
    ]);
    // What the logger adds to every line the handler writes.
    expect(insideTheJob).toEqual([
      { jobId: id },
      { jobId: id, attempt: 2 },
      { jobId: id, attempt: 3 },
    ]);
    expect(jobFields()).toEqual({});
  });

  it('does not add a second job with the id of one it still holds', async () => {
    const { queues, runner } = setup();
    const id = jobId('page', 's1', 'ec2:vpc', 'us-east-1', 1);
    await queues.add(QUEUE_NAMES.inventoryApi, 'list-page', page(1), { jobId: id });
    await queues.add(QUEUE_NAMES.inventoryApi, 'list-page', page(1), { jobId: id });
    expect(await queues.queue(QUEUE_NAMES.inventoryApi).getJobCountByTypes('waiting')).toBe(1);

    // Still refused after the first one has completed, because it is kept.
    let runs = 0;
    runner.register(QUEUE_NAMES.inventoryApi, () => Promise.resolve(void runs++), {
      concurrency: 1,
    });
    await until(() => runs === 1);
    await queues.add(QUEUE_NAMES.inventoryApi, 'list-page', page(1), { jobId: id });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(runs).toBe(1);
  });

  it('retries a failing job with backoff up to its attempts, then fails it', async () => {
    const { queues, runner } = setup();
    const attempts: number[] = [];
    runner.register(
      QUEUE_NAMES.inventoryApi,
      (job) => {
        attempts.push(job.attempt);
        return Promise.reject(new Error('boom'));
      },
      { concurrency: 1 },
    );
    await queues.add(QUEUE_NAMES.inventoryApi, 'list-page', page(1), { attempts: 3 });
    await until(
      async () => (await queues.queue(QUEUE_NAMES.inventoryApi).getJobCountByTypes('failed')) === 1,
    );
    expect(attempts).toEqual([1, 2, 3]);
  });

  it('puts a rate-limited job back without using an attempt', async () => {
    const { queues, runner } = setup();
    const attempts: number[] = [];
    const startedAt = Date.now();
    let finishedAt = 0;
    runner.register(
      QUEUE_NAMES.inventoryApi,
      (job) => {
        attempts.push(job.attempt);
        if (attempts.length <= 2) return Promise.reject(new RateLimitedError(300));
        finishedAt = Date.now();
        return Promise.resolve();
      },
      { concurrency: 1, limiter: { max: 100, durationMs: 1000 } },
    );
    await queues.add(QUEUE_NAMES.inventoryApi, 'list-page', page(1), { attempts: 1 });
    await until(() => finishedAt > 0);
    // Three runs, all counted as the first attempt, and both waits honoured.
    expect(attempts).toEqual([1, 1, 1]);
    expect(finishedAt - startedAt).toBeGreaterThanOrEqual(550);
  });

  it('fails a job at once on a permanent error', async () => {
    const { queues, runner } = setup();
    let runs = 0;
    runner.register(
      QUEUE_NAMES.inventoryApi,
      () => {
        runs++;
        return Promise.reject(new PermanentJobError('bad request'));
      },
      { concurrency: 1 },
    );
    await queues.add(QUEUE_NAMES.inventoryApi, 'list-page', page(1));
    await until(
      async () => (await queues.queue(QUEUE_NAMES.inventoryApi).getJobCountByTypes('failed')) === 1,
    );
    expect(runs).toBe(1);
  });

  it('runs jobs without a priority before prioritised ones', async () => {
    const { queues, runner } = setup();
    await queues.add(QUEUE_NAMES.inventoryApi, 'list-page', page(1), { priority: 10 });
    await queues.add(QUEUE_NAMES.inventoryApi, 'list-page', page(2), { priority: 10 });
    await queues.add(QUEUE_NAMES.inventoryApi, 'fetch-resource', {
      tenantId: 't1',
      arn: 'arn:aws:s3:::b',
      version: 2,
      eventId: 'e1',
      resourceType: 's3:bucket',
      region: 'us-east-1',
      accountId: '1',
    });
    const order: string[] = [];
    runner.register(QUEUE_NAMES.inventoryApi, (job) => Promise.resolve(void order.push(job.name)), {
      concurrency: 1,
    });
    await until(() => order.length === 3);
    expect(order).toEqual(['fetch-resource', 'list-page', 'list-page']);
  });

  it('only starts workers for the queues named in WORKER_QUEUES', async () => {
    const { queues, runner } = setup({ WORKER_QUEUES: 'events' });
    let runs = 0;
    runner.register(QUEUE_NAMES.inventoryApi, () => Promise.resolve(void runs++), {
      concurrency: 1,
    });
    await queues.add(QUEUE_NAMES.inventoryApi, 'list-page', page(1));
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(runs).toBe(0);
  });
});
