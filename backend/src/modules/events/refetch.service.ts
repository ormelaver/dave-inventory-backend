import { Inject, Injectable } from '@nestjs/common';
import { DATABASE, type Database } from '../../platform/db/database.ts';
import { LogEvent } from '../../platform/logging/log-events.ts';
import { type AppLogger, LOGGER, type LogFields } from '../../platform/logging/logger.ts';
import { METRICS, type Metrics } from '../../platform/metrics/metrics.ts';
import {
  PermanentJobError,
  RateLimitedError,
  type ReceivedJob,
} from '../../platform/queue/job-queue.ts';
import type { FetchResourceJob } from '../../platform/queue/queues.ts';
import { INVENTORY_CLIENT, type InventoryClient } from '../inventory-client/inventory-client.ts';
import { type Change, InventoryWriter, snapshotChange } from '../inventory/inventory.writer.ts';

/**
 * Handles `fetch-resource`: one API call for one resource, asked for by an
 * event that did not carry enough to be applied.
 * What comes back goes through the same write path as everything else, so
 * a fetch that is late or repeated cannot overwrite newer data.
 */
@Injectable()
export class RefetchService {
  constructor(
    @Inject(DATABASE) private readonly database: Database,
    @Inject(INVENTORY_CLIENT) private readonly client: InventoryClient,
    @Inject(InventoryWriter) private readonly writer: InventoryWriter,
    @Inject(LOGGER) private readonly logger: AppLogger,
    @Inject(METRICS) private readonly metrics: Metrics,
  ) {}

  async handle(job: ReceivedJob<FetchResourceJob>): Promise<void> {
    const { tenantId, arn, version, eventId } = job.data;
    const fields = {
      event: LogEvent.RefetchResult,
      tenantId,
      eventId,
      resourceType: job.data.resourceType,
      arn,
      announcedVersion: version,
    };

    // The database's clock, like every other time the model compares.
    const sentAt = await this.database.now();
    const result = await this.client.fetchResource(arn);
    switch (result.kind) {
      case 'ok': {
        if (result.value.arn !== arn) {
          this.fail(fields, `asked for ${arn}, got ${result.value.arn}`);
        }
        const fetchedVersion = result.value.version;
        const applied = await this.apply(job.data, snapshotChange(result.value, 'refetch', sentAt));
        const { decision } = applied;
        const outcome =
          decision.action === 'store'
            ? 'applied'
            : decision.action === 'ignore' && decision.reason === 'unchanged'
              ? 'unchanged'
              : `ignored-${decision.action === 'ignore' ? decision.reason : decision.action}`;
        this.metrics.refetchEnded(outcome);
        this.logger.info(
          {
            ...fields,
            outcome,
            fetchedVersion,
            storedVersion: applied.versionBefore,
            ...this.writer.changeFields(applied),
          },
          `fetched resource: ${outcome}`,
        );
        this.writer.logOutcomes(tenantId, [applied], { eventId });
        if (fetchedVersion < version) {
          // The API answered with less than the event announced. What it gave
          // is stored (if newer than ours); the announced version is still owed.
          this.retryOrGiveUp(
            job,
            fields,
            `the API returned version ${fetchedVersion}, the event announced ${version}`,
          );
        }
        return;
      }

      case 'not-found': {
        // The resource existed at the announced version and was gone when
        // this request was sent.
        const applied = await this.apply(job.data, {
          identity: {
            arn,
            type: job.data.resourceType,
            region: job.data.region,
            accountId: job.data.accountId,
            id: null,
          },
          input: { kind: 'absence', announcedVersion: version, observedAt: sentAt },
          lastModified: null,
        });
        this.metrics.refetchEnded('not-found');
        this.logger.info(
          { ...fields, outcome: 'not-found', ...this.writer.changeFields(applied) },
          'fetched resource: it no longer exists',
        );
        this.writer.logOutcomes(tenantId, [applied], { eventId });
        return;
      }

      case 'denied':
        // The event announced a version we are not allowed to read. Nothing
        // is written. A scan that can read this slice will store it; until
        // then our copy may be behind.
        this.metrics.refetchEnded('denied');
        this.logger.warn(
          { ...fields, outcome: 'denied', error: result.message },
          'fetch denied: the announced version cannot be read, so our copy may be behind',
        );
        return;

      case 'rate-limited':
        this.metrics.rateLimitWait(result.retryAfterMs);
        this.logger.info(
          {
            event: LogEvent.RateLimitWait,
            tenantId,
            eventId,
            arn,
            retryAfterMs: result.retryAfterMs,
          },
          'simulator answered 429; waiting',
        );
        throw new RateLimitedError(result.retryAfterMs);

      case 'failed': {
        const message = `${result.status ?? 'no response'}: ${result.message}`;
        if (!result.retryable) this.fail(fields, message);
        this.retryOrGiveUp(job, fields, message);
      }
    }
  }

  /**
   * Fails the job so that the queue retries it. On the last attempt it first
   * logs that the fetch is given up, and what that leaves behind.
   */
  private retryOrGiveUp(
    job: ReceivedJob<FetchResourceJob>,
    fields: LogFields,
    message: string,
  ): never {
    if (job.attempt >= job.maxAttempts) {
      this.metrics.refetchEnded('gave-up');
      this.logger.error(
        { ...fields, outcome: 'gave-up', error: message, attempts: job.attempt },
        'fetch given up after the last attempt; our copy may be behind until a scan ' +
          'reads this slice or another event arrives',
      );
    }
    throw new Error(message);
  }

  /** Fails the job for good: an answer that no retry would change. */
  private fail(fields: LogFields, message: string): never {
    this.metrics.refetchEnded('failed');
    this.logger.error(
      { ...fields, outcome: 'failed', error: message },
      'fetch failed and will not be tried again; our copy may be behind until a scan ' +
        'reads this slice or another event arrives',
    );
    throw new PermanentJobError(message);
  }

  private async apply(data: FetchResourceJob, change: Change) {
    const [applied] = await this.database.transaction((tx) =>
      this.writer.apply(tx, data.tenantId, [change], { eventId: data.eventId }),
    );
    if (!applied) throw new Error('the write path returned no result');
    return applied;
  }
}
