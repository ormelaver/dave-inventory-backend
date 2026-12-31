import { Inject, Injectable, type OnApplicationBootstrap } from '@nestjs/common';
import { APP_CONFIG } from '../config/config.module.ts';
import type { AppConfig } from '../config/config.ts';
import { EventProcessor } from '../modules/events/event.processor.ts';
import { FindingsEngine } from '../modules/findings/engine/findings.engine.ts';
import { GraphSyncService } from '../modules/graph/graph-sync.service.ts';
import { RefetchService } from '../modules/events/refetch.service.ts';
import { ScanService } from '../modules/scan/scan.service.ts';
import { DeadLetters } from '../platform/dead-letters/dead-letters.ts';
import { Relay } from '../platform/outbox/relay.ts';
import { BullWorkerRunner } from '../platform/queue/bullmq.worker-runner.ts';
import type { ReceivedJob } from '../platform/queue/job-queue.ts';
import {
  type DeadLetterJob,
  type EvaluateJob,
  type EventJob,
  type FetchResourceJob,
  type GraphSyncJob,
  type ListPageJob,
  QUEUE_NAMES,
  type ScanStartJob,
} from '../platform/queue/queues.ts';

/**
 * The worker's job handlers, one line per queue: this is the map from a
 * queue to the code that handles its jobs. `WORKER_QUEUES` decides which of
 * them this process actually starts.
 */
@Injectable()
export class WorkerProcessors implements OnApplicationBootstrap {
  constructor(
    @Inject(BullWorkerRunner) private readonly runner: BullWorkerRunner,
    @Inject(ScanService) private readonly scans: ScanService,
    @Inject(EventProcessor) private readonly events: EventProcessor,
    @Inject(RefetchService) private readonly refetch: RefetchService,
    @Inject(FindingsEngine) private readonly engine: FindingsEngine,
    @Inject(Relay) private readonly relay: Relay,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(GraphSyncService) private readonly graph: GraphSyncService,
    @Inject(DeadLetters) private readonly deadLetters: DeadLetters,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    this.register();
    this.relay.start();
    await this.scans.ensureSchedule(this.config.tenantId);
  }

  register(): void {
    this.runner.register(
      QUEUE_NAMES.events,
      (job) => this.events.handle(job as ReceivedJob<EventJob>),
      { concurrency: 10 },
    );

    this.runner.register(
      QUEUE_NAMES.scanControl,
      (job) => this.scans.handleStart(job as ReceivedJob<ScanStartJob>),
      { concurrency: 1 },
    );

    // Every simulator call is one job on this queue, so this limiter is the
    // one place the upstream rate limit is enforced, across all workers.
    this.runner.register(
      QUEUE_NAMES.inventoryApi,
      (job) => {
        switch (job.name) {
          case 'list-page':
            return this.scans.handlePage(job as ReceivedJob<ListPageJob>);
          case 'fetch-resource':
            return this.refetch.handle(job as ReceivedJob<FetchResourceJob>);
          default:
            throw new Error(`no handler for job "${job.name}" on ${QUEUE_NAMES.inventoryApi}`);
        }
      },
      {
        concurrency: 4,
        limiter: { max: this.config.inventory.ratePerSecond, durationMs: 1000 },
      },
    );

    // Different checks run in parallel. Two runs of the same check never do:
    // the job id allows one job per tenant and check, and the engine's lock
    // is the guarantee behind it.
    this.runner.register(
      QUEUE_NAMES.evaluate,
      (job) => this.engine.handle(job as ReceivedJob<EvaluateJob>),
      { concurrency: 5 },
    );

    // One at a time. The service's lock is what keeps two workers apart.
    this.runner.register(
      QUEUE_NAMES.graphSync,
      (job) => this.graph.handle(job as ReceivedJob<GraphSyncJob>),
      { concurrency: 1 },
    );

    // Jobs that failed on their last try, from every process: store and log them.
    this.runner.register(
      QUEUE_NAMES.deadLetter,
      (job) => this.deadLetters.handle(job as ReceivedJob<DeadLetterJob>),
      { concurrency: 2 },
    );
  }
}
