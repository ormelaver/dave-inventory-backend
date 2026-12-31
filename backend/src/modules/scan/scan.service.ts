import { Inject, Injectable } from '@nestjs/common';
import { APP_CONFIG } from '../../config/config.module.ts';
import type { AppConfig } from '../../config/config.ts';
import { DATABASE, type Database } from '../../platform/db/database.ts';
import { LogEvent } from '../../platform/logging/log-events.ts';
import { type AppLogger, LOGGER } from '../../platform/logging/logger.ts';
import { METRICS, type Metrics } from '../../platform/metrics/metrics.ts';
import {
  JOB_QUEUE,
  type JobQueue,
  RateLimitedError,
  type ReceivedJob,
  jobId,
} from '../../platform/queue/job-queue.ts';
import { type ListPageJob, QUEUE_NAMES, type ScanStartJob } from '../../platform/queue/queues.ts';
import { INVENTORY_CLIENT, type InventoryClient } from '../inventory-client/inventory-client.ts';
import { type Applied, InventoryWriter, snapshotChange } from '../inventory/inventory.writer.ts';
import { GLOBAL, type Slice, allSlices } from '../resource-types/index.ts';
import {
  type SliceRow,
  createScan,
  endSlice,
  findRunningScan,
  findScan,
  findSlice,
  finishScan,
  isFinal,
  lastSuccessBySlice,
  listSlices,
  lockScan,
  lockSlice,
  lockStuckScan,
  recordCoverage,
  recordPage,
  recordRetry,
  shareScan,
} from './scan.repository.ts';

/** Scan pages yield to refetches, which have no priority and so run first. */
const PAGE_PRIORITY = 10;

/**
 * Runs scans. A scan is a row in `scans`, one row per
 * slice in `scan_slices`, and one `list-page` job per page. Each job makes
 * one API call and saves one page, so slices progress in parallel, a failed
 * page retries alone, and the shared rate limit counts every call.
 */
@Injectable()
export class ScanService {
  constructor(
    @Inject(DATABASE) private readonly database: Database,
    @Inject(JOB_QUEUE) private readonly queue: JobQueue,
    @Inject(INVENTORY_CLIENT) private readonly client: InventoryClient,
    @Inject(InventoryWriter) private readonly writer: InventoryWriter,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(LOGGER) private readonly logger: AppLogger,
    @Inject(METRICS) private readonly metrics: Metrics,
  ) {}

  /**
   * Registers the repeating `scan.start` for the tenant. Every worker calls
   * this at start-up. BullMQ runs a new schedule's first job at once, which
   * is the account's first scan, and the rest every interval; registering it again with the same interval changes
   * nothing (`queue.test.ts` pins both). Registering it with a different
   * interval starts a scan at once and counts from then.
   */
  async ensureSchedule(tenantId: string): Promise<void> {
    await this.queue.upsertSchedule(
      QUEUE_NAMES.scanControl,
      jobId('rescan', tenantId),
      this.config.scan.rescanIntervalSeconds * 1000,
      'scan.start',
      { tenantId, trigger: 'schedule' },
    );
  }

  /** Handler of `scan.start`. */
  async handleStart(job: ReceivedJob<ScanStartJob>): Promise<void> {
    await this.start(job.data.tenantId, job.data.trigger);
  }

  /**
   * Starts a scan and queues the first page of every slice. Returns the scan
   * id, or null when a scan is already running for the tenant.
   */
  async start(tenantId: string, trigger: ScanStartJob['trigger']): Promise<string | null> {
    await this.abandonIfStuck(tenantId);
    const slices = allSlices(this.config.inventory.regions);
    const scan = await this.database.transaction((tx) => createScan(tx, tenantId, trigger, slices));
    if (!scan) {
      this.metrics.scanSkipped();
      this.logger.info(
        { event: LogEvent.ScanSkipped, tenantId, trigger, reason: 'a scan is already running' },
        'scan not started: one is already running',
      );
      await this.requeueUnstartedSlices(tenantId);
      return null;
    }
    this.logger.info(
      { event: LogEvent.ScanStarted, tenantId, scanId: scan.id, trigger, slices: slices.length },
      'scan started',
    );
    for (const slice of slices) {
      await this.queuePage({ tenantId, scanId: scan.id, ...slice, cursor: null, page: 1 });
    }
    return scan.id;
  }

