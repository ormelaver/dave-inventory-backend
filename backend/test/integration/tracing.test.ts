import {
  InMemorySpanExporter,
  type ReadableSpan,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { outbox, pendingChecks } from '../../src/platform/db/schema.ts';
import { TRACE_FIELD } from '../../src/platform/queue/job-queue.ts';
import { QUEUE_NAMES } from '../../src/platform/queue/queues.ts';
import { inSpan, startTracing, stopTracing } from '../../src/platform/tracing/tracing.ts';
import { created, deliver } from './support/events.ts';
import { findingEvents } from './support/findings.ts';
import { NO_BLOCK, PUBLIC_READ, bucket, bucketPolicy } from './support/fixtures.ts';
import { type TestSystem, createSystem } from './support/harness.ts';
import { until } from './support/until.ts';

/**
 * Tracing, with real Postgres, Redis and BullMQ
 * workers. Spans are kept in memory in place of being sent to a collector.
 */
describe('tracing', () => {
  const exporter = new InMemorySpanExporter();
  let system: TestSystem;

  beforeAll(() => {
    startTracing('test', { processor: new SimpleSpanProcessor({ exporter }) });
  });
  afterAll(async () => {
    await stopTracing();
  });
  afterEach(async () => {
    await system?.close();
    exporter.reset();
  });

  const spans = () => exporter.getFinishedSpans();
  const named = (name: string): ReadableSpan | undefined => spans().find((s) => s.name === name);
  const parentOf = (span: ReadableSpan | undefined) =>
    spans().find((s) => s.spanContext().spanId === span?.parentSpanContext?.spanId);

  it('one trace runs from the delivery through the event job, the check and the finding event', async () => {
    system = await createSystem({ RELAY_POLL_MS: '20' });
    system.startWorkers();
    system.consumer.register();
    system.relay.start();
    const site = bucket('site', { attributes: { Policy: bucketPolicy(PUBLIC_READ), ...NO_BLOCK } });

    // Stands in for the webhook request, which is where a real trace starts.
    await inSpan('webhook', {}, () => deliver(system, created(site)));
    await until(() => findingEvents(system).length === 1, 10_000, 'the finding to be published');
    await until(
      () => named('job graph-sync model.changed') !== undefined,
      10_000,
      'the graph copy to run',
    );

    const webhook = named('webhook');
    const eventJob = named('job events event.received');
    const check = spans().find(
      (s) => s.name === 'job evaluate evaluate' && s.attributes['job.id'] !== undefined,
    );
    const findingJob = named('job finding-events finding.opened');
    const graphJob = named('job graph-sync model.changed');

    // The chain: each step is a child of the one that caused it.
    expect(parentOf(eventJob)).toBe(webhook);
    expect(parentOf(findingJob)?.name).toBe('job evaluate evaluate');
    expect(parentOf(parentOf(findingJob))).toBe(eventJob);
    expect(parentOf(graphJob)).toBe(eventJob);
    expect(check).toBeDefined();

    // And all of it is one trace.
    const traceId = webhook?.spanContext().traceId;
    expect(traceId).toMatch(/^[0-9a-f]{32}$/);
    for (const span of [eventJob, parentOf(findingJob), findingJob, graphJob]) {
      expect(span?.spanContext().traceId).toBe(traceId);
    }
    expect(eventJob?.attributes).toMatchObject({
      'job.queue': 'events',
      'job.attempt': 1,
      'tenant.id': 'test-tenant',
    });
  });

  it('the trace crosses Postgres in the rows, and the queue in the job payload', async () => {
    system = await createSystem();
    system.startWorkers();
    const site = bucket('site', { attributes: { Policy: bucketPolicy(PUBLIC_READ), ...NO_BLOCK } });
    await inSpan('webhook', {}, () => deliver(system, created(site)));
    await until(
      async () => (await system.database.db.select().from(pendingChecks)).length > 0,
      10_000,
      'the event to be applied',
    );

    const traceId = named('webhook')?.spanContext().traceId;
    const eventSpanId = named('job events event.received')?.spanContext().spanId;
    const expected = `00-${traceId}-${eventSpanId}-01`;
    const requests = await system.database.db.select().from(pendingChecks);
    expect(requests.map((row) => row.traceparent)).toEqual(requests.map(() => expected));
    const rows = await system.database.db.select().from(outbox);
    expect(rows.map((row) => row.traceparent)).toEqual([expected]);

    // The relay was not started, so the graph job is not queued yet; queue
    // it and read the payload the worker would get.
    system.runner.register(QUEUE_NAMES.findingEvents, () => Promise.resolve(), { concurrency: 1 });
    await system.relay.tick();
    const jobs = await system.queues.queue(QUEUE_NAMES.graphSync).getJobs();
    expect(jobs.map((job) => (job.data as Record<string, unknown>)[TRACE_FIELD])).toEqual([
      { traceparent: expected },
    ]);
  });

  it('a job that throws marks its span as failed and the job still fails', async () => {
    system = await createSystem();
    system.runner.register(QUEUE_NAMES.events, () => Promise.reject(new Error('boom')), {
      concurrency: 1,
    });
    await deliver(system, created(bucket('site')));
    await until(() => named('job events event.received') !== undefined, 10_000, 'the job to run');
    const span = named('job events event.received');
    expect(span?.status.code).toBe(2); // ERROR
    expect(span?.events.map((event) => event.name)).toEqual(['exception']);
  });
});
