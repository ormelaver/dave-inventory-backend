import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LogEvent } from '../../src/platform/logging/log-events.ts';
import { serverError } from '../support/fake-inventory.client.ts';
import { edgesFrom, resourceRow, runScan, scanRow, waitForScan } from './support/db.ts';
import {
  changed,
  created,
  deleted,
  deliver,
  deliverInOrder,
  fetchesSettled,
  outcomes,
  policyAttached,
  policyDetached,
  refetchResults,
  updated,
} from './support/events.ts';
import { ACCOUNT, bucket, bump, instance, role, volume } from './support/fixtures.ts';
import { type TestSystem, createSystem } from './support/harness.ts';
import { until } from './support/until.ts';

/**
 * Events through the real queue and workers, with the fake simulator behind
 * the refetches.
 */

const ADMIN = 'arn:aws:iam::aws:policy/AdministratorAccess';
const fetchCalls = (system: TestSystem) =>
  system.inventory.calls.filter((call) => call.startsWith('fetch '));

describe('events', () => {
  let system: TestSystem;

  beforeEach(async () => {
    system = await createSystem();
    system.startWorkers();
  });

  afterEach(() => system.close());

  it('the same event twice is applied once, then ignored as a duplicate', async () => {
    const event = updated(bump(volume('vol-1')), { eventId: 'evt_a' });

    await deliverInOrder(system, event, event);

    expect(outcomes(system)).toEqual(['evt_a applied', 'evt_a ignored-duplicate']);
    expect(await resourceRow(system, volume('vol-1').arn)).toMatchObject({
      version: 2,
      source: 'event',
      deletedAt: null,
    });
  });

  describe('what the log says about a change', () => {
    const found = () => system.logger.of(LogEvent.ScanFoundChange);

    it('an applied event: what changed, the resource now, and the checks asked for', async () => {
      const v1 = volume('vol-1');
      const v2 = { ...bump(v1, { State: 'in-use' }), tags: { owner: 'ops' } };
      await deliverInOrder(
        system,
        created(v1, { eventId: 'a' }),
        updated(v2, { eventId: 'b' }),
        updated(v2, { eventId: 'c' }),
      );

      const [first, second] = system.logger.of(LogEvent.EventApplied);
      expect(first).toMatchObject({ eventId: 'a', resource: { attributes: v1.attributes } });
      expect(first).not.toHaveProperty('changed'); // there was nothing before it
      expect(second).toMatchObject({
        eventId: 'b',
        resourceType: 'ec2:volume',
        storedVersion: 1,
        version: 2,
        checks: ['ebs-volume-unattached'],
        resource: { attributes: v2.attributes, tags: { owner: 'ops' } },
      });
      expect(second?.changed).toEqual({
        State: { before: v1.attributes.State, after: 'in-use' },
        'tags.owner': { before: null, after: 'ops' },
      });
      // The repeat changed nothing and says nothing about content.
      const [repeat] = system.logger.of(LogEvent.EventIgnored);
      expect(repeat).toMatchObject({ eventId: 'c' });
      expect(await system.counted('dave_events_total', { outcome: 'ignored-duplicate' })).toBe(1);
      expect(repeat).not.toHaveProperty('resource');
      expect(repeat).not.toHaveProperty('checks');
    });

    it('a change no event told us about is logged by the scan that finds it', async () => {
      system.inventory.put(volume('vol-1'));
      await runScan(system);
      // The first scan would write a line for each resource, so those are debug.
      expect(found()).toMatchObject([{ level: 'debug', storedVersion: null, version: 1 }]);

      system.inventory.put(bump(volume('vol-1'), { State: 'in-use' }));
      const scan = await runScan(system);
      expect(found().slice(1)).toMatchObject([
        { level: 'info', scanId: scan.id, storedVersion: 1, version: 2 },
      ]);
      expect(found()[1]?.changed).toHaveProperty('State');

      // One that comes back after a deletion is news, not part of a first scan.
      await deliverInOrder(system, deleted(volume('vol-1'), 3));
      system.inventory.put({ ...volume('vol-1'), version: 4 });
      await runScan(system);
      expect(found().slice(2)).toMatchObject([{ level: 'info', storedVersion: 3, version: 4 }]);
    });
  });

  it('an older version arriving late is ignored', async () => {
    const v2 = bump(volume('vol-1'), { State: 'in-use' });
    const v3 = bump(v2, { State: 'available' });

    await deliverInOrder(system, updated(v3, { eventId: 'v3' }), updated(v2, { eventId: 'v2' }));

    expect(outcomes(system)).toEqual(['v3 applied', 'v2 ignored-older']);
    const row = await resourceRow(system, v3.arn);
    expect(row).toMatchObject({ version: 3 });
    expect(row?.attributes).toMatchObject({ State: 'available' });
  });

  it('an ignored event still counts as hearing about the resource', async () => {
    const v2 = bump(volume('vol-1'));
    await deliverInOrder(system, updated(v2, { eventId: 'first' }));
    const before = (await resourceRow(system, v2.arn))!.lastHeardAt;
    await new Promise((resolve) => setTimeout(resolve, 20));

    await deliverInOrder(system, updated(v2, { eventId: 'again' }));

    const after = (await resourceRow(system, v2.arn))!.lastHeardAt;
    expect(after.getTime()).toBeGreaterThan(before.getTime());
  });

  it('a change-only event for the next version is merged without an API call', async () => {
    system.inventory.put(role('ci-deploy'));
    await runScan(system);
    const calls = system.inventory.calls.length;

    await deliverInOrder(
      system,
      policyAttached(role('ci-deploy'), ADMIN, 2, { eventId: 'attach' }),
    );

    expect(outcomes(system)).toEqual(['attach merged']);
    expect(system.inventory.calls).toHaveLength(calls);
    const row = await resourceRow(system, role('ci-deploy').arn);
    expect(row).toMatchObject({ version: 2, source: 'merge' });
    expect(row?.attributes.AttachedPolicies).toEqual([
      { PolicyName: 'AdministratorAccess', PolicyArn: ADMIN },
    ]);
    // The rest of the role is as the scan stored it, and the relationship follows.
    expect(row?.attributes.RoleName).toBe('ci-deploy');
    expect(await edgesFrom(system, row!.arn)).toEqual([`has-policy ${ADMIN}`]);

    await deliverInOrder(
      system,
      policyDetached(role('ci-deploy'), ADMIN, 3, { eventId: 'detach' }),
    );

    const after = await resourceRow(system, role('ci-deploy').arn);
    expect(after).toMatchObject({ version: 3, source: 'merge' });
    expect(after?.attributes.AttachedPolicies).toEqual([]);
    expect(await edgesFrom(system, row!.arn)).toEqual([]);
    expect(system.inventory.calls).toHaveLength(calls);
  });

  it('a change-only event after a gap is refetched, and the missed event is then ignored', async () => {
    system.inventory.put(role('ci-deploy'));
    await runScan(system);
    // The simulator is already at version 3: something else changed at version 2.
    const v3 = {
      ...role('ci-deploy', { version: 3, tags: { changedAt: 'v2' } }),
      attributes: {
        ...role('ci-deploy').attributes,
        AttachedPolicies: [{ PolicyName: 'AdministratorAccess', PolicyArn: ADMIN }],
      },
    };
    system.inventory.put(v3);

    await deliverInOrder(system, policyAttached(role('ci-deploy'), ADMIN, 3, { eventId: 'v3' }));
    await fetchesSettled(system);

    expect(outcomes(system)).toEqual(['v3 refetch']);
    expect(fetchCalls(system)).toEqual([`fetch ${v3.arn}`]);
    expect(refetchResults(system)).toEqual(['applied']);
    const row = await resourceRow(system, v3.arn);
    // Version 2's change is there too, which a merge onto version 1 would have lost.
    expect(row).toMatchObject({ version: 3, source: 'refetch', tags: { changedAt: 'v2' } });

    await deliverInOrder(
      system,
      changed(role('ci-deploy'), 2, { eventId: 'v2', type: 'iam.role.tagged' }),
    );

    expect(outcomes(system)).toEqual(['v3 refetch', 'v2 ignored-older']);
    expect(fetchCalls(system)).toHaveLength(1);
  });

  it('a change-only event for an ARN we do not hold is refetched', async () => {
    system.inventory.put(role('new-role', { version: 2 }));

    await deliverInOrder(system, policyAttached(role('new-role'), ADMIN, 2, { eventId: 'e' }));
    await fetchesSettled(system);

    expect(outcomes(system)).toEqual(['e refetch']);
    expect(await resourceRow(system, role('new-role').arn)).toMatchObject({
      version: 2,
      source: 'refetch',
      resourceId: 'AROANEW-ROLE',
    });
  });

  it('an event type never seen before works by refetch', async () => {
    const b = bucket('data');
    system.inventory.put(b);
    await runScan(system);
    system.inventory.put(bump(b, { Policy: '{"Statement":[]}' }));

    await deliverInOrder(system, changed(b, 2, { eventId: 'e', type: 's3.bucket.something.new' }));
    await fetchesSettled(system);

    expect(outcomes(system)).toEqual(['e refetch']);
    expect((await resourceRow(system, b.arn))?.attributes.Policy).toBe('{"Statement":[]}');
  });

  it('a notify event whose fetch is denied leaves the row and says so', async () => {
    const b = bucket('data');
    system.inventory.put(b);
    await runScan(system);
    system.inventory.script(`fetch|${b.arn}`, { kind: 'denied', message: 'AccessDenied' });

    await deliverInOrder(system, changed(b, 2, { eventId: 'e' }));
    await fetchesSettled(system);

    expect(refetchResults(system)).toEqual(['denied']);
    expect(await system.counted('dave_refetches_total', { outcome: 'denied' })).toBe(1);
    expect(system.logger.of(LogEvent.RefetchResult)[0]).toMatchObject({
      level: 'warn',
      arn: b.arn,
      announcedVersion: 2,
    });
    expect(await resourceRow(system, b.arn)).toMatchObject({ version: 1, deletedAt: null });
  });

  it('a notify event whose fetch finds nothing marks the resource absent', async () => {
    const b = bucket('data');
    system.inventory.put(b);
    await runScan(system);
    system.inventory.remove(b.arn);

    await deliverInOrder(system, changed(b, 3, { eventId: 'e' }));
    await fetchesSettled(system);

    expect(refetchResults(system)).toEqual(['not-found']);
    const row = await resourceRow(system, b.arn);
    // A soft tombstone at the version the event announced.
    expect(row).toMatchObject({ version: 3, deletedReason: 'fetch-404', deletedBy: 'e' });
    expect(row?.deletedAt).not.toBeNull();
    expect(row?.absentSince).not.toBeNull();
    expect(await system.counted('dave_resources_deleted_total', { reason: 'fetch-404' })).toBe(1);
    expect(await system.counted('dave_refetches_total', { outcome: 'not-found' })).toBe(1);
    expect(system.logger.of(LogEvent.ResourceDeleted)[0]).toMatchObject({
      arn: b.arn,
      reason: 'fetch-404',
      eventId: 'e',
    });
  });

  it('after a 404, an event from before it is ignored and one from after it brings the resource back', async () => {
    const b = bucket('data');
    system.inventory.put(b);
    await runScan(system);
    system.inventory.remove(b.arn);
    await deliverInOrder(system, changed(b, 2, { eventId: 'gone' }));
    await fetchesSettled(system);

    const v3 = { ...b, version: 3 };
    const before = new Date(Date.now() - 60_000);
    // A minute either side: the test's clock and the database's are not the same clock.
    const after = new Date(Date.now() + 60_000);
    await deliverInOrder(system, updated(v3, { eventId: 'late', occurredAt: before }));
    expect((await resourceRow(system, b.arn))?.deletedAt).not.toBeNull();

    await deliverInOrder(system, updated(v3, { eventId: 'new', occurredAt: after }));

    expect(outcomes(system).slice(1)).toEqual(['late ignored-before-absence', 'new applied']);
    expect(await resourceRow(system, b.arn)).toMatchObject({
      version: 3,
      deletedAt: null,
      deletedReason: null,
      absentSince: null,
    });
  });

  it('a delete, then a late update at a lower version: stays deleted', async () => {
    const i = instance('i-1', 'subnet-1', { version: 3 });
    await deliverInOrder(system, updated(i, { eventId: 'v3' }));
    expect(await edgesFrom(system, i.arn)).toHaveLength(1);

    await deliverInOrder(
      system,
      deleted(i, 5, { eventId: 'del' }),
      updated({ ...i, version: 4 }, { eventId: 'v4' }),
    );

    expect(outcomes(system)).toEqual(['v3 applied', 'del deleted', 'v4 ignored-older']);
    const row = await resourceRow(system, i.arn);
    expect(row).toMatchObject({
      version: 5,
      deletedReason: 'event',
      deletedBy: 'del',
      absentSince: null,
    });
    expect(row?.deletedAt).not.toBeNull();
    expect(await edgesFrom(system, i.arn)).toEqual([]);
    expect(system.logger.of(LogEvent.ResourceDeleted)).toHaveLength(1);
    expect(await system.counted('dave_resources_deleted_total', { reason: 'event' })).toBe(1);
    expect(system.logger.of(LogEvent.ResourceDeleted)[0]).toMatchObject({
      arn: i.arn,
      reason: 'event',
      eventId: 'del',
      version: 5,
    });
  });

  it('a delete for an ARN never stored, then its creation arriving late: stays deleted', async () => {
    const i = instance('i-1', 'subnet-1');

    await deliverInOrder(system, deleted(i, 2, { eventId: 'del' }), created(i, { eventId: 'new' }));

    expect(outcomes(system)).toEqual(['del deleted', 'new ignored-older']);
    const row = await resourceRow(system, i.arn);
    expect(row).toMatchObject({
      version: 2,
      type: 'ec2:instance',
      region: 'us-east-1',
      awsAccountId: ACCOUNT,
      deletedReason: 'event',
    });
    expect(row?.deletedAt).not.toBeNull();
  });

  it('a resource created again at a higher version after a delete comes back', async () => {
    const i = instance('i-1', 'subnet-1');
    await deliverInOrder(system, created(i, { eventId: 'v1' }), deleted(i, 2, { eventId: 'del' }));

    await deliverInOrder(system, created({ ...i, version: 3 }, { eventId: 'v3' }));

    expect(await resourceRow(system, i.arn)).toMatchObject({ version: 3, deletedAt: null });
    expect(await edgesFrom(system, i.arn)).toHaveLength(1);
  });

  it('a scan page read before a delete and saved after it does not bring the resource back', async () => {
    const i = instance('i-1', 'subnet-1', { version: 3 });
    system.inventory.put(i);
    // The list call is answered (the instance is on the page) but held on its way back.
    const release = system.inventory.hold('ec2:instance|us-east-1');
    const scanId = await system.scans.start(system.tenantId, 'manual');
    await until(() => system.inventory.calls.includes('list ec2:instance us-east-1 -'));

    system.inventory.remove(i.arn);
    await deliverInOrder(system, deleted(i, 4, { eventId: 'del' }));
    release();
    await waitForScan(system, scanId!);

    // The held page did list the instance, and was saved after the delete.
    expect(await scanRow(system, scanId!)).toMatchObject({ resourcesSeen: 1 });
    const row = await resourceRow(system, i.arn);
    expect(row).toMatchObject({ version: 4, deletedReason: 'event' });
    expect(row?.deletedAt).not.toBeNull();
  });

  it('two workers applying different versions of the same ARNs end at the highest', async () => {
    system.addWorker();
    const volumes = Array.from({ length: 30 }, (_, n) => volume(`vol-${n}`));
    const events = volumes.flatMap((v1) => {
      const v2 = bump(v1, { State: 'v2' });
      const v3 = bump(v2, { State: 'v3' });
      // Out of order on purpose, and with a repeat.
      return [updated(v3), updated(v2), updated(v1), updated(v3)];
    });

    await Promise.all(events.map((event) => deliver(system, event)));
    await until(() => outcomes(system).length === events.length);

    for (const v of volumes) {
      const row = await resourceRow(system, v.arn);
      expect(row).toMatchObject({ version: 3 });
      expect(row?.attributes.State).toBe('v3');
    }
    // Each ARN got version 3 twice. Exactly one of the two was applied,
    // whichever worker took it and whatever came before.
    const appliedV3 = system.logger
      .of(LogEvent.EventApplied)
      .filter((line) => line.version === 3)
      .map((line) => String(line.arn));
    expect(appliedV3.sort()).toEqual(volumes.map((v) => v.arn).sort());
  });

  it('the same new ARN written by two workers in the same instant', async () => {
    const second = system.build();
    const job = (resource: ReturnType<typeof volume>, id: string) => ({
      id,
      name: 'event.received',
      data: {
        tenantId: system.tenantId,
        event: updated(resource, { eventId: id }),
        receivedAt: new Date().toISOString(),
      },
      attempt: 1,
      maxAttempts: 5,
    });
    for (let round = 0; round < 20; round++) {
      const v2 = bump(volume(`vol-race-${round}`));
      const v3 = bump(v2);
      // Neither row exists yet: only the advisory lock can serialise these two.
      await Promise.all([
        system.events.handle(job(v2, `r${round}-v2`)),
        second.events.handle(job(v3, `r${round}-v3`)),
      ]);
      expect((await resourceRow(system, v3.arn))?.version).toBe(3);
    }
  });

  it('the same notify event delivered twice fetches once', async () => {
    const b = bucket('data');
    system.inventory.put(b);
    await runScan(system);
    system.inventory.put(bump(b));
    const release = system.inventory.hold(`fetch|${b.arn}`);
    const event = changed(b, 2, { eventId: 'e' });

    await deliverInOrder(system, event, event);
    release();
    await fetchesSettled(system);

    // Both deliveries asked for a fetch; the job id made them one job.
    expect(outcomes(system)).toEqual(['e refetch', 'e refetch']);
    expect(fetchCalls(system)).toHaveLength(1);
    expect((await resourceRow(system, b.arn))?.version).toBe(2);
  });

  it('a fetch waits out a 429 and retries a 500', async () => {
    const b = bucket('data');
    system.inventory.put(bump(b));
    system.inventory.script(
      `fetch|${b.arn}`,
      { kind: 'rate-limited', retryAfterMs: 100 },
      { kind: 'rate-limited', retryAfterMs: 100 },
      { kind: 'rate-limited', retryAfterMs: 100 },
      serverError,
    );

    await deliverInOrder(system, changed(b, 2, { eventId: 'e' }));
    await fetchesSettled(system);

    // Three 429s and one 500 would be four attempts; the job has three.
    expect(fetchCalls(system)).toHaveLength(5);
    expect(refetchResults(system)).toEqual(['applied']);
    expect(await system.counted('dave_refetches_total', { outcome: 'applied' })).toBe(1);
    // Three waits of 100 ms each.
    expect(await system.counted('dave_inventory_rate_limit_wait_seconds_total')).toBeCloseTo(0.3);
    expect((await resourceRow(system, b.arn))?.version).toBe(2);
  });

  it('a fetch that fails on every attempt gives up, says so, and changes nothing', async () => {
    const b = bucket('data');
    system.inventory.put(b);
    await runScan(system);
    system.inventory.script(`fetch|${b.arn}`, serverError, serverError, serverError);

    await deliverInOrder(system, changed(b, 2, { eventId: 'e' }));
    await until(() => refetchResults(system).includes('gave-up'));
    expect(await system.counted('dave_refetches_total', { outcome: 'gave-up' })).toBe(1);
    // The worker logs `job.failed` a moment after the handler has thrown.
    await until(() => system.logger.of(LogEvent.JobFailed).length === 1);

    expect(fetchCalls(system)).toHaveLength(3);
    expect(await resourceRow(system, b.arn)).toMatchObject({ version: 1, deletedAt: null });
  });

  it('a delivery that arrives after its fetch was denied fetches again', async () => {
    const b = bucket('data');
    system.inventory.put(b);
    await runScan(system);
    system.inventory.script(`fetch|${b.arn}`, { kind: 'denied', message: 'AccessDenied' });
    const event = changed(b, 2, { eventId: 'e' });
    await deliverInOrder(system, event);
    await until(() => refetchResults(system).length === 1);
    await fetchesSettled(system);

    // The slice is readable again, and the simulator delivers the event once more.
    system.inventory.put(bump(b));
    await deliverInOrder(system, event);
    await until(() => refetchResults(system).length === 2);

    expect(refetchResults(system)).toEqual(['denied', 'applied']);
    expect(fetchCalls(system)).toHaveLength(2);
    expect((await resourceRow(system, b.arn))?.version).toBe(2);
  });

  it('a 404 for an ARN never stored leaves a tombstone built from the event', async () => {
    const ghost = bucket('ghost');

    await deliverInOrder(system, changed(ghost, 2, { eventId: 'e' }));
    await until(() => refetchResults(system).length === 1);

    expect(refetchResults(system)).toEqual(['not-found']);
    const row = await resourceRow(system, ghost.arn);
    expect(row).toMatchObject({
      version: 2,
      type: 's3:bucket',
      region: ghost.region,
      awsAccountId: ACCOUNT,
      resourceId: 'ghost',
      deletedReason: 'fetch-404',
      deletedBy: 'e',
    });
    // An older creation arriving afterwards does not bring it to life.
    await deliverInOrder(system, created(ghost, { eventId: 'late' }));
    expect((await resourceRow(system, ghost.arn))?.deletedAt).not.toBeNull();
  });

  it('a fetch answered before a 404 and applied after it does not bring the resource back', async () => {
    const b = bucket('data');
    system.inventory.put(b);
    await runScan(system);
    const fetchJob = (version: number) => ({
      id: `fetch-${version}`,
      name: 'fetch-resource',
      data: {
        tenantId: system.tenantId,
        arn: b.arn,
        version,
        eventId: `evt_v${version}`,
        resourceType: b.type,
        region: b.region,
        accountId: b.accountId,
      },
      attempt: 1,
      maxAttempts: 3,
    });

    // Events for versions 2 and 3 each asked for a fetch. The first fetch is
    // answered with version 3, the newest, and held on its way back.
    system.inventory.put(bump(bump(b)));
    const releaseFirst = system.inventory.hold(`fetch|${b.arn}`);
    const first = system.refetch.handle(fetchJob(2));
    await until(() => fetchCalls(system).length === 1);
    // The bucket is deleted. A second fetch, sent later, finds nothing and is applied first.
    system.inventory.remove(b.arn);
    system.inventory.hold(`fetch|${b.arn}`)(); // the next call is not held
    await new Promise((resolve) => setTimeout(resolve, 5));
    await system.refetch.handle(fetchJob(3));
    expect((await resourceRow(system, b.arn))?.deletedReason).toBe('fetch-404');

    releaseFirst();
    await first;

    expect(refetchResults(system)).toEqual(['not-found', 'ignored-before-absence']);
    const row = await resourceRow(system, b.arn);
    expect(row).toMatchObject({ version: 3, deletedReason: 'fetch-404' });
    expect(row?.deletedAt).not.toBeNull();
  });

  it('a fetch that returns less than the event announced stores it and asks again', async () => {
    const b = bucket('data');
    system.inventory.put(b);
    await runScan(system);
    const v2 = bump(b);
    const v3 = bump(v2);
    system.inventory.put(v3);
    // The first answer is behind the event; the second has caught up.
    system.inventory.script(`fetch|${b.arn}`, { kind: 'ok', value: v2 });

    await deliverInOrder(system, changed(b, 3, { eventId: 'e' }));
    await until(() => refetchResults(system).length === 2);

    expect(fetchCalls(system)).toHaveLength(2);
    expect(system.logger.of(LogEvent.RefetchResult).map((line) => line.fetchedVersion)).toEqual([
      2, 3,
    ]);
    expect((await resourceRow(system, b.arn))?.version).toBe(3);
  });

  it('a fetch answered with another resource, or refused as a bad request, fails without retries', async () => {
    const b = bucket('data');
    const other = bucket('other');
    system.inventory.put(b);
    await runScan(system);
    system.inventory.script(`fetch|${b.arn}`, { kind: 'ok', value: bump(other) });
    system.inventory.script(`fetch|${other.arn}`, {
      kind: 'failed',
      retryable: false,
      status: 400,
      message: 'ValidationError',
    });

    await deliverInOrder(
      system,
      changed(b, 2, { eventId: 'wrong-arn' }),
      changed(other, 2, { eventId: 'bad-request' }),
    );
    await until(() => system.logger.of(LogEvent.JobFailed).length === 2);
    expect(await system.counted('dave_refetches_total', { outcome: 'failed' })).toBe(2);

    expect(fetchCalls(system)).toHaveLength(2);
    // Each says how it ended, like every other fetch.
    expect(
      system.logger
        .of(LogEvent.RefetchResult)
        .map((line) => `${String(line.eventId)}: ${String(line.outcome)}`)
        .sort(),
    ).toEqual(['bad-request: failed', 'wrong-arn: failed']);
    expect(await resourceRow(system, b.arn)).toMatchObject({ version: 1, deletedAt: null });
    expect(await resourceRow(system, other.arn)).toBeUndefined();
  });

  it('a fetch that returns what a scan has stored meanwhile changes nothing', async () => {
    const b = bucket('data');
    system.inventory.put(bump(b));
    const release = system.inventory.hold(`fetch|${b.arn}`);
    await deliverInOrder(system, changed(b, 2, { eventId: 'e' }));
    await runScan(system); // stores version 2 while the fetch is on its way
    const stored = await resourceRow(system, b.arn);

    release();
    await fetchesSettled(system);

    expect(refetchResults(system)).toEqual(['unchanged']);
    expect((await resourceRow(system, b.arn))?.updatedAt).toEqual(stored?.updatedAt);
  });

  it('an event for a type that is not registered is stored without relationships, with a warning', async () => {
    const queue = {
      arn: `arn:aws:sqs:us-east-1:${ACCOUNT}:jobs`,
      id: 'jobs',
      type: 'sqs:queue',
      region: 'us-east-1',
      accountId: ACCOUNT,
      tags: {},
      version: 1,
      lastModified: '2026-12-01T00:00:00.000Z',
      attributes: { VpcId: 'vpc-1' },
    };

    await deliverInOrder(system, created(queue, { eventId: 'e' }));

    expect(await resourceRow(system, queue.arn)).toMatchObject({
      type: 'sqs:queue',
      sliceRegion: 'us-east-1',
    });
    expect(await edgesFrom(system, queue.arn)).toEqual([]);
    expect(system.logger.of(LogEvent.ResourceTypeUnknown)).toHaveLength(1);
  });
});
