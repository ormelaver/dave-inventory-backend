import { afterEach, describe, expect, it } from 'vitest';
import { pendingChecks } from '../../src/platform/db/schema.ts';
import { DatabaseGauges, QueueGauges } from '../../src/platform/metrics/gauges.ts';
import { MetricsController } from '../../src/platform/metrics/metrics.module.ts';
import { created, deliver } from './support/events.ts';
import { NO_BLOCK, PUBLIC_READ, bucket, bucketPolicy } from './support/fixtures.ts';
import { type TestSystem, createSystem } from './support/harness.ts';
import { until } from './support/until.ts';
import { sample } from '../support/sample.ts';

/**
 * `/metrics` of a worker on a real Postgres and Redis: the gauges, and the
 * counters of one event that ends in a finding. The other counters are
 * asserted in the tests of the code that feeds them.
 */
describe('metrics', () => {
  let system: TestSystem;

  afterEach(async () => {
    await system?.close();
  });

  it('report what waits in Redis and in Postgres when asked, and count what the workers did', async () => {
    system = await createSystem();
    const { metrics } = system;
    new QueueGauges(metrics, system.queues).onModuleInit();
    new DatabaseGauges(metrics, system.database).onModuleInit();
    const scrape = () => new MetricsController(metrics).metricsText();

    // Nothing has happened yet.
    let text = await scrape();
    expect(sample(text, 'dave_queue_jobs', { queue: 'events', state: 'waiting' })).toBe(0);
    expect(sample(text, 'dave_queue_oldest_waiting_seconds', { queue: 'events' })).toBe(0);
    expect(sample(text, 'dave_outbox_unpublished')).toBe(0);
    expect(sample(text, 'dave_outbox_oldest_unpublished_seconds')).toBe(0);
    expect(sample(text, 'dave_pending_checks')).toBe(0);
    expect(sample(text, 'dave_dead_letters_waiting')).toBe(0);
    expect(sample(text, 'dave_resources', { state: 'live' })).toBe(0);
    // No scan has ended, so there is no age to report.
    expect(sample(text, 'dave_last_scan_age_seconds')).toBeNull();

    // An event is queued and no worker runs: it waits.
    const site = bucket('site', { attributes: { Policy: bucketPolicy(PUBLIC_READ), ...NO_BLOCK } });
    await deliver(system, created(site));
    await new Promise((resolve) => setTimeout(resolve, 50));
    text = await scrape();
    expect(sample(text, 'dave_queue_jobs', { queue: 'events', state: 'waiting' })).toBe(1);
    expect(sample(text, 'dave_queue_oldest_waiting_seconds', { queue: 'events' })).toBeGreaterThan(
      0,
    );

    // Workers apply it; the relay is off, so the check request and the
    // graph row wait in Postgres.
    system.startWorkers();
    await until(
      async () => (await system.database.db.select().from(pendingChecks)).length > 0,
      10_000,
      'the event to be applied',
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    text = await scrape();
    expect(sample(text, 'dave_queue_jobs', { queue: 'events', state: 'waiting' })).toBe(0);
    expect(sample(text, 'dave_resources', { state: 'live' })).toBe(1);
    expect(sample(text, 'dave_pending_checks')).toBe(1);
    expect(sample(text, 'dave_outbox_unpublished')).toBe(1);
    expect(sample(text, 'dave_outbox_oldest_unpublished_seconds')).toBeGreaterThan(0);

    // The relay publishes, the check runs and opens the finding.
    system.consumer.register();
    system.relay.start();
    await until(
      async () => sample(await scrape(), 'dave_open_findings', { rule: 's3-bucket-public' }) === 1,
      10_000,
      'the finding to be counted as open',
    );
    await until(
      async () => sample(await scrape(), 'dave_outbox_unpublished') === 0,
      10_000,
      'the outbox to be empty again',
    );

    // The counters: each was called by the code that did the work.
    const rule = 's3-bucket-public';
    await until(
      async () =>
        sample(await scrape(), 'dave_finding_events_consumed_total', { type: 'finding.opened' }) ===
        1,
      10_000,
      'the consumer to count the finding event',
    );
    await until(
      async () =>
        sample(await scrape(), 'dave_graph_resources_copied_total', { change: 'written' }) === 1,
      10_000,
      'the copy to the graph to be counted',
    );
    text = await scrape();
    expect(sample(text, 'dave_events_total', { outcome: 'applied' })).toBe(1);
    expect(sample(text, 'dave_evaluations_total', { rule })).toBeGreaterThan(0);
    expect(sample(text, 'dave_evaluation_duration_seconds_count', { rule })).toBeGreaterThan(0);
    expect(sample(text, 'dave_findings_changed_total', { rule, change: 'opened' })).toBe(1);
  });
});
