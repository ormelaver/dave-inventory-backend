import { Inject, Injectable, type OnApplicationBootstrap } from '@nestjs/common';
import { LogEvent } from '../../../platform/logging/log-events.ts';
import { type AppLogger, LOGGER } from '../../../platform/logging/logger.ts';
import { METRICS, type Metrics } from '../../../platform/metrics/metrics.ts';
import { BullWorkerRunner } from '../../../platform/queue/bullmq.worker-runner.ts';
import type { ReceivedJob } from '../../../platform/queue/job-queue.ts';
import { type FindingEventJob, QUEUE_NAMES } from '../../../platform/queue/queues.ts';

/**
 * Reads `finding-events` and logs each one. It stands in for whatever would
 * act on findings in production (a ticket, a page, a dashboard).
 *
 * One job at a time, so events are normally logged in the order the relay
 * published them. Neither order nor once-only is guaranteed here:
 *   - delivery is at-least-once: if this process dies between logging and
 *     acknowledging, the job runs again;
 *   - a job that failed or stalled comes back later, after jobs that were
 *     behind it, so a `finding.resolved` can be logged before its
 *     `finding.opened`.
 * A consumer that must not repeat or reorder its effect would remember the
 * highest `outboxId` it handled for each `findingId`.
 */
@Injectable()
export class FindingsConsumer implements OnApplicationBootstrap {
  constructor(
    @Inject(BullWorkerRunner) private readonly runner: BullWorkerRunner,
    @Inject(LOGGER) private readonly logger: AppLogger,
    @Inject(METRICS) private readonly metrics: Metrics,
  ) {}

  onApplicationBootstrap(): void {
    this.register();
  }

  register(): void {
    this.runner.register(
      QUEUE_NAMES.findingEvents,
      (job) => Promise.resolve(this.handle(job as ReceivedJob<FindingEventJob>)),
      { concurrency: 1 },
    );
  }

  handle(job: ReceivedJob<FindingEventJob>): void {
    const { type, tenantId, outboxId, findingId, ruleId, arn, occurredAt, reason, causes } =
      job.data;
    const opened = type === 'finding.opened';
    this.metrics.findingEventConsumed(type);
    this.logger.info(
      {
        event: opened ? LogEvent.FindingOpened : LogEvent.FindingResolved,
        tenantId,
        outboxId,
        findingId,
        ruleId,
        arn,
        occurredAt,
        ...(job.data.reasonCode !== undefined && { reasonCode: job.data.reasonCode }),
        ...(reason !== undefined && { reason }),
        ...(job.data.seen !== undefined && { seen: job.data.seen }),
        ...(causes !== undefined && { causes }),
        ...(job.data.evaluationId !== undefined && { evaluationId: job.data.evaluationId }),
        details: job.data.details,
      },
      opened
        ? `finding opened: ${ruleId}`
        : `finding resolved: ${ruleId} (${reason ?? 'no reason'})`,
    );
  }
}