  /**
   * Gives up on a scan that has been running for longer than
   * `SCAN_TIMEOUT_SECONDS`, so that the next one can start. This is the net
   * under everything that can leave a scan unfinished: a worker killed
   * twice on the same page, Postgres down at the wrong moment, a lost job.
   *
   * An abandoned scan deletes nothing: it did not finish reading, so what it
   * did not list proves nothing. What its pages stored stays stored. Its
   * remaining page jobs find it no longer running: one that has not called
   * the simulator yet does not call, and one whose call comes back late
   * writes nothing.
   *
   * The timeout counts from the scan's start, so it must be longer than the
   * longest healthy scan. The check runs when the next scan is asked
   * for, so a stuck scan is given up at the first schedule tick after the
   * timeout.
   */
  private async abandonIfStuck(tenantId: string): Promise<void> {
    const { timeoutSeconds, deleteMode } = this.config.scan;
    const abandoned = await this.database.transaction(async (tx) => {
      const scan = await lockStuckScan(tx, tenantId, timeoutSeconds);
      if (!scan) return null;
      const slices = await listSlices(tx, tenantId, scan.id);
      const unfinished = slices.filter((slice) => !isFinal(slice.status));
      // Every slice ended and only the last step was lost: that scan read
      // all it could, so finish it properly instead of throwing it away.
      if (unfinished.length === 0) return { finishInstead: scan.id, scanId: null };
      await finishScan(tx, tenantId, scan.id, {
        status: 'abandoned',
        ...tally(slices),
        deletions: 0,
        deleteMode,
        deletionsNote: `nothing was deleted: the scan was abandoned with ${unfinished.length} slice(s) unfinished`,
      });
      // The pages it did save changed the model, so the checks must run.
      await this.writer.requestAllChecks(tx, tenantId, scan.id);
      return {
        scanId: scan.id,
        startedAt: scan.startedAt,
        unfinished: unfinished.map((slice) => ({
          type: slice.type,
          region: slice.region,
          status: slice.status,
          pages: slice.pages,
          error: slice.error,
        })),
      };
    });
    if (!abandoned) return;
    if (abandoned.scanId === null) {
      await this.finishIfDone(tenantId, abandoned.finishInstead);
      return;
    }
    this.metrics.scanEnded('abandoned');
    this.logger.error(
      {
        event: LogEvent.ScanAbandoned,
        tenantId,
        scanId: abandoned.scanId,
        timeoutSeconds,
        runningForMs: Date.now() - abandoned.startedAt.getTime(),
        unfinished: abandoned.unfinished,
      },
      `scan abandoned: still running after ${timeoutSeconds} s; nothing is deleted from it`,
    );
  }

  /**
   * Queues the first page again for every slice of the running scan that has
   * not started. The scan row is committed before its page jobs are queued,
   * so a crash or a Redis failure in between leaves slices with no job; the
   * retry of `scan.start`, or the next scheduled one, lands here and repairs
   * that. For a slice whose job still exists, the job id makes this a no-op.
   */
  private async requeueUnstartedSlices(tenantId: string): Promise<void> {
    const running = await findRunningScan(this.database.db, tenantId);
    if (!running) return;
    const slices = await listSlices(this.database.db, tenantId, running.id);
    for (const slice of slices.filter((row) => row.status === 'pending')) {
      await this.queuePage({
        tenantId,
        scanId: running.id,
        type: slice.type,
        region: slice.region,
        cursor: null,
        page: 1,
      });
    }
  }

  /**
   * Handler of `list-page`: one API call, one page saved. A failure on the
   * last attempt ends the slice as `failed` here, inside the handler, so the
   * scan can finish without it.
   *
   * Two cases still leave a slice without a final status: Postgres being
   * down when the slice should be marked, and a worker dying twice on the
   * same job (BullMQ then fails the job without calling the handler). The
   * scan stays `running` until the scan timeout abandons it.
   */
  async handlePage(job: ReceivedJob<ListPageJob>): Promise<void> {
    const { tenantId, scanId, type, region } = job.data;
    const slice: Slice = { type, region };
    try {
      await this.processPage(job.data);
    } catch (error) {
      if (error instanceof RateLimitedError) throw error;
      const message = error instanceof Error ? error.message : String(error);
      const noRetryHelps = error instanceof PageFailedError && !error.retryable;
      if (noRetryHelps || job.attempt >= job.maxAttempts) {
        await this.endSlice(tenantId, scanId, slice, 'failed', message);
        return;
      }
      const recorded = await this.database.transaction(async (tx) => {
        const running = await shareScan(tx, tenantId, scanId);
        if (running?.status !== 'running') return false;
        await recordRetry(tx, tenantId, scanId, slice, message);
        return true;
      });
      // The scan was given up while this call was out: nothing to retry.
      if (!recorded) return;
      // The queue runner logs the failure as `job.retrying`, with the slice.
      throw error;
    }
  }

