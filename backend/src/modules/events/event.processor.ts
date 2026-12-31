import { Inject, Injectable } from '@nestjs/common';
import { DATABASE, type Database } from '../../platform/db/database.ts';
import { LogEvent, type LogEventName } from '../../platform/logging/log-events.ts';
import { type AppLogger, LOGGER } from '../../platform/logging/logger.ts';
import { METRICS, type Metrics } from '../../platform/metrics/metrics.ts';
import {
  JOB_QUEUE,
  type JobQueue,
  PermanentJobError,
  type ReceivedJob,
  jobId,
} from '../../platform/queue/job-queue.ts';
import { type EventJob, QUEUE_NAMES } from '../../platform/queue/queues.ts';
import type { Decision } from '../inventory/decide.ts';
import { InventoryWriter } from '../inventory/inventory.writer.ts';
import { eventSchema, toChange } from './event-types.ts';

/**
 * What became of an event. Each run of an event job logs one. A delivery
 * normally has one run; a job retried after a crash logs again.
 */
type EventOutcome =
  | 'applied'
  | 'merged'
  | 'refetch'
  | 'deleted'
  | 'ignored-duplicate'
  | 'ignored-older'
  | 'ignored-before-absence';

/**
 * Handles one webhook delivery from the `events` queue: applies it through
 * the model's write path and logs the outcome. Deliveries can repeat and
 * arrive in any order; `decide()` compares versions, so running this twice
 * or out of order leaves the same data.
 */
@Injectable()
export class EventProcessor {
  constructor(
    @Inject(DATABASE) private readonly database: Database,
    @Inject(JOB_QUEUE) private readonly queue: JobQueue,
    @Inject(InventoryWriter) private readonly writer: InventoryWriter,
    @Inject(LOGGER) private readonly logger: AppLogger,
    @Inject(METRICS) private readonly metrics: Metrics,
  ) {}

  async handle(job: ReceivedJob<EventJob>): Promise<void> {
    const { tenantId } = job.data;
    const parsed = eventSchema.safeParse(job.data.event);
    // The receiver validated it, so this only fires on a bug of ours.
    if (!parsed.success) throw new PermanentJobError('event job holds an invalid event');
    const event = parsed.data;
    const options = { eventId: event.eventId };

    const [result] = await this.database.transaction((tx) =>
      this.writer.apply(tx, tenantId, [toChange(event)], options),
    );
    if (!result) throw new Error('the write path returned no result');

    if (result.decision.action === 'refetch') {
      // Queued after the commit. If the worker dies in between, this job
      // runs again, decides "refetch" again and queues it then.
      //
      // The job id makes a repeated delivery share one fetch while that
      // fetch is waiting or running. Once it has finished, the job is
      // forgotten: a later delivery that still needs the fetch (the first
      // was denied, or failed on every attempt) queues a new one.
      await this.queue.add(
        QUEUE_NAMES.inventoryApi,
        'fetch-resource',
        {
          tenantId,
          arn: event.arn,
          version: event.version,
          eventId: event.eventId,
          resourceType: event.resourceType,
          region: event.region,
          accountId: event.accountId,
        },
        { jobId: jobId('fetch', tenantId, event.arn, event.version), removeWhenDone: true },
      );
    }

    const { logEvent, outcome, message } = describe(result.decision);
    this.metrics.eventHandled(outcome);
    this.logger.info(
      {
        event: logEvent,
        tenantId,
        eventId: event.eventId,
        eventType: event.type,
        resourceType: event.resourceType,
        arn: event.arn,
        version: event.version,
        storedVersion: result.versionBefore,
        outcome,
        // From the receiver taking the delivery to this line, by the two processes' clocks.
        waitedMs: Date.now() - Date.parse(job.data.receivedAt),
        ...this.writer.changeFields(result),
      },
      message,
    );
    this.writer.logOutcomes(tenantId, [result], options);
  }
}

function describe(decision: Decision): {
  logEvent: LogEventName;
  outcome: EventOutcome;
  message: string;
} {
  switch (decision.action) {
    case 'store':
      return { logEvent: LogEvent.EventApplied, outcome: 'applied', message: 'event applied' };
    case 'merge':
      return {
        logEvent: LogEvent.EventMerged,
        outcome: 'merged',
        message: 'event merged into the stored resource',
      };
    case 'refetch':
      return {
        logEvent: LogEvent.EventRefetch,
        outcome: 'refetch',
        message: 'event needs the resource fetched',
      };
    case 'delete':
    case 'mark-absent':
      return {
        logEvent: LogEvent.EventApplied,
        outcome: 'deleted',
        message: 'event applied: resource deleted',
      };
    case 'ignore': {
      const outcome: EventOutcome =
        decision.reason === 'older'
          ? 'ignored-older'
          : decision.reason === 'before-absence'
            ? 'ignored-before-absence'
            : 'ignored-duplicate';
      const why = {
        'ignored-duplicate': 'this version is already stored',
        'ignored-older': 'a newer version is already stored',
        'ignored-before-absence': 'it happened before the resource was seen to be gone',
      }[outcome];
      return { logEvent: LogEvent.EventIgnored, outcome, message: `event ignored: ${why}` };
    }
  }
}
