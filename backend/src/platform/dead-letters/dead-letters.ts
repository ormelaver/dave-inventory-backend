import { Inject, Injectable } from '@nestjs/common';
import { and, desc, eq, sql } from 'drizzle-orm';
import { DATABASE, type Database } from '../db/database.ts';
import { deadLetters } from '../db/schema.ts';
import { LogEvent } from '../logging/log-events.ts';
import { type AppLogger, LOGGER } from '../logging/logger.ts';
import { METRICS, type Metrics } from '../metrics/metrics.ts';
import {
  JOB_QUEUE,
  type JobQueue,
  PermanentJobError,
  type ReceivedJob,
} from '../queue/job-queue.ts';
import { type DeadLetterJob, QUEUE_NAMES, type QueueName } from '../queue/queues.ts';

export type DeadLetterRow = typeof deadLetters.$inferSelect;

/**
 * Dead letters. A job that fails on its last try is put
 * on the `dead-letter` queue by the worker runner. `handle` stores it in
 * Postgres and logs `job.dead`. `requeue` puts one back on its queue.
 *
 * The model does not depend on any of this: the next scan repairs whatever
 * a dead job missed.
 */
@Injectable()
export class DeadLetters {
  constructor(
    @Inject(DATABASE) private readonly database: Database,
    @Inject(JOB_QUEUE) private readonly queue: JobQueue,
    @Inject(LOGGER) private readonly logger: AppLogger,
    @Inject(METRICS) private readonly metrics: Metrics,
  ) {}

  async handle(job: ReceivedJob<DeadLetterJob>): Promise<void> {
    const dead = job.data;
    const stored = await this.database.db
      .insert(deadLetters)
      .values({
        tenantId: dead.tenantId,
        queue: dead.queue,
        jobName: dead.jobName,
        jobId: dead.jobId,
        payload: dead.payload,
        error: dead.error,
        attempts: dead.attempts,
        failedAt: new Date(dead.failedAt),
        deadJobId: job.id,
      })
      // This job may be delivered twice; the row and the log line are written once.
      .onConflictDoNothing()
      .returning({ id: deadLetters.id });
    const row = stored[0];
    if (!row) return;
    this.metrics.deadLetterStored(dead.queue);
    this.logger.error(
      {
        event: LogEvent.JobDead,
        tenantId: dead.tenantId,
        deadLetterId: row.id,
        queue: dead.queue,
        jobName: dead.jobName,
        jobId: dead.jobId,
        attempts: dead.attempts,
        error: dead.error,
      },
      'job kept as a dead letter; run it again with: cli.js dead:requeue <deadLetterId>',
    );
  }

  /** The newest dead letters of a tenant. */
  list(tenantId: string, limit = 50): Promise<DeadLetterRow[]> {
    return this.database.db
      .select()
      .from(deadLetters)
      .where(eq(deadLetters.tenantId, tenantId))
      .orderBy(desc(deadLetters.id))
      .limit(limit);
  }

  /**
   * Puts a dead job back on the queue it came from, with the same name and
   * payload and a new id (BullMQ may still hold the old one). Its handler
   * is safe to run again, like every handler here. Returns the row, or
   * null if there is none with this id.
   */
  async requeue(tenantId: string, id: number): Promise<DeadLetterRow | null> {
    const where = and(eq(deadLetters.tenantId, tenantId), eq(deadLetters.id, id));
    const [row] = await this.database.db.select().from(deadLetters).where(where);
    if (!row) return null;
    const known: readonly string[] = Object.values(QUEUE_NAMES);
    if (!known.includes(row.queue)) {
      throw new PermanentJobError(
        `dead letter ${id} names a queue that no longer exists: ${row.queue}`,
      );
    }
    await this.queue.add(row.queue as QueueName, row.jobName as never, row.payload as never);
    await this.database.db
      .update(deadLetters)
      .set({ requeuedAt: sql`now()` })
      .where(where);
    this.logger.info(
      {
        event: LogEvent.JobRequeued,
        tenantId,
        deadLetterId: id,
        queue: row.queue,
        jobName: row.jobName,
      },
      'dead letter put back on its queue',
    );
    return row;
  }
}