  private async processPage(data: ListPageJob): Promise<void> {
    const { tenantId, scanId, type, region, page } = data;
    const slice: Slice = { type, region };

    const [scan, stored] = await Promise.all([
      findScan(this.database.db, tenantId, scanId),
      findSlice(this.database.db, tenantId, scanId, slice),
    ]);
    // An abandoned scan's remaining jobs do nothing.
    if (!scan || !stored || scan.status !== 'running') return;
    if (isFinal(stored.status)) {
      // This job ran before and stopped between saving and finishing.
      await this.finishIfDone(tenantId, scanId);
      return;
    }
    if (stored.pages >= page) {
      // This page was saved by an earlier run of the job. Carry on from it.
      await this.queuePage({ ...data, cursor: stored.nextCursor, page: stored.pages + 1 });
      return;
    }

    // Kept with each resource of the page, so that a page read before a
    // resource was seen missing cannot bring it back when applied late.
    const sentAt = await this.database.now();
    const result = await this.client.listPage({
      type,
      region: region === GLOBAL ? null : region,
      cursor: data.cursor,
      limit: this.config.inventory.pageLimit,
    });

    switch (result.kind) {
      case 'ok': {
        const { resources, nextCursor } = result.value;
        const applied = await this.database.transaction(async (tx) => {
          // A page of a scan that is no longer running must not be saved: it
          // would stamp resources as seen by a scan that has been given up.
          const running = await shareScan(tx, tenantId, scanId);
          if (running?.status !== 'running') return 'scan-stopped' as const;
          // The lock and the page check make a second run of this job a no-op.
          const current = await lockSlice(tx, tenantId, scanId, slice);
          if (!current || isFinal(current.status) || current.pages >= page) return null;
          const changes = resources.map((resource) => snapshotChange(resource, 'scan', sentAt));
          const results: Applied[] = await this.writer.apply(tx, tenantId, changes, { scanId });
          await recordPage(tx, tenantId, scanId, slice, {
            number: page,
            resources: resources.length,
            nextCursor,
          });
          if (nextCursor === null) {
            await recordCoverage(tx, tenantId, scanId, slice, 'succeeded', null);
          }
          return results;
        });
        if (applied === 'scan-stopped') return;
        if (applied) this.writer.logOutcomes(tenantId, applied, { scanId });

        if (nextCursor !== null) {
          await this.queuePage({ ...data, cursor: nextCursor, page: page + 1 });
          return;
        }
        if (applied) {
          this.metrics.sliceEnded('succeeded');
          // Debug: `scan.finished` has the totals, and 34 lines for each
          // scan would bury the lines about what changed.
          this.logger.debug(
            {
              event: LogEvent.ScanSliceSucceeded,
              tenantId,
              scanId,
              type,
              region,
              pages: page,
              resources: stored.resources + resources.length,
            },
            'slice read in full',
          );
        }
        await this.finishIfDone(tenantId, scanId);
        return;
      }

      case 'rate-limited':
        this.metrics.rateLimitWait(result.retryAfterMs);
        this.logger.info(
          {
            event: LogEvent.RateLimitWait,
            tenantId,
            scanId,
            type,
            region,
            retryAfterMs: result.retryAfterMs,
          },
          'simulator answered 429; waiting',
        );
        throw new RateLimitedError(result.retryAfterMs);

      case 'denied':
        // Expected: part of the account cannot be read. The job is done.
        await this.endSlice(tenantId, scanId, slice, 'denied', result.message);
        return;

      case 'not-found':
        throw new PageFailedError('the list call answered 404', false);

      case 'failed':
        throw new PageFailedError(
          `${result.status ?? 'no response'}: ${result.message}`,
          result.retryable,
        );
    }
  }

  private async queuePage(data: ListPageJob): Promise<void> {
    await this.queue.add(QUEUE_NAMES.inventoryApi, 'list-page', data, {
      jobId: jobId('page', data.scanId, data.type, data.region, data.page),
      priority: PAGE_PRIORITY,
    });
  }

