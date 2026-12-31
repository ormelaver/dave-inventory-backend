import { afterEach, describe, expect, it } from 'vitest';
import { deadLetters } from '../../src/platform/db/schema.ts';
import { LogEvent } from '../../src/platform/logging/log-events.ts';
import { PermanentJobError, type ReceivedJob } from '../../src/platform/queue/job-queue.ts';
import { type DeadLetterJob, QUEUE_NAMES } from '../../src/platform/queue/queues.ts';
import { created } from './support/events.ts';
import { volume } from './support/fixtures.ts';
import { type TestSystem, createSystem } from './support/harness.ts';
import { until } from './support/until.ts';

/**
 * Dead letters, with real Postgres, Redis and BullMQ
 * workers. The handlers under test are the real runner and the real
 * `DeadLetters`; the job that fails is scripted.
 */
describe('dead letters', () => {
  let system: TestSystem;

  afterEach(async () => {
    await system?.close();
  });

  const rows = () => system.database.db.select().from(deadLetters).orderBy(deadLetters.id);

  /** A system whose `events` handler is `handler`, with the real dead-letter handler. */
  async function withEventsHandler(handler: (job: ReceivedJob) => Promise<void>) {
    system = await createSystem();
    system.runner.register(QUEUE_NAMES.events, handler, { concurrency: 1 });
    system.runner.register(
      QUEUE_NAMES.deadLetter,
      (job) => system.deadLetters.handle(job as ReceivedJob<DeadLetterJob>),
      { concurrency: 1 },
    );
  }

  const eventJob = () => ({
    tenantId: 'test-tenant',
    event: created(volume('vol-1')),
    receivedAt: new Date().toISOString(),
  });

  it('a job that fails on its last try is stored with its payload, error and number of tries, and logged once', async () => {
    let calls = 0;
    await withEventsHandler(() => {
      calls += 1;
      return Promise.reject(new Error(`boom ${calls}`));
    });
    const data = eventJob();
    await system.queues.add(QUEUE_NAMES.events, 'event.received', data, { attempts: 2 });

    await until(async () => (await rows()).length === 1, 10_000, 'the dead letter to be stored');
    const [row] = await rows();
    expect(calls).toBe(2);
    expect(row).toMatchObject({
      tenantId: 'test-tenant',
      queue: 'events',
      jobName: 'event.received',
      payload: data,
      error: 'boom 2',
      attempts: 2,
      requeuedAt: null,
    });
    expect(system.logger.of(LogEvent.JobDead)).toMatchObject([
      { level: 'error', deadLetterId: row?.id, queue: 'events', attempts: 2, error: 'boom 2' },
    ]);
    // The first failure was a retry, not a dead letter.
    expect(system.logger.of(LogEvent.JobRetrying)).toHaveLength(1);
    // Counted where they happen: one try that is repeated, one that is not, one dead letter.
    expect(
      await system.counted('dave_job_failures_total', { queue: 'events', final: 'false' }),
    ).toBe(1);
    expect(
      await system.counted('dave_job_failures_total', { queue: 'events', final: 'true' }),
    ).toBe(1);
    expect(await system.counted('dave_dead_letters_total', { queue: 'events' })).toBe(1);
  });

  it('a job that cannot succeed is kept after its first try', async () => {
    await withEventsHandler(() => Promise.reject(new PermanentJobError('not an event')));
    await system.queues.add(QUEUE_NAMES.events, 'event.received', eventJob());
    await until(async () => (await rows()).length === 1, 10_000, 'the dead letter to be stored');
    expect((await rows())[0]).toMatchObject({ error: 'not an event', attempts: 1 });
  });

  it('the same dead letter delivered twice is stored and logged once', async () => {
    system = await createSystem();
    const job: ReceivedJob<DeadLetterJob> = {
      id: 'dead-abc',
      name: 'job.dead',
      attempt: 1,
      maxAttempts: 8,
      data: {
        tenantId: 'test-tenant',
        queue: 'events',
        jobName: 'event.received',
        jobId: '17',
        payload: { any: 'thing' },
        error: 'boom',
        attempts: 5,
        failedAt: new Date().toISOString(),
      },
    };
    await system.deadLetters.handle(job);
    await system.deadLetters.handle(job);
    expect(await rows()).toHaveLength(1);
    expect(system.logger.of(LogEvent.JobDead)).toHaveLength(1);
  });

  it('requeue puts the job back on its queue with the same payload, and marks the row', async () => {
    let healthy = false;
    const handled: unknown[] = [];
    await withEventsHandler((job) => {
      if (!healthy) return Promise.reject(new Error('down'));
      handled.push(job.data);
      return Promise.resolve();
    });
    const data = eventJob();
    await system.queues.add(QUEUE_NAMES.events, 'event.received', data, { attempts: 1 });
    await until(async () => (await rows()).length === 1, 10_000, 'the dead letter to be stored');
    const [row] = await rows();

    healthy = true;
    expect(await system.deadLetters.requeue('test-tenant', row!.id)).toMatchObject({ id: row!.id });
    await until(() => handled.length === 1, 10_000, 'the requeued job to be handled');
    expect(handled).toEqual([data]);
    expect((await rows())[0]?.requeuedAt).toBeInstanceOf(Date);
    expect(system.logger.of(LogEvent.JobRequeued)).toHaveLength(1);
    // Still one row: the second run succeeded.
    expect(await rows()).toHaveLength(1);

    expect(await system.deadLetters.requeue('test-tenant', 999_999)).toBeNull();
    expect(await system.deadLetters.requeue('another-tenant', row!.id)).toBeNull();
  });

  it('a failed check is not kept: the relay asks for it again', async () => {
    system = await createSystem();
    system.runner.register(QUEUE_NAMES.evaluate, () => Promise.reject(new Error('boom')), {
      concurrency: 1,
    });
    system.runner.register(
      QUEUE_NAMES.deadLetter,
      (job) => system.deadLetters.handle(job as ReceivedJob<DeadLetterJob>),
      { concurrency: 1 },
    );
    await system.queues.add(
      QUEUE_NAMES.evaluate,
      'evaluate',
      { tenantId: 'test-tenant', ruleId: 'any' },
      { attempts: 1 },
    );
    await until(
      () => system.logger.of(LogEvent.JobFailed).length === 1,
      10_000,
      'the check job to fail',
    );
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(await rows()).toEqual([]);
  });
});
