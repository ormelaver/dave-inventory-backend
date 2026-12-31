import { eq, sql } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { eventSchema, toChange } from '../../src/modules/events/event-types.ts';
import {
  findForUpdate,
  lockArns,
  stampHeard,
} from '../../src/modules/inventory/inventory.repository.ts';
import { allSlices } from '../../src/modules/resource-types/index.ts';
import { scans } from '../../src/platform/db/schema.ts';
import { LogEvent } from '../../src/platform/logging/log-events.ts';
import { QUEUE_NAMES } from '../../src/platform/queue/queues.ts';
import {
  allScans,
  coverageRow,
  edgesFrom,
  liveArns,
  resourceRow,
  runScan,
  scanRow,
  sliceRow,
  sliceStatuses,
  waitForScan,
} from './support/db.ts';
import { serverError } from '../support/fake-inventory.client.ts';
import { deleted, deliverInOrder, policyAttached, updated } from './support/events.ts';
import { ACCOUNT, bucket, bump, instance, role, subnet, volume, vpc } from './support/fixtures.ts';
import { type TestSystem, createSystem, queueIdle } from './support/harness.ts';
import { until } from './support/until.ts';

/**
 * Scans against the fake simulator, with real Postgres, Redis and BullMQ
 * workers.
 */

describe('scan', () => {
  let system: TestSystem;

  beforeEach(async () => {
    system = await createSystem();
    system.inventory.put(
      vpc('vpc-1'),
      subnet('subnet-1', 'vpc-1'),
      instance('i-1', 'subnet-1'),
      volume('vol-1'),
      volume('vol-2', { region: 'eu-west-1' }),
      bucket('logs'),
      role('deploy'),
    );
    system.startWorkers();
  });

  afterEach(() => system.close());

  it('reads every slice and stores resources, relationships and the scan record', async () => {
    const scan = await runScan(system);

    expect(scan).toMatchObject({
      status: 'complete',
      trigger: 'manual',
      slicesTotal: 34,
      slicesSucceeded: 34,
      slicesDenied: 0,
      slicesFailed: 0,
      resourcesSeen: 7,
    });
    expect(scan.finishedAt).not.toBeNull();
    expect(await sliceStatuses(system, scan.id)).toEqual({ succeeded: 34 });
    expect(await liveArns(system)).toHaveLength(7);

    const stored = await resourceRow(system, instance('i-1', 'subnet-1').arn);
    expect(stored).toMatchObject({
      type: 'ec2:instance',
      region: 'us-east-1',
      sliceRegion: 'us-east-1',
      awsAccountId: ACCOUNT,
      resourceId: 'i-1',
      version: 1,
      source: 'scan',
      lastSeenScanId: scan.id,
      deletedAt: null,
    });
    expect(stored?.attributes).toMatchObject({ SubnetId: 'subnet-1' });
    expect(await edgesFrom(system, stored!.arn)).toEqual([
      `in-subnet ${subnet('subnet-1', 'vpc-1').arn}`,
    ]);

    // A bucket keeps its own region but belongs to the global slice.
    expect(await resourceRow(system, bucket('logs').arn)).toMatchObject({
      region: 'eu-west-1',
      sliceRegion: 'global',
    });
    expect(await coverageRow(system, 's3:bucket', 'global')).toMatchObject({
      lastSuccessScanId: scan.id,
      lastAttemptStatus: 'succeeded',
    });

    expect(system.logger.of(LogEvent.ScanStarted)).toHaveLength(1);
    expect(system.logger.of(LogEvent.ScanSliceSucceeded)).toHaveLength(34);
    expect(await system.counted('dave_scan_slices_total', { status: 'succeeded' })).toBe(34);
    expect(await system.counted('dave_scans_total', { status: 'complete' })).toBe(1);
    expect(await system.counted('dave_scan_duration_seconds_count', { status: 'complete' })).toBe(
      1,
    );
    expect(system.logger.of(LogEvent.ScanFinished)[0]).toMatchObject({
      scanId: scan.id,
      status: 'complete',
      unreadable: [],
    });
  });

  it('follows the cursor to the last page', async () => {
    await system.close();
    system = await createSystem({ SCAN_PAGE_LIMIT: '2' });
    for (let i = 0; i < 5; i++) system.inventory.put(volume(`vol-${i}`));
    system.startWorkers();

    const scan = await runScan(system);

    expect(await sliceRow(system, scan.id, 'ec2:volume', 'us-east-1')).toMatchObject({
      status: 'succeeded',
      pages: 3,
      resources: 5,
      nextCursor: null,
    });
    expect(await liveArns(system)).toHaveLength(5);
    expect(
      system.inventory.calls.filter((call) => call.startsWith('list ec2:volume us-east-1')),
    ).toEqual([
      'list ec2:volume us-east-1 -',
      'list ec2:volume us-east-1 2',
      'list ec2:volume us-east-1 4',
    ]);
  });

  it('waits out a 429 without using an attempt, and the slice succeeds', async () => {
    const limited = { kind: 'rate-limited', retryAfterMs: 150 } as const;
    // More 429s than the job has attempts (3): only possible if none is used.
    system.inventory.script('ec2:volume|us-east-1', limited, limited, limited, limited);
    const startedAt = Date.now();

    const scan = await runScan(system);

    expect(scan.status).toBe('complete');
    expect(await sliceRow(system, scan.id, 'ec2:volume', 'us-east-1')).toMatchObject({
      status: 'succeeded',
      attempts: 0,
      resources: 1,
    });
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(600);
    expect(system.logger.of(LogEvent.RateLimitWait)).toHaveLength(4);
    expect(await system.counted('dave_inventory_rate_limit_wait_seconds_total')).toBeGreaterThan(0);
  });

  it('retries a 500 and the slice succeeds', async () => {
    system.inventory.script('ec2:volume|us-east-1', serverError, serverError);

    const scan = await runScan(system);

    expect(scan.status).toBe('complete');
    expect(await sliceRow(system, scan.id, 'ec2:volume', 'us-east-1')).toMatchObject({
      status: 'succeeded',
      attempts: 2,
      error: null,
    });
  });

  it('a slice that keeps failing ends as failed and the rest finish', async () => {
    system.inventory.script('ec2:volume|us-east-1', serverError, serverError, serverError);

    const scan = await runScan(system);

    expect(scan).toMatchObject({ status: 'partial', slicesSucceeded: 33, slicesFailed: 1 });
    expect(await sliceRow(system, scan.id, 'ec2:volume', 'us-east-1')).toMatchObject({
      status: 'failed',
      attempts: 3,
      error: '500: InternalError',
    });
    // The other region's volumes were still read.
    expect(await resourceRow(system, volume('vol-2', { region: 'eu-west-1' }).arn)).toBeDefined();
    expect(await resourceRow(system, volume('vol-1').arn)).toBeUndefined();
    expect(system.logger.of(LogEvent.ScanSliceFailed)).toHaveLength(1);
    expect(await system.counted('dave_scan_slices_total', { status: 'failed' })).toBe(1);
    expect(await system.counted('dave_scans_total', { status: 'partial' })).toBe(1);
    expect(system.logger.of(LogEvent.ScanFinished)[0]).toMatchObject({
      status: 'partial',
      unreadable: [{ type: 'ec2:volume', region: 'us-east-1', status: 'failed', lastReadAt: null }],
    });
  });

  it('a request the simulator rejects as invalid fails the slice without retrying', async () => {
    system.inventory.script('ec2:vpc|us-east-1', {
      kind: 'failed',
      retryable: false,
      status: 400,
      message: 'unknown type',
    });

    const scan = await runScan(system);

    expect(await sliceRow(system, scan.id, 'ec2:vpc', 'us-east-1')).toMatchObject({
      status: 'failed',
      attempts: 1,
    });
    expect(
      system.inventory.calls.filter((call) => call.startsWith('list ec2:vpc us-east-1')),
    ).toHaveLength(1);
  });

  it('a denied slice is recorded, the scan is partial, the rest is read', async () => {
    await runScan(system); // a first scan reads everything
    system.inventory.deny('ec2:volume', 'us-east-1');

    const scan = await runScan(system);

    expect(scan).toMatchObject({ status: 'partial', slicesSucceeded: 33, slicesDenied: 1 });
    expect(await sliceRow(system, scan.id, 'ec2:volume', 'us-east-1')).toMatchObject({
      status: 'denied',
      error: 'not authorized to read ec2:volume in us-east-1',
    });
    // What we held for the denied slice is untouched.
    expect(await resourceRow(system, volume('vol-1').arn)).toMatchObject({
      deletedAt: null,
      version: 1,
    });
    // Coverage remembers the earlier successful read next to the failed try.
    const coverage = await coverageRow(system, 'ec2:volume', 'us-east-1');
    expect(coverage).toMatchObject({ lastAttemptStatus: 'denied', lastAttemptScanId: scan.id });
    expect(coverage?.lastSuccessScanId).not.toBe(scan.id);
    expect(coverage?.lastSuccessAt).not.toBeNull();

    expect(system.logger.of(LogEvent.ScanSliceDenied)).toHaveLength(1);
    expect(await system.counted('dave_scan_slices_total', { status: 'denied' })).toBe(1);
    const finished = system.logger.of(LogEvent.ScanFinished)[1];
    expect(finished).toMatchObject({
      status: 'partial',
      unreadable: [{ type: 'ec2:volume', region: 'us-east-1', status: 'denied' }],
    });
    expect((finished?.unreadable as { lastReadAt: string }[])[0]?.lastReadAt).not.toBeNull();
  });

  it('a rescan takes newer versions and leaves unchanged rows alone', async () => {
    const first = await runScan(system);
    const before = await resourceRow(system, vpc('vpc-1').arn);
    system.inventory.put(bump(volume('vol-1'), { State: 'in-use' }));

    const second = await runScan(system);

    expect(await resourceRow(system, volume('vol-1').arn)).toMatchObject({
      version: 2,
      lastSeenScanId: second.id,
    });
    // Unchanged: same content and update time, but stamped as seen by the new scan.
    const after = await resourceRow(system, vpc('vpc-1').arn);
    expect(after?.updatedAt).toEqual(before?.updatedAt);
    expect(before?.lastSeenScanId).toBe(first.id);
    expect(after?.lastSeenScanId).toBe(second.id);
  });

  it('replaces relationships when a resource changes', async () => {
    await runScan(system);
    const moved = bump(instance('i-1', 'subnet-1'), { SubnetId: 'subnet-9' });
    system.inventory.put(moved);

    await runScan(system);

    expect(await edgesFrom(system, moved.arn)).toEqual([
      `in-subnet ${subnet('subnet-9', 'vpc-1').arn}`,
    ]);
  });

  describe('page jobs run by hand, one step at a time', () => {
    // No workers here: the test plays the worker, so it can run a job twice,
    // or two at once, at exactly the point it wants.
    let scanId: string;
    const page = (type: string, region: string, number: number, cursor: string | null) => ({
      id: `${type}-${region}-${number}`,
      name: 'list-page',
      data: { tenantId: system.tenantId, scanId, type, region, cursor, page: number },
      attempt: 1,
      maxAttempts: 3,
    });
    const volumes = () => sliceRow(system, scanId, 'ec2:volume', 'us-east-1');
    const volumeCalls = () =>
      system.inventory.calls.filter((call) => call.startsWith('list ec2:volume us-east-1'));

    beforeEach(async () => {
      await system.close();
      system = await createSystem({ SCAN_PAGE_LIMIT: '2', REGIONS: 'us-east-1' });
      for (let i = 1; i <= 5; i++) system.inventory.put(volume(`vol-${i}`));
      scanId = (await system.scans.start(system.tenantId, 'manual'))!;
    });

    it('a saved page that runs again is not saved or fetched again', async () => {
      await system.scans.handlePage(page('ec2:volume', 'us-east-1', 1, null));
      const saved = await volumes();
      expect(saved).toMatchObject({ status: 'running', pages: 1, resources: 2, nextCursor: '2' });

      // The same job again, as after a crash between saving and acknowledging.
      await system.scans.handlePage(page('ec2:volume', 'us-east-1', 1, null));

      expect(await volumes()).toEqual(saved);
      expect(volumeCalls()).toHaveLength(1);
    });

    it('the same page on two workers at once is saved once', async () => {
      await system.scans.handlePage(page('ec2:volume', 'us-east-1', 1, null));
      const second = system.build();

      // Hold both calls until both have been made. Otherwise one worker can
      // save the page before the other has even looked, and the second then
      // skips it at the first check instead of inside the transaction.
      const release = system.inventory.hold('ec2:volume|us-east-1');
      const both = Promise.all([
        system.scans.handlePage(page('ec2:volume', 'us-east-1', 2, '2')),
        second.scans.handlePage(page('ec2:volume', 'us-east-1', 2, '2')),
      ]);
      await until(() => volumeCalls().length === 3);
      release();
      await both;

      // Both made the call; one saved. Counted twice this would be 6.
      expect(volumeCalls()).toHaveLength(3);
      expect(await volumes()).toMatchObject({ pages: 2, resources: 4, nextCursor: '4' });
    });

    it('the last page running again does not finish the scan twice', async () => {
      // Every other slice of the scan: one page each.
      for (const slice of allSlices(['us-east-1'])) {
        if (slice.type !== 'ec2:volume') {
          await system.scans.handlePage(page(slice.type, slice.region, 1, null));
        }
      }
      await system.scans.handlePage(page('ec2:volume', 'us-east-1', 1, null));
      await system.scans.handlePage(page('ec2:volume', 'us-east-1', 2, '2'));
      expect((await scanRow(system, scanId))?.status).toBe('running');

      await system.scans.handlePage(page('ec2:volume', 'us-east-1', 3, '4'));
      const finished = await scanRow(system, scanId);
      expect(finished).toMatchObject({ status: 'complete', slicesSucceeded: 14, resourcesSeen: 5 });

      await system.scans.handlePage(page('ec2:volume', 'us-east-1', 3, '4'));

      expect(await scanRow(system, scanId)).toEqual(finished);
      expect(await volumes()).toMatchObject({ status: 'succeeded', pages: 3, resources: 5 });
      expect(system.logger.of(LogEvent.ScanFinished)).toHaveLength(1);
      expect(system.logger.of(LogEvent.ScanSliceSucceeded)).toHaveLength(14);
    });

    it('a page that arrives after its scan stopped running is not saved', async () => {
      const release = system.inventory.hold('ec2:volume|us-east-1');
      const inFlight = system.scans.handlePage(page('ec2:volume', 'us-east-1', 1, null));
      await until(() => volumeCalls().length === 1);

      // The scan is given up while the response is on its way.
      await system.database.db
        .update(scans)
        .set({ status: 'abandoned' })
        .where(eq(scans.id, scanId));
      release();
      await inFlight;

      expect(await liveArns(system)).toEqual([]);
      expect(await volumes()).toMatchObject({ status: 'pending', pages: 0 });
    });

    it('a start that finds a scan running queues the pages that were never queued', async () => {
      const queue = system.queues.queue(QUEUE_NAMES.inventoryApi);
      const waiting = () => queue.getJobCountByTypes('waiting', 'prioritized');
      expect(await waiting()).toBe(14);
      // The jobs are lost, as when Redis fails right after the scan row is saved.
      await queue.obliterate({ force: true });
      expect(await waiting()).toBe(0);

      expect(await system.scans.start(system.tenantId, 'schedule')).toBeNull();
      expect(await waiting()).toBe(14);
      // Asking again adds nothing: the job ids are already there.
      expect(await system.scans.start(system.tenantId, 'schedule')).toBeNull();
      expect(await waiting()).toBe(14);

      system.startWorkers();
      expect((await waitForScan(system, scanId)).status).toBe('complete');
    });
  });

  it('a second scan.start while one runs is skipped', async () => {
    const release = system.inventory.hold('s3:bucket|global');
    const scanId = await system.scans.start(system.tenantId, 'manual');

    expect(await system.scans.start(system.tenantId, 'schedule')).toBeNull();
    // Also through the queue, as the schedule does it.
    await system.queues.add(QUEUE_NAMES.scanControl, 'scan.start', {
      tenantId: system.tenantId,
      trigger: 'schedule',
    });
    await until(() => system.logger.of(LogEvent.ScanSkipped).length === 2);
    expect(await system.counted('dave_scans_skipped_total')).toBe(2);
    expect(await allScans(system)).toHaveLength(1);

    release();
    expect((await waitForScan(system, scanId!)).status).toBe('complete');
    // Once it has finished, the next one starts normally.
    expect(await system.scans.start(system.tenantId, 'schedule')).not.toBeNull();
  });

  it('two workers share one scan and finish it once', async () => {
    for (let i = 0; i < 40; i++) system.inventory.put(volume(`vol-many-${i}`));
    system.addWorker();

    const scan = await runScan(system);

    expect(scan).toMatchObject({ status: 'complete', slicesSucceeded: 34, resourcesSeen: 47 });
    expect(system.logger.of(LogEvent.ScanFinished)).toHaveLength(1);
    expect(system.logger.of(LogEvent.ScanSliceSucceeded)).toHaveLength(34);
    expect(system.inventory.calls).toHaveLength(34);
  });

  it('the first scan starts by itself when a worker boots and none has run', async () => {
    await system.processors.onApplicationBootstrap();
    await until(async () => (await allScans(system)).length === 1);
    const [scan] = await allScans(system);
    expect((await waitForScan(system, scan!.id)).trigger).toBe('schedule');
    // One request, so a fresh start logs no skipped scan.
    expect(system.logger.of(LogEvent.ScanSkipped)).toEqual([]);
    // The boot registered the schedule.
    const schedules = await system.queues.queue(QUEUE_NAMES.scanControl).getJobSchedulers();
    expect(schedules).toHaveLength(1);
    expect(schedules[0]).toMatchObject({ name: 'scan.start', every: 120_000 });

    // A later boot finds the schedule and a scan, and does not start another.
    await system.processors.onApplicationBootstrap();
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(await allScans(system)).toHaveLength(1);
    expect(await scanRow(system, scan!.id)).toMatchObject({ status: 'complete' });
  });

  describe('rescans and deletions', () => {
    const useSystem = async (env: Record<string, string>) => {
      await system.close();
      system = await createSystem(env);
      system.inventory.put(
        vpc('vpc-1'),
        subnet('subnet-1', 'vpc-1'),
        instance('i-1', 'subnet-1'),
        volume('vol-1'),
        volume('vol-2', { region: 'eu-west-1' }),
        bucket('logs'),
        role('deploy'),
      );
      system.startWorkers();
    };
    /** Waits until no page job is waiting or running, so late jobs of an old scan have ended. */
    const inventoryQueueIdle = () =>
      until(() => queueIdle(system, QUEUE_NAMES.inventoryApi), 10_000, 'the page jobs to end');
    const deletedLines = () =>
      system.logger.of(LogEvent.ResourceDeleted).filter((line) => line.reason === 'scan');

    it('a complete scan deletes what is missing and silent, and keeps what was heard from', async () => {
      const i1 = instance('i-1', 'subnet-1');
      const first = await runScan(system);
      expect(first).toMatchObject({ deletions: 0, deletionsNote: null, deleteMode: 'full' });
      // The bucket is deleted by an event; the sweep must leave that tombstone alone.
      await deliverInOrder(system, deleted(bucket('logs'), 2, { eventId: 'del' }));
      // Both of these are gone from the simulator, with no event.
      system.inventory.remove(i1.arn);
      system.inventory.remove(volume('vol-1').arn);
      system.inventory.remove(bucket('logs').arn);

      // While the second scan runs, an event arrives about the volume.
      const release = system.inventory.hold('iam:role|global');
      const scanId = await system.scans.start(system.tenantId, 'manual');
      await deliverInOrder(system, updated(bump(volume('vol-1')), { eventId: 'during' }));
      release();
      const second = await waitForScan(system, scanId!);

      expect(second).toMatchObject({ status: 'complete', deletions: 1, deletionsNote: null });
      const gone = await resourceRow(system, i1.arn);
      expect(gone).toMatchObject({
        deletedReason: 'scan',
        deletedBy: second.id,
        version: 1,
        absentSince: second.startedAt,
        lastSeenScanId: first.id,
      });
      expect(gone?.deletedAt).not.toBeNull();
      // The last known attributes stay on the row; its relationships go.
      expect(gone?.attributes).toMatchObject({ SubnetId: 'subnet-1' });
      expect(await edgesFrom(system, i1.arn)).toEqual([]);
      // Heard from after the scan started: kept, although the scan did not list it.
      expect(await resourceRow(system, volume('vol-1').arn)).toMatchObject({
        deletedAt: null,
        version: 2,
      });
      expect(await resourceRow(system, bucket('logs').arn)).toMatchObject({
        deletedReason: 'event',
        deletedBy: 'del',
      });
      expect(await liveArns(system)).toHaveLength(5);

      expect(deletedLines()).toHaveLength(1);
      expect(await system.counted('dave_resources_deleted_total', { reason: 'scan' })).toBe(1);
      expect(deletedLines()[0]).toMatchObject({ arn: i1.arn, scanId: second.id, version: 1 });
      expect(system.logger.of(LogEvent.ScanFinished)[1]).toMatchObject({ deletions: 1 });
    });

    it('in full mode a denied slice means nothing is deleted, and the scan says why', async () => {
      await runScan(system);
      // Missing from a slice that can be read...
      system.inventory.remove(volume('vol-2', { region: 'eu-west-1' }).arn);
      // ...while another slice cannot.
      system.inventory.deny('ec2:volume', 'us-east-1');

      const scan = await runScan(system);

      expect(scan).toMatchObject({ status: 'partial', deletions: 0, deleteMode: 'full' });
      expect(scan.deletionsNote).toContain('SCAN_DELETE_MODE=full');
      expect(scan.deletionsNote).toContain('ec2:volume in us-east-1 (denied)');
      expect(await liveArns(system)).toHaveLength(7);
      expect(deletedLines()).toHaveLength(0);
      expect(system.logger.of(LogEvent.ScanFinished)[1]).toMatchObject({
        deletions: 0,
        deletionsNote: scan.deletionsNote,
      });
    });

    it('in slice mode a read slice is swept and a denied one is left alone', async () => {
      await useSystem({ SCAN_DELETE_MODE: 'slice' });
      await runScan(system);
      const readable = volume('vol-2', { region: 'eu-west-1' });
      system.inventory.remove(readable.arn);
      system.inventory.remove(volume('vol-1').arn);
      system.inventory.deny('ec2:volume', 'us-east-1');

      const scan = await runScan(system);

      expect(scan).toMatchObject({ status: 'partial', deletions: 1, deleteMode: 'slice' });
      expect(scan.deletionsNote).toContain('ec2:volume in us-east-1 (denied)');
      expect(await resourceRow(system, readable.arn)).toMatchObject({ deletedReason: 'scan' });
      // In the denied slice: gone from the simulator too, but we cannot know that.
      expect(await resourceRow(system, volume('vol-1').arn)).toMatchObject({ deletedAt: null });
      expect(deletedLines().map((line) => line.arn)).toEqual([readable.arn]);
    });

    it('a resource deleted by a scan and listed by the next one is live again', async () => {
      const i1 = instance('i-1', 'subnet-1');
      await runScan(system);
      system.inventory.remove(i1.arn);
      await runScan(system);
      expect((await resourceRow(system, i1.arn))?.deletedReason).toBe('scan');

      // Back, at the version we last knew.
      system.inventory.put(i1);
      const third = await runScan(system);

      expect(await resourceRow(system, i1.arn)).toMatchObject({
        version: 1,
        deletedAt: null,
        deletedReason: null,
        deletedBy: null,
        absentSince: null,
        lastSeenScanId: third.id,
      });
      expect(await edgesFrom(system, i1.arn)).toHaveLength(1);
      expect(third.deletions).toBe(0);
    });

    it('a scan does not delete what was created by an event while it ran', async () => {
      await runScan(system);
      const release = system.inventory.hold('iam:role|global');
      const scanId = await system.scans.start(system.tenantId, 'manual');
      // Created after the volume slice was read, so the scan cannot have listed it.
      await until(
        () =>
          system.inventory.calls.filter((c) => c.startsWith('list ec2:volume us-east-1')).length ===
          2,
      );
      await deliverInOrder(system, updated(volume('vol-new'), { eventId: 'new' }));
      release();

      expect(await waitForScan(system, scanId!)).toMatchObject({
        status: 'complete',
        deletions: 0,
      });
      expect(await resourceRow(system, volume('vol-new').arn)).toMatchObject({ deletedAt: null });
    });

    it('an event that commits while the sweep waits on its row keeps the resource', async () => {
      await runScan(system);
      const vol = volume('vol-1');
      system.inventory.remove(vol.arn);
      const release = system.inventory.hold('iam:role|global');
      const scanId = await system.scans.start(system.tenantId, 'manual');
      await until(async () => (await sliceStatuses(system, scanId!)).succeeded === 33);

      // An event about the volume is being applied: its transaction has
      // written the row and has not committed yet.
      let commit!: () => void;
      const written = new Promise<void>((resolve) => {
        void system.database.transaction(async (tx) => {
          const event = eventSchema.parse(updated(bump(vol), { eventId: 'racing' }));
          await system.writer.apply(tx, system.tenantId, [toChange(event)], { eventId: 'racing' });
          resolve();
          await new Promise<void>((done) => (commit = done));
        });
      });
      await written;

      // The scan's last slice ends and the sweep runs. It needs the volume's row, and waits.
      release();
      await until(async () => (await sliceStatuses(system, scanId!)).succeeded === 34);
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect((await scanRow(system, scanId!))?.status).toBe('running');

      commit();
      const scan = await waitForScan(system, scanId!);

      // The sweep looked at the row again after the event committed.
      expect(scan).toMatchObject({ status: 'complete', deletions: 0 });
      expect(await resourceRow(system, vol.arn)).toMatchObject({ deletedAt: null, version: 2 });
    });

    it('a resource known only from an event, and silent since, is swept', async () => {
      await runScan(system);
      const ghost = volume('vol-ghost');
      await deliverInOrder(system, updated(ghost, { eventId: 'ghost' }));
      expect((await resourceRow(system, ghost.arn))?.lastSeenScanId).toBeNull();
      await new Promise((resolve) => setTimeout(resolve, 50));

      const scan = await runScan(system);

      expect(scan).toMatchObject({ status: 'complete', deletions: 1 });
      expect(await resourceRow(system, ghost.arn)).toMatchObject({ deletedReason: 'scan' });
    });

    it('a bucket is swept through the global slice, whatever its own region', async () => {
      await runScan(system);
      system.inventory.remove(bucket('logs').arn);

      const scan = await runScan(system);

      expect(scan).toMatchObject({ status: 'complete', deletions: 1 });
      expect(await resourceRow(system, bucket('logs').arn)).toMatchObject({
        region: 'eu-west-1',
        deletedReason: 'scan',
      });
    });

    it("a sweep leaves another tenant's resources alone", async () => {
      await runScan(system);
      // The same volume, held for another tenant and never listed by this tenant's scans.
      await system.database.db.execute(sql`
        insert into resources (tenant_id, arn, type, region, slice_region, aws_account_id,
                               resource_id, tags, attributes, version, source, last_heard_at)
        select 'other-tenant', arn, type, region, slice_region, aws_account_id,
               resource_id, tags, attributes, version, source, now() - interval '1 hour'
        from resources where arn = ${volume('vol-1').arn}
      `);

      const scan = await runScan(system);

      expect(scan.deletions).toBe(0);
      const other = await system.database.db.execute<{ deleted_at: Date | null }>(
        sql`select deleted_at from resources where tenant_id = 'other-tenant'`,
      );
      expect(other.rows).toEqual([{ deleted_at: null }]);
    });

    it('a handler that has read a row and not yet written makes the sweep wait for it', async () => {
      await runScan(system);
      const vol = volume('vol-1');
      system.inventory.remove(vol.arn);
      const release = system.inventory.hold('iam:role|global');
      const scanId = await system.scans.start(system.tenantId, 'manual');
      await until(async () => (await sliceStatuses(system, scanId!)).succeeded === 33);

      // What `apply` does for an event that changes nothing: lock, read, and
      // only at the end stamp the row as heard. Stop it between read and stamp.
      let carryOn!: () => void;
      const read = new Promise<void>((resolve) => {
        void system.database.transaction(async (tx) => {
          await lockArns(tx, system.tenantId, [vol.arn]);
          await findForUpdate(tx, system.tenantId, [vol.arn]);
          resolve();
          await new Promise<void>((done) => (carryOn = done));
          await stampHeard(tx, system.tenantId, [vol.arn]);
        });
      });
      await read;

      release();
      await until(async () => (await sliceStatuses(system, scanId!)).succeeded === 34);
      await new Promise((resolve) => setTimeout(resolve, 300));
      const statusWhileHeld = (await scanRow(system, scanId!))?.status;
      carryOn();
      const scan = await waitForScan(system, scanId!);

      // Without the row lock the sweep would have run before the stamp and deleted the volume.
      expect(statusWhileHeld).toBe('running');
      expect(scan).toMatchObject({ status: 'complete', deletions: 0 });
      expect(await resourceRow(system, vol.arn)).toMatchObject({ deletedAt: null });
    });

    it('a stuck scan whose slices had all ended is finished, not abandoned', async () => {
      await runScan(system);
      system.inventory.remove(volume('vol-1').arn);
      // A scan whose pages all ran, and whose last step (finishing) was lost.
      // Built by holding a slice that has nothing in it and marking it read by hand.
      const release = system.inventory.hold('rds:db-instance|eu-west-1');
      const lost = await system.scans.start(system.tenantId, 'manual');
      await until(async () => (await sliceStatuses(system, lost!)).succeeded === 33);
      await system.database.db.execute(sql`
        update scan_slices set status = 'succeeded', finished_at = now()
        where scan_id = ${lost}::uuid and type = 'rds:db-instance' and region = 'eu-west-1'
      `);
      // Ten minutes ago, with everything we hold last heard of an hour ago.
      await system.database.db
        .update(scans)
        .set({ startedAt: sql`now() - interval '10 minutes'` })
        .where(eq(scans.id, lost!));
      await system.database.db.execute(
        sql`update resources set last_heard_at = now() - interval '1 hour'`,
      );

      const next = await system.scans.start(system.tenantId, 'schedule');

      expect(next).not.toBeNull();
      expect(await scanRow(system, lost!)).toMatchObject({ status: 'complete', deletions: 1 });
      expect(system.logger.of(LogEvent.ScanAbandoned)).toHaveLength(0);
      release();
      await waitForScan(system, next!);
    });

    it('a call of an abandoned scan that comes back denied records nothing', async () => {
      await runScan(system);
      const before = await coverageRow(system, 's3:bucket', 'global');
      // The stuck call will be answered 403 when it finally returns.
      system.inventory.script('s3:bucket|global', { kind: 'denied', message: 'AccessDenied' });
      const release = system.inventory.hold('s3:bucket|global');
      const stuck = await system.scans.start(system.tenantId, 'manual');
      await until(async () => (await sliceStatuses(system, stuck!)).succeeded === 33);
      await system.database.db
        .update(scans)
        .set({ startedAt: sql`now() - interval '10 minutes'` })
        .where(eq(scans.id, stuck!));
      // Abandon it by hand-starting the next one, then let that one finish.
      const next = await system.scans.start(system.tenantId, 'schedule');
      release();
      await waitForScan(system, next!);
      await inventoryQueueIdle();

      // Still as it was when the scan was given up: its first page never came back in time.
      expect(await sliceRow(system, stuck!, 's3:bucket', 'global')).toMatchObject({
        status: 'pending',
        error: null,
      });
      expect(system.logger.of(LogEvent.ScanSliceDenied)).toHaveLength(0);
      // Coverage shows the newer scan's read, not the abandoned scan's 403.
      const after = await coverageRow(system, 's3:bucket', 'global');
      expect(after).toMatchObject({ lastAttemptStatus: 'succeeded', lastAttemptScanId: next });
      expect(after?.lastSuccessScanId).not.toBe(before?.lastSuccessScanId);
    });

    it('a scan running past the timeout is abandoned, deletes nothing, and the next one starts', async () => {
      await useSystem({ SCAN_TIMEOUT_SECONDS: '60' });
      await runScan(system);
      system.inventory.remove(volume('vol-1').arn);
      // This scan reads 33 slices and then hangs on the last.
      const release = system.inventory.hold('s3:bucket|global');
      const stuck = await system.scans.start(system.tenantId, 'manual');
      await until(async () => (await sliceStatuses(system, stuck!)).succeeded === 33);

      // Not old enough yet: the next request is skipped.
      expect(await system.scans.start(system.tenantId, 'schedule')).toBeNull();
      expect(system.logger.of(LogEvent.ScanAbandoned)).toHaveLength(0);

      // Ten minutes later.
      await system.database.db
        .update(scans)
        .set({ startedAt: sql`now() - interval '10 minutes'` })
        .where(eq(scans.id, stuck!));
      const next = await system.scans.start(system.tenantId, 'schedule');

      expect(next).not.toBeNull();
      const abandoned = await scanRow(system, stuck!);
      expect(abandoned).toMatchObject({ status: 'abandoned', slicesSucceeded: 33, deletions: 0 });
      expect(abandoned?.finishedAt).not.toBeNull();
      expect(abandoned?.deletionsNote).toContain('abandoned');
      expect(await system.counted('dave_scans_total', { status: 'abandoned' })).toBe(1);
      expect(system.logger.of(LogEvent.ScanAbandoned)[0]).toMatchObject({
        level: 'error',
        scanId: stuck,
        unfinished: [{ type: 's3:bucket', region: 'global' }],
      });
      // It did not list the volume, and it deleted nothing.
      expect(await resourceRow(system, volume('vol-1').arn)).toMatchObject({ deletedAt: null });

      // A job of the abandoned scan that has not called the simulator yet
      // (here: a second delivery of its bucket page) makes no call.
      const late = system.scans.handlePage({
        id: 'late',
        name: 'list-page',
        data: {
          tenantId: system.tenantId,
          scanId: stuck!,
          type: 's3:bucket',
          region: 'global',
          cursor: null,
          page: 1,
        },
        attempt: 1,
        maxAttempts: 3,
      });

      // The simulator answers at last. The abandoned scan's page is dropped; the new scan finishes.
      release();
      await late;
      const finished = await waitForScan(system, next!);
      await inventoryQueueIdle();
      // The bucket listing was asked for three times: by the first scan, the
      // stuck one and the new one. Never by the late job.
      expect(
        system.inventory.calls.filter((call) => call === 'list s3:bucket global -'),
      ).toHaveLength(3);
      expect(finished).toMatchObject({ status: 'complete', deletions: 1 });
      expect(await resourceRow(system, volume('vol-1').arn)).toMatchObject({
        deletedReason: 'scan',
        deletedBy: next,
      });
      expect(await scanRow(system, stuck!)).toEqual(abandoned);
      expect(await sliceRow(system, stuck!, 's3:bucket', 'global')).not.toMatchObject({
        status: 'succeeded',
      });
    });

    it('a row that differs from the simulator at the same version is replaced by the next scan', async () => {
      await runScan(system);
      // What really happened at version 2 was a tag change. We were told
      // "policy attached" at version 2 and merged it: our copy is now wrong.
      const admin = 'arn:aws:iam::aws:policy/AdministratorAccess';
      await deliverInOrder(system, policyAttached(role('deploy'), admin, 2, { eventId: 'wrong' }));
      expect((await resourceRow(system, role('deploy').arn))?.source).toBe('merge');
      system.inventory.put(role('deploy', { version: 2, tags: { team: 'payments' } }));

      const scan = await runScan(system);

      const row = await resourceRow(system, role('deploy').arn);
      expect(row).toMatchObject({ version: 2, source: 'scan', tags: { team: 'payments' } });
      expect(row?.attributes.AttachedPolicies).toEqual([]);
      expect(await edgesFrom(system, role('deploy').arn)).toEqual([]);
      const warnings = system.logger.of(LogEvent.ResourceCorrected);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toMatchObject({
        level: 'warn',
        arn: role('deploy').arn,
        version: 2,
        scanId: scan.id,
      });
    });
  });
});