  private async endSlice(
    tenantId: string,
    scanId: string,
    slice: Slice,
    status: 'denied' | 'failed',
    error: string,
  ): Promise<void> {
    const ended = await this.database.transaction(async (tx) => {
      // As for a page: a scan that is no longer running records nothing more.
      const running = await shareScan(tx, tenantId, scanId);
      if (running?.status !== 'running') return false;
      const changed = await endSlice(tx, tenantId, scanId, slice, status, error);
      if (changed) await recordCoverage(tx, tenantId, scanId, slice, status, error);
      return changed;
    });
    if (ended) {
      this.metrics.sliceEnded(status);
      const fields = { tenantId, scanId, type: slice.type, region: slice.region, error };
      if (status === 'denied') {
        this.logger.warn(
          { event: LogEvent.ScanSliceDenied, ...fields },
          'slice cannot be read: access denied',
        );
      } else {
        this.logger.error(
          { event: LogEvent.ScanSliceFailed, ...fields },
          'slice failed after all retries',
        );
      }
    }
    await this.finishIfDone(tenantId, scanId);
  }

  /**
   * Finishes the scan if every slice has a final status: sets `complete` or
   * `partial` and runs the deletion sweep, in one transaction. Holds a lock
   * on the scan row, so when the last two slices end at the same moment on
   * two workers, exactly one of them finishes the scan.
   *
   * Whether the scan may delete depends on `SCAN_DELETE_MODE`:
   *   full   only when every slice was read. This is the brief's rule.
   *   slice  in every slice that was read, even if another was not. An ARN
   *          is only ever listed by its own slice, so one slice's result
   *          says nothing wrong about another's resources.
   */
  private async finishIfDone(tenantId: string, scanId: string): Promise<void> {
    const summary = await this.database.transaction(async (tx) => {
      const scan = await lockScan(tx, tenantId, scanId);
      if (!scan || scan.status !== 'running') return null;
      const slices = await listSlices(tx, tenantId, scanId);
      if (slices.some((slice) => !isFinal(slice.status))) return null;

      const unreadable = slices.filter((slice) => slice.status !== 'succeeded');
      const { deleteMode } = this.config.scan;
      const names = unreadable.map((slice) => `${slice.type} in ${slice.region} (${slice.status})`);

      // The sweep itself only touches slices this scan read in full. The
      // mode decides whether it runs at all.
      const maySweep = deleteMode === 'slice' || unreadable.length === 0;
      const swept = maySweep ? await this.writer.sweep(tx, tenantId, scanId) : [];
      let deletionsNote: string | null = null;
      if (!maySweep) {
        deletionsNote =
          `nothing was deleted: SCAN_DELETE_MODE=full deletes only after a scan that read ` +
          `every slice, and ${unreadable.length} could not be read: ${names.join(', ')}`;
      } else if (unreadable.length > 0) {
        deletionsNote =
          `resources of ${unreadable.length} slice(s) that could not be read were left ` +
          `as they are: ${names.join(', ')}`;
      }

      const result = {
        status: unreadable.length === 0 ? ('complete' as const) : ('partial' as const),
        ...tally(slices),
        deletions: swept.length,
        deleteMode,
        deletionsNote,
      };
      await finishScan(tx, tenantId, scanId, result);
      // One request per check for the whole scan, however many pages it had.
      await this.writer.requestAllChecks(tx, tenantId, scanId);

      const lastSuccess = await lastSuccessBySlice(tx, tenantId);
      return {
        ...result,
        swept,
        startedAt: scan.startedAt,
        unreadable: unreadable.map((slice) => ({
          type: slice.type,
          region: slice.region,
          status: slice.status,
          error: slice.error,
          // How old the data we still hold for this slice is.
          lastReadAt: lastSuccess.get(`${slice.type}|${slice.region}`)?.toISOString() ?? null,
        })),
      };
    });
    if (!summary) return;

    const { startedAt, swept, ...fields } = summary;
    this.writer.logSwept(tenantId, scanId, swept);
    const durationMs = Date.now() - startedAt.getTime();
    this.metrics.scanEnded(summary.status, durationMs);
    this.logger.info(
      {
        event: LogEvent.ScanFinished,
        tenantId,
        scanId,
        ...fields,
        durationMs,
      },
      summary.status === 'complete'
        ? 'scan finished: every slice was read'
        : `scan finished: ${summary.unreadable.length} slice(s) could not be read`,
    );
  }
}

/** The counts a finished or abandoned scan records about its slices. */
function tally(slices: SliceRow[]) {
  const count = (status: string) => slices.filter((slice) => slice.status === status).length;
  return {
    slicesSucceeded: count('succeeded'),
    slicesDenied: count('denied'),
    slicesFailed: count('failed'),
    resourcesSeen: slices.reduce((sum, slice) => sum + slice.resources, 0),
  };
}

/** A list call that did not return a page. */
class PageFailedError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
  ) {
    super(message);
    this.name = 'PageFailedError';
  }
}
