import { type BeforeApplicationShutdown, Inject, Injectable } from '@nestjs/common';
import { and, asc, inArray, isNull, sql } from 'drizzle-orm';
import { APP_CONFIG } from '../../config/config.module.ts';
import type { AppConfig } from '../../config/config.ts';
import { DATABASE, type Database } from '../db/database.ts';
import { outbox, pendingChecks } from '../db/schema.ts';
import { LogEvent } from '../logging/log-events.ts';
import { type AppLogger, LOGGER, errorFields } from '../logging/logger.ts';
import { METRICS, type Metrics } from '../metrics/metrics.ts';
import { JOB_QUEUE, type JobQueue, jobId } from '../queue/job-queue.ts';
import { QUEUE_NAMES } from '../queue/queues.ts';
import { continueTrace } from '../tracing/tracing.ts';
import { withTimeout } from '../with-timeout.ts';
import { TOPICS, TOPIC_ROUTES, type Topic, outboxJobId } from './outbox.ts';

/** Outbox rows published per transaction. */
const BATCH = 100;
/** How long one queue call may take before the pass gives up and tries again later. */
const QUEUE_TIMEOUT_MS = 5000;
/** At most one `relay.error` line per this many milliseconds while a failure lasts. */
const ERROR_LOG_EVERY_MS = 10_000;
/** The advisory lock "one relay publishes at a time". */
const PUBLISH_LOCK = 2;

/**
 * Carries what Postgres recorded over to the queue.
 * Every worker runs one, in a loop, every `RELAY_POLL_MS`. A pass does two
 * things:
 *
 *   1. For each tenant and check with a request in `pending_checks`, adds
 *      an `evaluate` job. The job id is built from both, so a check that is
 *      already waiting or running is not queued twice.
 *   2. Publishes unpublished outbox rows, in id order, and marks them.
 *
 * Both are safe to repeat and safe to lose: the rows stay in Postgres until
 * the work they stand for has committed, and the next pass sees them again.
 */
@Injectable()
export class Relay implements BeforeApplicationShutdown {
  private timer: NodeJS.Timeout | null = null;
  private pass: Promise<void> = Promise.resolve();
  private started = false;
  private lastErrorLoggedAt = 0;
  private errorsNotLogged = 0;

  constructor(
    @Inject(DATABASE) private readonly database: Database,
    @Inject(JOB_QUEUE) private readonly queue: JobQueue,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(LOGGER) private readonly logger: AppLogger,
    @Inject(METRICS) private readonly metrics: Metrics,
  ) {}

  /** Starts the loop. Calling it again does nothing. */
  start(): void {
    if (this.started) return;
    this.started = true;
    this.schedule(0);
  }

  /** Stops the loop and waits for a pass in flight, before the connections close. */
  async beforeApplicationShutdown(): Promise<void> {
    this.started = false;
    if (this.timer) clearTimeout(this.timer);
    await this.pass;
  }

  private schedule(delayMs: number): void {
    this.timer = setTimeout(() => {
      this.pass = this.tick()
        .then(
          () => undefined,
          (error: unknown) => this.logError(error),
        )
        .finally(() => {
          if (this.started) this.schedule(this.config.relayPollMs);
        });
    }, delayMs);
  }

  /** One pass. Tests call it directly. */
  async tick(): Promise<{ woken: number; published: number }> {
    // The two halves do not depend on each other: if waking fails, findings
    // that are already recorded are still published, and the pass then fails.
    let woken = 0;
    let wakeError: Error | undefined;
    try {
      woken = await this.wakeEvaluations();
    } catch (error) {
      wakeError =
        error instanceof Error ? error : new Error('waking evaluations failed', { cause: error });
    }
    let published = 0;
    for (;;) {
      const count = await this.publishBatch();
      published += count;
      if (count < BATCH) break;
    }
    if (wakeError) throw wakeError;
    return { woken, published };
  }

