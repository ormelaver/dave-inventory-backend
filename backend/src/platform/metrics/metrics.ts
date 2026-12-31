import { Counter, Gauge, Histogram, Registry, collectDefaultMetrics } from 'prom-client';
import { withTimeout } from '../with-timeout.ts';

/**
 * Prometheus metrics.
 *
 * Each counter and histogram has one method here, and the code that does
 * the work calls it where the thing happens: `scanEnded`, `eventHandled`
 * and so on. Nothing is read from the log lines, so a log line can
 * be added, renamed or removed without changing a number.
 *
 * The gauges (queue depth, outbox lag, open findings) are states, not
 * happenings. They are read from Redis and Postgres when Prometheus asks:
 * see `gauges.ts`.
 */
export class Metrics {
  readonly registry = new Registry();

  private readonly counter = (name: string, help: string, labelNames: string[] = []) =>
    new Counter({ name, help, labelNames, registers: [this.registry] });
  private readonly seconds = (
    name: string,
    help: string,
    labelNames: string[],
    buckets: number[],
  ) => new Histogram({ name, help, labelNames, buckets, registers: [this.registry] });

  private readonly scans = this.counter('dave_scans_total', 'Scans that ended, by status', [
    'status',
  ]);
  private readonly scansSkipped = this.counter(
    'dave_scans_skipped_total',
    'Scan requests that started nothing, because a scan was already running',
  );
  private readonly scanSeconds = this.seconds(
    'dave_scan_duration_seconds',
    'From a scan row being created to the scan finishing',
    ['status'],
    [1, 2, 5, 10, 20, 30, 60, 120, 300],
  );
  private readonly slices = this.counter(
    'dave_scan_slices_total',
    'Slices (one type in one region) that ended, by status',
    ['status'],
  );
  private readonly calls = this.counter(
    'dave_inventory_calls_total',
    'Calls to the inventory API, by operation and result',
    ['operation', 'result'],
  );
  private readonly callSeconds = this.seconds(
    'dave_inventory_call_duration_seconds',
    'How long one call to the inventory API took',
    ['operation'],
    [0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
  );
  private readonly rateLimitWaited = this.counter(
    'dave_inventory_rate_limit_wait_seconds_total',
    'Seconds the inventory queue was told to wait by 429 answers',
  );
  private readonly deliveries = this.counter(
    'dave_webhook_deliveries_total',
    'Webhook deliveries, by the HTTP status answered',
    ['status'],
  );
  private readonly events = this.counter(
    'dave_events_total',
    'Events handled by a worker, by outcome',
    ['outcome'],
  );
  private readonly fetches = this.counter(
    'dave_refetches_total',
    'Single-resource fetches asked for by events, by outcome',
    ['outcome'],
  );
  private readonly deletions = this.counter(
    'dave_resources_deleted_total',
    'Resources marked deleted, by reason',
    ['reason'],
  );
  private readonly evaluations = this.counter('dave_evaluations_total', 'Check runs', ['rule']);
  private readonly evaluationSeconds = this.seconds(
    'dave_evaluation_duration_seconds',
    'How long one run of a check took',
    ['rule'],
    [0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30],
  );
  private readonly findings = this.counter(
    'dave_findings_changed_total',
    'Findings opened and resolved by check runs',
    ['rule', 'change'],
  );
  private readonly jobFailures = this.counter(
    'dave_job_failures_total',
    'Job tries that failed, by queue and whether it was the last try',
    ['queue', 'final'],
  );
  private readonly deadLetters = this.counter(
    'dave_dead_letters_total',
    'Jobs stored as dead letters, by the queue they failed on',
    ['queue'],
  );
  private readonly graphCopies = this.counter(
    'dave_graph_resources_copied_total',
    'Resources written to or removed from the graph',
    ['change'],
  );
  private readonly relayErrors = this.counter(
    'dave_relay_errors_total',
    'Relay passes that failed',
  );

  private readonly consumed = this.counter(
    'dave_finding_events_consumed_total',
    'Finding events the consumer received, by type',
    ['type'],
  );

  constructor(service: string) {
    this.registry.setDefaultLabels({ service });
    collectDefaultMetrics({ register: this.registry });
  }

  /** A scan ended. `durationMs` runs from the scan row being created; an abandoned scan has none. */
  scanEnded(status: 'complete' | 'partial' | 'abandoned', durationMs?: number): void {
    this.scans.inc({ status });
    if (durationMs !== undefined) this.scanSeconds.observe({ status }, durationMs / 1000);
  }

  /** A scan request started nothing, because a scan was already running. */
  scanSkipped(): void {
    this.scansSkipped.inc();
  }

  /** One slice of a scan ended. */
  sliceEnded(status: 'succeeded' | 'denied' | 'failed'): void {
    this.slices.inc({ status });
  }

  /** One call to the inventory API answered, or failed to. */
  inventoryCall(operation: 'list' | 'fetch', result: string, durationMs: number): void {
    this.calls.inc({ operation, result });
    this.callSeconds.observe({ operation }, durationMs / 1000);
  }

  /** The inventory API answered 429 and told us to wait this long. */
  rateLimitWait(retryAfterMs: number): void {
    // A counter throws on a step that is negative or not a finite number.
    if (Number.isFinite(retryAfterMs) && retryAfterMs > 0) {
      this.rateLimitWaited.inc(retryAfterMs / 1000);
    }
  }

  /** The receiver answered a webhook delivery with this HTTP status. */
  webhookAnswered(status: number): void {
    this.deliveries.inc({ status: String(status) });
  }

  /** A worker handled an event: `applied`, `merged`, `refetch`, `ignored-duplicate` and so on. */
  eventHandled(outcome: string): void {
    this.events.inc({ outcome });
  }

  /** A fetch that an event asked for ended: `applied`, `not-found`, `denied`, `gave-up` and so on. */
  refetchEnded(outcome: string): void {
    this.fetches.inc({ outcome });
  }

  /** A resource was marked deleted, by what said so. */
  resourceDeleted(reason: 'event' | 'fetch-404' | 'scan'): void {
    this.deletions.inc({ reason });
  }

  /** One run of a check ended, having opened and resolved this many findings. */
  evaluationRan(rule: string, durationMs: number, opened: number, resolved: number): void {
    this.evaluations.inc({ rule });
    this.evaluationSeconds.observe({ rule }, durationMs / 1000);
    this.findings.inc({ rule, change: 'opened' }, opened);
    this.findings.inc({ rule, change: 'resolved' }, resolved);
  }

  /** One try of a job failed. `final` when the queue will not try it again. */
  jobFailed(queue: string, final: boolean): void {
    this.jobFailures.inc({ queue, final: String(final) });
  }

  /** A job that failed for good was stored as a dead letter. */
  deadLetterStored(queue: string): void {
    this.deadLetters.inc({ queue });
  }

  /** One `graph-sync` job wrote and removed this many resources in the graph. */
  graphCopied(written: number, removed: number): void {
    this.graphCopies.inc({ change: 'written' }, written);
    this.graphCopies.inc({ change: 'removed' }, removed);
  }

  /** One pass of the relay failed. */
  relayPassFailed(): void {
    this.relayErrors.inc();
  }

  /** The consumer received a finding event. */
  findingEventConsumed(type: 'finding.opened' | 'finding.resolved'): void {
    this.consumed.inc({ type });
  }

  /**
   * Adds a gauge whose values are read when Prometheus asks. `read`
   * returns one entry per label set. If it fails, or takes longer than
   * 2 seconds, the gauge has no values in that scrape (NaN if it has no
   * labels) and the others are still served.
   */
  gauge<L extends string>(
    name: string,
    help: string,
    labelNames: L[],
    read: () => Promise<{ labels: Record<L, string>; value: number }[]>,
  ): void {
    new Gauge({
      name,
      help,
      labelNames,
      registers: [this.registry],
      async collect() {
        this.reset();
        try {
          for (const { labels, value } of await withTimeout(read(), GAUGE_TIMEOUT_MS)) {
            this.set(labels, value);
          }
        } catch {
          // Redis or Postgres is down or slow. A gauge with labels is left empty.
          // One without labels always has a value, so it says NaN: a 0
          // would read as "nothing is waiting".
          if (labelNames.length === 0) this.set(Number.NaN);
        }
      },
    });
  }

  /** The text Prometheus reads. */
  text(): Promise<string> {
    return this.registry.metrics();
  }
}

/** How long one gauge may take to read its source. A worker's Redis connection waits for ever when Redis is down. */
const GAUGE_TIMEOUT_MS = 2000;

/** Injection token for the process's `Metrics`. */
export const METRICS = Symbol('METRICS');
