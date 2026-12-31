import { Inject, Injectable, type OnModuleInit } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { DATABASE, type Database } from '../db/database.ts';
import { TOPICS } from '../outbox/outbox.ts';
import { BullJobQueue } from '../queue/bullmq.job-queue.ts';
import { QUEUE_NAMES } from '../queue/queues.ts';
import { METRICS, type Metrics } from './metrics.ts';

const STATES = ['waiting', 'prioritized', 'active', 'delayed', 'failed'] as const;

/**
 * Queue depth and the age of the oldest waiting job, per queue, read from
 * Redis when Prometheus asks. Only the worker serves them: the numbers are
 * the same from any process, and the receiver's `/metrics` is on the public
 * webhook port, where a request must not cost Redis commands.
 */
@Injectable()
export class QueueGauges implements OnModuleInit {
  constructor(
    @Inject(METRICS) private readonly metrics: Metrics,
    @Inject(BullJobQueue) private readonly queues: BullJobQueue,
  ) {}

  onModuleInit(): void {
    const names = Object.values(QUEUE_NAMES);
    this.metrics.gauge(
      'dave_queue_jobs',
      'Jobs in each queue, by state',
      ['queue', 'state'],
      // The queues are asked together: they share one time limit.
      async () => {
        const perQueue = await Promise.all(
          names.map(async (queue) => {
            const counts = await this.queues.queue(queue).getJobCounts(...STATES);
            return STATES.map((state) => ({ labels: { queue, state }, value: counts[state] ?? 0 }));
          }),
        );
        return perQueue.flat();
      },
    );
    this.metrics.gauge(
      'dave_queue_oldest_waiting_seconds',
      'Age of the oldest job still waiting in each queue; 0 when none waits',
      ['queue'],
      () =>
        Promise.all(
          names.map(async (queue) => {
            // The first job of each list, oldest first.
            const [[waiting], [prioritized]] = await Promise.all([
              this.queues.queue(queue).getJobs(['waiting'], 0, 0, true),
              this.queues.queue(queue).getJobs(['prioritized'], 0, 0, true),
            ]);
            const added = [waiting, prioritized]
              .filter((job) => job !== undefined)
              .map((job) => job.timestamp);
            const oldest = added.length > 0 ? Math.min(...added) : null;
            return {
              labels: { queue },
              value: oldest === null ? 0 : Math.max(0, (Date.now() - oldest) / 1000),
            };
          }),
        ),
    );
  }
}

/** States read from Postgres when Prometheus asks. Counted over all tenants. */
@Injectable()
export class DatabaseGauges implements OnModuleInit {
  constructor(
    @Inject(METRICS) private readonly metrics: Metrics,
    @Inject(DATABASE) private readonly database: Database,
  ) {}

  private async rows<T extends Record<string, unknown>>(
    query: ReturnType<typeof sql>,
  ): Promise<T[]> {
    return (await this.database.db.execute(query)).rows as T[];
  }

  onModuleInit(): void {
    const one = (value: unknown) => [{ labels: {}, value: Number(value ?? 0) }];
    // Rows with a topic no route knows are never published; they are not lag.
    const topics = sql.join(
      TOPICS.map((topic) => sql`${topic}`),
      sql`, `,
    );
    const unpublished = () =>
      this.rows<{ rows: number; oldest: number }>(sql`
        select count(*)::int as rows,
               coalesce(extract(epoch from now() - min(created_at)), 0)::float as oldest
        from outbox where published_at is null and topic in (${topics})`);

    this.metrics.gauge('dave_outbox_unpublished', 'Outbox rows not yet published', [], async () =>
      one((await unpublished())[0]?.rows),
    );
    this.metrics.gauge(
      'dave_outbox_oldest_unpublished_seconds',
      'Age of the oldest outbox row not yet published (the outbox lag); 0 when none waits',
      [],
      async () => one((await unpublished())[0]?.oldest),
    );
    this.metrics.gauge(
      'dave_pending_checks',
      'Requests for a check to run that no run has answered yet',
      [],
      async () =>
        one(
          (await this.rows<{ n: number }>(sql`select count(*)::int as n from pending_checks`))[0]
            ?.n,
        ),
    );
    this.metrics.gauge('dave_open_findings', 'Open findings, by check', ['rule'], async () =>
      (
        await this.rows<{ rule: string; n: number }>(
          sql`select rule_id as rule, count(*)::int as n from findings where status = 'open' group by rule_id`,
        )
      ).map((row) => ({ labels: { rule: row.rule }, value: row.n })),
    );
    this.metrics.gauge(
      'dave_resources',
      'Stored resources, live and deleted',
      ['state'],
      async () => {
        const [row] = await this.rows<{ live: number; deleted: number }>(sql`
        select count(*) filter (where deleted_at is null)::int as live,
               count(*) filter (where deleted_at is not null)::int as deleted
        from resources`);
        return [
          { labels: { state: 'live' }, value: row?.live ?? 0 },
          { labels: { state: 'deleted' }, value: row?.deleted ?? 0 },
        ];
      },
    );
    this.metrics.gauge(
      'dave_dead_letters_waiting',
      'Dead letters nobody has put back on a queue',
      [],
      async () =>
        one(
          (
            await this.rows<{ n: number }>(
              sql`select count(*)::int as n from dead_letters where requeued_at is null`,
            )
          )[0]?.n,
        ),
    );
    this.metrics.gauge(
      'dave_last_scan_age_seconds',
      'Seconds since the last scan that ended, by its status; no value before the first one',
      ['status'],
      async () =>
        (
          await this.rows<{ status: string; age: number }>(sql`
            select status, extract(epoch from now() - finished_at)::float as age
            from scans where finished_at is not null order by finished_at desc limit 1`)
        ).map((row) => ({ labels: { status: row.status }, value: row.age })),
    );
  }
}