  private async wakeEvaluations(): Promise<number> {
    // One row per tenant and check. Many requests become one run; the run
    // continues the trace of the oldest request that has one.
    const waiting = await this.database.db
      .select({
        tenantId: pendingChecks.tenantId,
        ruleId: pendingChecks.ruleId,
        traceparent: sql<
          string | null
        >`(array_agg(${pendingChecks.traceparent} order by ${pendingChecks.id}) filter (where ${pendingChecks.traceparent} is not null))[1]`,
      })
      .from(pendingChecks)
      .groupBy(pendingChecks.tenantId, pendingChecks.ruleId);
    for (const { tenantId, ruleId, traceparent } of waiting) {
      await continueTrace(traceparent ? { traceparent } : null, () =>
        queued(
          this.queue.add(
            QUEUE_NAMES.evaluate,
            'evaluate',
            { tenantId, ruleId },
            // The queue removes the job when it is done, so the same id can be queued for the next run.
            { jobId: jobId('evaluate', tenantId, ruleId) },
          ),
        ),
      );
    }
    return waiting.length;
  }

  /**
   * Publishes up to `BATCH` rows, lowest id first. Only one relay publishes
   * at a time (a transaction-level advisory lock; the others skip their
   * turn), so two batches never overtake each other. What this
   * gives: the rows of one check reach the queue in the order its runs
   * committed them, so a finding's `opened` is queued before its
   * `resolved`. Across checks a lower id can be queued after a higher one,
   * because ids are given at insert and rows appear at commit.
   *
   * A row that cannot be added stops the batch, and the rows behind it
   * wait: skipping it would break the order.
   *
   * If this stops after adding a job and before the commit, the rows stay
   * unpublished and the next pass adds the same jobs again. BullMQ drops a
   * job whose id it still holds. It keeps finished `finding-events` jobs
   * for 24 hours, up to 100,000 of them; a repeat after that would reach
   * the consumer a second time.
   */
  private async publishBatch(): Promise<number> {
    return this.database.transaction(async (tx) => {
      const lock = await tx.execute<{ locked: boolean }>(
        sql`select pg_try_advisory_xact_lock(${PUBLISH_LOCK}, 0) as locked`,
      );
      if (!lock.rows[0]?.locked) return 0;

      const rows = await tx
        .select()
        .from(outbox)
        .where(and(isNull(outbox.publishedAt), inArray(outbox.topic, TOPICS)))
        .orderBy(asc(outbox.id))
        .limit(BATCH);
      if (rows.length === 0) return 0;

      for (const row of rows) {
        const topic = row.topic as Topic;
        const data = { ...row.payload, outboxId: String(row.id), tenantId: row.tenantId };
        // The payload was written by `writeOutbox` for this topic; the
        // queue's own types cannot see that, hence the cast.
        await continueTrace(row.traceparent ? { traceparent: row.traceparent } : null, () =>
          queued(
            this.queue.add(TOPIC_ROUTES[topic], topic as never, data as never, {
              jobId: outboxJobId(row.id),
            }),
          ),
        );
      }
      await tx
        .update(outbox)
        .set({ publishedAt: sql`now()` })
        // "Not yet published" is always true here; saying it lets Postgres use
        // the small index of unpublished rows instead of reading the table.
        .where(
          and(
            inArray(
              outbox.id,
              rows.map((row) => row.id),
            ),
            isNull(outbox.publishedAt),
          ),
        );

      for (const row of rows) {
        this.logger.debug(
          {
            event: LogEvent.OutboxPublished,
            tenantId: row.tenantId,
            outboxId: row.id,
            topic: row.topic,
          },
          'outbox row published',
        );
      }
      return rows.length;
    });
  }

  /** Counts every failed pass. A failure that lasts (Redis or Postgres down) is logged once every ten seconds, not on every pass. */
  private logError(error: unknown): void {
    this.metrics.relayPassFailed();
    const now = Date.now();
    if (now - this.lastErrorLoggedAt < ERROR_LOG_EVERY_MS) {
      this.errorsNotLogged += 1;
      return;
    }
    this.logger.error(
      {
        event: LogEvent.RelayError,
        ...errorFields(error),
        failedPassesNotLogged: this.errorsNotLogged,
      },
      'relay pass failed; it will run again',
    );
    this.lastErrorLoggedAt = now;
    this.errorsNotLogged = 0;
  }
}

/** One call to the queue, given up after `QUEUE_TIMEOUT_MS`. */
function queued<T>(work: Promise<T>): Promise<T> {
  return withTimeout(work, QUEUE_TIMEOUT_MS, `no answer from the queue in ${QUEUE_TIMEOUT_MS} ms`);
}
