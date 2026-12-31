import { describe, expect, it } from 'vitest';
import { Metrics } from '../../src/platform/metrics/metrics.ts';
import { sample } from '../support/sample.ts';

describe('Metrics', () => {
  it('each method updates its metric', async () => {
    const metrics = new Metrics('worker');
    metrics.scanEnded('partial', 5100);
    metrics.scanEnded('complete', 4000);
    metrics.scanEnded('abandoned');
    metrics.scanSkipped();
    metrics.sliceEnded('succeeded');
    metrics.sliceEnded('succeeded');
    metrics.sliceEnded('denied');
    metrics.inventoryCall('list', 'ok', 40);
    metrics.inventoryCall('list', 'rate-limited', 5);
    metrics.rateLimitWait(1000);
    metrics.rateLimitWait(2500);
    // A counter throws on these; the wait is left out instead.
    metrics.rateLimitWait(-5);
    metrics.rateLimitWait(Number.NaN);
    metrics.rateLimitWait(Number.POSITIVE_INFINITY);
    metrics.webhookAnswered(202);
    metrics.webhookAnswered(401);
    metrics.eventHandled('applied');
    metrics.eventHandled('ignored-duplicate');
    metrics.eventHandled('ignored-duplicate');
    metrics.refetchEnded('not-found');
    metrics.resourceDeleted('scan');
    metrics.evaluationRan('s3-bucket-public', 30, 2, 1);
    metrics.jobFailed('events', false);
    metrics.jobFailed('events', true);
    metrics.deadLetterStored('events');
    metrics.graphCopied(60, 1);
    metrics.relayPassFailed();
    metrics.findingEventConsumed('finding.opened');
    const text = await metrics.text();

    expect(sample(text, 'dave_scans_total', { status: 'partial' })).toBe(1);
    expect(sample(text, 'dave_scans_total', { status: 'complete' })).toBe(1);
    expect(sample(text, 'dave_scans_total', { status: 'abandoned' })).toBe(1);
    // A request that started nothing is not a scan that ended.
    expect(sample(text, 'dave_scans_total', { status: 'skipped' })).toBeNull();
    expect(sample(text, 'dave_scans_skipped_total')).toBe(1);
    expect(sample(text, 'dave_scan_duration_seconds_sum', { status: 'partial' })).toBe(5.1);
    expect(sample(text, 'dave_scan_slices_total', { status: 'succeeded' })).toBe(2);
    expect(sample(text, 'dave_scan_slices_total', { status: 'denied' })).toBe(1);
    expect(
      sample(text, 'dave_inventory_calls_total', { operation: 'list', result: 'rate-limited' }),
    ).toBe(1);
    expect(sample(text, 'dave_inventory_call_duration_seconds_count', { operation: 'list' })).toBe(
      2,
    );
    expect(sample(text, 'dave_inventory_rate_limit_wait_seconds_total')).toBe(3.5);
    expect(sample(text, 'dave_webhook_deliveries_total', { status: '202' })).toBe(1);
    expect(sample(text, 'dave_webhook_deliveries_total', { status: '401' })).toBe(1);
    expect(sample(text, 'dave_events_total', { outcome: 'ignored-duplicate' })).toBe(2);
    expect(sample(text, 'dave_resources_deleted_total', { reason: 'scan' })).toBe(1);
    expect(sample(text, 'dave_evaluations_total', { rule: 's3-bucket-public' })).toBe(1);
    expect(
      sample(text, 'dave_findings_changed_total', { rule: 's3-bucket-public', change: 'opened' }),
    ).toBe(2);
    expect(sample(text, 'dave_job_failures_total', { queue: 'events', final: 'true' })).toBe(1);
    expect(sample(text, 'dave_job_failures_total', { queue: 'events', final: 'false' })).toBe(1);
    expect(sample(text, 'dave_dead_letters_total', { queue: 'events' })).toBe(1);
    expect(sample(text, 'dave_graph_resources_copied_total', { change: 'written' })).toBe(60);
    expect(sample(text, 'dave_refetches_total', { outcome: 'not-found' })).toBe(1);
    expect(sample(text, 'dave_relay_errors_total')).toBe(1);
    expect(sample(text, 'dave_finding_events_consumed_total', { type: 'finding.opened' })).toBe(1);
    // Every sample says which process it came from.
    expect(text).toContain('service="worker"');
  });

  it('a gauge is read when asked; one whose source fails says so and the rest are served', async () => {
    const metrics = new Metrics('worker');
    let depth = 3;
    metrics.gauge('test_depth', 'depth', ['queue'], () =>
      Promise.resolve([{ labels: { queue: 'events' }, value: depth }]),
    );
    metrics.gauge('test_broken', 'broken', [], () => Promise.reject(new Error('redis is down')));
    metrics.gauge('test_broken_by_queue', 'broken', ['queue'], () =>
      Promise.reject(new Error('redis is down')),
    );
    expect(sample(await metrics.text(), 'test_depth', { queue: 'events' })).toBe(3);
    depth = 0;
    const text = await metrics.text();
    expect(sample(text, 'test_depth', { queue: 'events' })).toBe(0);
    // Never 0: that would read as "nothing is waiting".
    expect(sample(text, 'test_broken')).toBeNaN();
    expect(sample(text, 'test_broken_by_queue')).toBeNull();
  });

  it('a gauge whose source never answers is given up after 2 seconds', async () => {
    const metrics = new Metrics('worker');
    metrics.gauge('test_stuck', 'stuck', [], () => new Promise(() => undefined));
    metrics.gauge('test_fine', 'fine', [], () => Promise.resolve([{ labels: {}, value: 7 }]));
    const started = Date.now();
    const text = await metrics.text();
    expect(Date.now() - started).toBeLessThan(3000);
    expect(sample(text, 'test_stuck')).toBeNaN();
    expect(sample(text, 'test_fine')).toBe(7);
  });
});
