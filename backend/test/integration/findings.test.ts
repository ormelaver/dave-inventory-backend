import { eq, sql } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { DbModelReader } from '../../src/modules/findings/model-reader.ts';
import { type FindingRule, RULES } from '../../src/modules/findings/rules/index.ts';
import { ResolvedReason } from '../../src/modules/findings/resolved-reasons.ts';
import { s3BucketPublic } from '../../src/modules/findings/rules/s3-bucket-public.ts';
import { PendingChecks } from '../../src/modules/findings/engine/pending-checks.ts';
import { findings, outbox, pendingChecks, scans } from '../../src/platform/db/schema.ts';
import { LogEvent } from '../../src/platform/logging/log-events.ts';
import { outboxJobId } from '../../src/platform/outbox/outbox.ts';
import { QUEUE_NAMES } from '../../src/platform/queue/queues.ts';
import { runScan, sliceRow, sliceStatuses } from './support/db.ts';
import {
  changed,
  created,
  deleted,
  deliverInOrder,
  fetchesSettled,
  outcomes,
  policyAttached,
  refetchResults,
  updated,
} from './support/events.ts';
import {
  type gated as Gated,
  findingEvents,
  findingRows,
  gated,
  openFindings,
  outboxRows,
  pendingRows,
  request,
  runs,
  scriptedRule,
  settled,
} from './support/findings.ts';
import {
  NO_BLOCK,
  PUBLIC_READ,
  bucket,
  bucketPolicy,
  bump,
  instance,
  internetGateway,
  policyArn,
  role,
  routeTable,
  subnet,
  volume,
  vpc,
} from './support/fixtures.ts';
import { type TestSystem, createSystem, queueIdle } from './support/harness.ts';
import { until } from './support/until.ts';

/**
 * Checks, findings and their events, against real Postgres, Redis and
 * BullMQ workers.
 */

const PUBLIC = { Policy: bucketPolicy(PUBLIC_READ), ...NO_BLOCK };
const BUCKET_RULE = 's3-bucket-public';

describe('findings', () => {
  let system: TestSystem;
  const gates: ReturnType<typeof Gated>[] = [];

  /** A system whose workers, consumer and relay all run, as in production. */
  async function running(rules = RULES, env: Record<string, string> = {}): Promise<TestSystem> {
    system = await createSystem({ RELAY_POLL_MS: '20', ...env }, rules);
    system.startWorkers();
    system.consumer.register();
    system.relay.start();
    return system;
  }

  /** A system where nothing runs by itself: the test calls the engine and the relay. */
  async function byHand(rules = RULES): Promise<TestSystem> {
    system = await createSystem({ RELAY_POLL_MS: '20' }, rules);
    return system;
  }

  const gate = (...args: Parameters<typeof gated>) => {
    const made = gated(...args);
    gates.push(made);
    return made;
  };

  afterEach(async () => {
    // A test that failed while a check was held must not leave it waiting.
    for (const made of gates.splice(0)) made.release();
    await system.close();
  });

  describe('opening and resolving', () => {
    it('a public policy opens one finding, its removal resolves it, repeats add nothing', async () => {
      await running();
      const site = bucket('site');
      await deliverInOrder(system, created(site));
      await settled(system);
      expect(findingEvents(system)).toEqual([]);

      const open = bump(site, PUBLIC);
      const makePublic = updated(open, { eventId: 'make-public' });
      await deliverInOrder(system, makePublic);
      await settled(system);
      const openedLine = `finding.opened ${BUCKET_RULE} ${site.arn}`;
      expect(findingEvents(system)).toEqual([openedLine]);
      expect(await findingRows(system)).toMatchObject([
        {
          status: 'open',
          ruleId: BUCKET_RULE,
          resourceArn: site.arn,
          openedBy: 'event:make-public',
        },
      ]);

      // The same delivery again, and the same content under a new event id.
      await deliverInOrder(system, makePublic, updated(open, { eventId: 'make-public-again' }));
      await settled(system);
      expect(findingEvents(system)).toEqual([openedLine]);

      const closed = bump(open, { Policy: null });
      const makePrivate = updated(closed, { eventId: 'make-private' });
      await deliverInOrder(system, makePrivate);
      await settled(system);
      const resolvedLine = `finding.resolved ${BUCKET_RULE} ${site.arn}`;
      expect(findingEvents(system)).toEqual([openedLine, resolvedLine]);
      const [resolved] = await findingRows(system);
      expect(resolved).toMatchObject({
        status: 'resolved',
        // Which condition of the check passed, as its number, and the event that led to it.
        resolvedReason: ResolvedReason.BucketHasNoPolicy,
        resolvedBy: 'event:make-private',
      });
      expect(resolved?.resolvedAt?.getTime()).toBeGreaterThanOrEqual(resolved!.openedAt.getTime());
      // In the log, one finding id joins the two lines, and each names its event.
      expect(system.logger.lines.filter((line) => line.findingId === resolved?.id)).toMatchObject([
        { event: LogEvent.FindingOpened, causes: ['event:make-public'] },
        { event: LogEvent.FindingResolved, causes: ['event:make-private'] },
      ]);
      expect(runs(system, BUCKET_RULE).at(-1)).toMatchObject({ causes: ['event:make-private'] });

      await deliverInOrder(system, makePrivate);
      await settled(system);
      expect(findingEvents(system)).toEqual([openedLine, resolvedLine]);

      // The problem comes back: a new finding, and the old one stays as history.
      await deliverInOrder(system, updated(bump(closed, PUBLIC)));
      await settled(system);
      expect(findingEvents(system)).toEqual([openedLine, resolvedLine, openedLine]);
      expect((await findingRows(system)).map((row) => row.status)).toEqual(['resolved', 'open']);
    });

    it('the event carries what a consumer needs, and the outbox id to dedupe by', async () => {
      await running();
      await deliverInOrder(system, created(bucket('site', { attributes: PUBLIC })));
      await settled(system);

      const [row] = await findingRows(system);
      const [line] = system.logger.of(LogEvent.FindingOpened);
      const [stored] = await outboxRows(system);
      expect(line).toMatchObject({
        tenantId: system.tenantId,
        outboxId: String(stored?.id),
        findingId: row?.id,
        ruleId: BUCKET_RULE,
        arn: bucket('site').arn,
        details: {
          publicStatements: [{ sid: 'PublicRead', actions: ['s3:GetObject'] }],
          publicAccessBlock: null,
        },
      });
      expect(stored?.publishedAt).not.toBeNull();
    });

    it('evaluating again with no change publishes nothing', async () => {
      await running();
      system.inventory.put(bucket('site', { attributes: PUBLIC }), bucket('logs'));
      await runScan(system);
      await settled(system);
      expect(await openFindings(system, BUCKET_RULE)).toEqual([bucket('site').arn]);

      await runScan(system);
      await settled(system);
      await request(system, RULES);
      await settled(system);

      const bucketRuns = runs(system, BUCKET_RULE);
      expect(bucketRuns).toHaveLength(3);
      expect(bucketRuns.slice(1)).toMatchObject([
        { violations: 1, opened: 0, resolved: 0, refreshed: 0 },
        { violations: 1, opened: 0, resolved: 0, refreshed: 0 },
      ]);
      expect(findingEvents(system)).toHaveLength(1);
      expect(await outboxRows(system)).toHaveLength(1);
    });

    it('a resource with an open finding is deleted, and the finding resolves', async () => {
      await running();
      const site = bucket('site', { attributes: PUBLIC });
      await deliverInOrder(system, created(site));
      await settled(system);

      await deliverInOrder(system, deleted(site, 2));
      await settled(system);

      expect(await findingRows(system)).toMatchObject([
        { status: 'resolved', resolvedReason: ResolvedReason.ResourceDeleted },
      ]);
      expect(system.logger.of(LogEvent.FindingResolved)).toMatchObject([
        { arn: site.arn, reasonCode: ResolvedReason.ResourceDeleted, reason: 'resource deleted' },
      ]);
    });

    it('a resource the sweep removed resolves its finding too', async () => {
      await running();
      const site = bucket('site', { attributes: PUBLIC });
      system.inventory.put(site);
      await runScan(system);
      await settled(system);
      expect(await openFindings(system, BUCKET_RULE)).toEqual([site.arn]);

      system.inventory.remove(site.arn);
      const scan = await runScan(system);
      await settled(system);

      expect(scan.deletions).toBe(1);
      expect(await findingRows(system)).toMatchObject([
        { status: 'resolved', resolvedReason: ResolvedReason.ResourceDeleted },
      ]);
    });

    it('a volume loses its attachment with no event; the finding opens after the next scan', async () => {
      await running();
      const attached = volume('vol-1', {
        attributes: { State: 'in-use', Attachments: [{ InstanceId: 'i-1', State: 'attached' }] },
      });
      system.inventory.put(attached);
      await runScan(system);
      await settled(system);
      expect(await findingRows(system)).toEqual([]);

      system.inventory.put(bump(attached, { State: 'available', Attachments: [] }));
      const scan = await runScan(system);
      await settled(system);

      expect(await findingRows(system)).toMatchObject([
        {
          status: 'open',
          ruleId: 'ebs-volume-unattached',
          resourceArn: attached.arn,
          openedBy: `scan:${scan.id}`,
          details: { state: 'available' },
        },
      ]);
    });
  });

  describe('missing data', () => {
    const network = [
      vpc('vpc-1'),
      subnet('subnet-web', 'vpc-1', { tags: { Tier: 'private' } }),
      internetGateway('igw-1', 'vpc-1'),
      routeTable('rtb-main', 'vpc-1', { main: true, internetGateway: 'igw-1' }),
    ];
    const server = instance('i-web', 'subnet-web');
    const RULE = 'ec2-instance-public-subnet';

    it('nothing opens while an input slice was never read; once read, the check decides', async () => {
      await running();
      system.inventory.put(...network, server);
      system.inventory.deny('ec2:route-table', 'us-east-1');
      await runScan(system);
      await settled(system);

      expect(await findingRows(system)).toEqual([]);
      expect(runs(system, RULE).at(-1)).toMatchObject({
        violations: 0,
        unknown: 1,
        unknownReasons: { 'the route tables of us-east-1 have never been read': 1 },
      });

      system.inventory.allow('ec2:route-table', 'us-east-1');
      await runScan(system);
      await settled(system);

      expect(await openFindings(system, RULE)).toEqual([server.arn]);
      expect((await findingRows(system, RULE))[0]?.details).toMatchObject({
        routeTableId: 'rtb-main',
        routeTableChosenBy: 'main route table',
      });
    });

    it('a finding that is open stays open while the check cannot decide', async () => {
      await running();
      system.inventory.put(...network, server);
      await runScan(system);
      await settled(system);
      expect(await openFindings(system, RULE)).toEqual([server.arn]);

      // The subnet goes; the instance is still there. The check can no longer tell.
      await deliverInOrder(system, deleted(network[1]!, 2));
      await settled(system);

      expect(runs(system, RULE).at(-1)).toMatchObject({ violations: 0, unknown: 1, resolved: 0 });
      expect(await openFindings(system, RULE)).toEqual([server.arn]);
      expect(system.logger.of(LogEvent.FindingResolved)).toEqual([]);
    });

    it('a slice that was read once and is denied now still counts as read', async () => {
      await running();
      system.inventory.put(...network, server);
      await runScan(system);
      system.inventory.deny('ec2:route-table', 'us-east-1');
      await runScan(system);
      await settled(system);

      expect(runs(system, RULE).at(-1)).toMatchObject({ violations: 1, unknown: 0 });
      expect(await openFindings(system, RULE)).toEqual([server.arn]);
    });

    it('the model reader lists live resources and names the slices never read', async () => {
      await running();
      const reader = () =>
        new DbModelReader(system.database.db, system.tenantId, system.config.inventory.regions);
      const regions = system.config.inventory.regions;
      expect(await reader().list('ec2:volume')).toEqual({
        type: 'ec2:volume',
        items: [],
        unread: regions,
      });
      expect((await reader().list('s3:bucket')).unread).toEqual(['global']);

      const kept = volume('vol-kept');
      const gone = volume('vol-gone');
      system.inventory.put(kept, gone, bucket('logs'));
      system.inventory.deny('ec2:volume', 'eu-west-1');
      await runScan(system);
      await deliverInOrder(system, deleted(gone, 2));

      const volumes = await reader().list('ec2:volume');
      expect(volumes.unread).toEqual(['eu-west-1']);
      expect(volumes.items).toEqual([
        {
          arn: kept.arn,
          type: 'ec2:volume',
          region: 'us-east-1',
          accountId: kept.accountId,
          id: 'vol-kept',
          version: 1,
          attributes: kept.attributes,
        },
      ]);
      expect((await reader().list('s3:bucket')).unread).toEqual([]);
      await expect(reader().list('made-up:type')).rejects.toThrow('not registered');
    });
  });

  describe('when checks are asked for', () => {
    it('an event asks for the checks that read its type, and only when it changed the model', async () => {
      await byHand();
      system.startWorkers();
      const vol = volume('vol-1', { version: 2 });
      const reading = (type: string) =>
        RULES.filter((rule) => rule.dependsOn.includes(type))
          .map((rule) => rule.id)
          .sort();
      const asked = async () => (await pendingRows(system)).map((row) => row.ruleId).sort();

      await deliverInOrder(system, created(vol, { eventId: 'first' }));
      expect(await asked()).toEqual(reading('ec2:volume'));
      expect((await pendingRows(system)).every((row) => row.cause === 'event:first')).toBe(true);

      // A duplicate (the same event id) and an older event (version 1) change
      // nothing and ask for nothing.
      await system.database.db.delete(pendingChecks);
      await deliverInOrder(
        system,
        created(vol, { eventId: 'first' }),
        updated(volume('vol-1', { version: 1 })),
      );
      expect(outcomes(system).slice(-2)).toEqual([
        'first ignored-duplicate',
        expect.stringContaining('ignored-older'),
      ]);
      expect(await asked()).toEqual([]);

      await deliverInOrder(system, deleted(vol, 3));
      expect(await asked()).toEqual(reading('ec2:volume'));

      await system.database.db.delete(pendingChecks);
      await deliverInOrder(system, created(instance('i-1', 'subnet-1')));
      expect(await asked()).toEqual(reading('ec2:instance'));
      expect(reading('ec2:instance').length).toBeGreaterThan(1);
    });

    it('a merge, a refetch and a 404 ask for checks too', async () => {
      await byHand();
      system.startWorkers();
      const asked = async () =>
        (await pendingRows(system)).map((row) => `${row.ruleId} ${row.cause}`).sort();
      const fresh = () => system.database.db.delete(pendingChecks);

      // A change-only event merged into the stored role, with no API call.
      const deploy = role('deploy');
      await deliverInOrder(system, created(deploy));
      await fresh();
      await deliverInOrder(
        system,
        policyAttached(deploy, policyArn('AdministratorAccess', true), 2, { eventId: 'attach' }),
      );
      expect(outcomes(system).at(-1)).toBe('attach merged');
      expect(await asked()).toEqual(['iam-role-admin event:attach']);

      // An event without the resource: the fetch returns it.
      const site = bucket('site');
      system.inventory.put(bump(site, PUBLIC));
      await fresh();
      await deliverInOrder(system, changed(site, 2, { eventId: 'policy' }));
      await fetchesSettled(system);
      expect(refetchResults(system).at(-1)).toBe('applied');
      expect(await asked()).toEqual(['s3-bucket-public event:policy']);

      // An event for something the simulator no longer has: the fetch returns 404.
      system.inventory.remove(site.arn);
      await fresh();
      await deliverInOrder(system, changed(site, 3, { eventId: 'gone' }));
      await fetchesSettled(system);
      expect(refetchResults(system).at(-1)).toBe('not-found');
      expect(await asked()).toEqual(['s3-bucket-public event:gone']);
    });

    it('an event that names another type than the stored one asks for the checks of both', async () => {
      await byHand();
      system.startWorkers();
      const site = bucket('site', { attributes: PUBLIC });
      // A delete that calls the bucket a volume leaves a tombstone typed as a volume.
      await deliverInOrder(system, { ...deleted(site, 1), resourceType: 'ec2:volume' });
      await system.database.db.delete(pendingChecks);

      await deliverInOrder(system, created(bump(site)));

      const asked = (await pendingRows(system)).map((row) => row.ruleId).sort();
      expect(asked).toEqual(['ebs-volume-unattached', 's3-bucket-public']);
    });

    it('a scan over several pages asks for each check once, when it ends', async () => {
      system = await createSystem({ RELAY_POLL_MS: '20', SCAN_PAGE_LIMIT: '5' });
      system.startWorkers();
      for (let i = 0; i < 23; i++)
        system.inventory.put(bucket(`site-${i}`, { attributes: PUBLIC }));
      const release = system.inventory.hold('iam:role|global');

      const scanId = await system.scans.start(system.tenantId, 'manual');
      await until(async () => (await sliceStatuses(system, scanId!)).succeeded === 33);
      // 23 buckets over 5 pages are stored, and nothing has been asked for yet.
      expect(await sliceRow(system, scanId!, 's3:bucket', 'global')).toMatchObject({
        pages: 5,
        resources: 23,
      });
      expect(await pendingRows(system)).toEqual([]);
      release();
      await until(async () => (await pendingRows(system)).length > 0);

      const asked = await pendingRows(system);
      expect(asked.map((row) => row.ruleId).sort()).toEqual(RULES.map((rule) => rule.id).sort());
      expect(asked.every((row) => row.cause === `scan:${scanId}`)).toBe(true);

      system.consumer.register();
      system.relay.start();
      await settled(system);
      for (const rule of RULES) expect(runs(system, rule.id), rule.id).toHaveLength(1);
      expect(runs(system, BUCKET_RULE)[0]).toMatchObject({ opened: 23, answered: 1 });
      expect(findingEvents(system)).toHaveLength(23);
    });

    it('an abandoned scan asks for every check too: its pages changed the model', async () => {
      await byHand();
      system.startWorkers();
      system.inventory.put(bucket('site', { attributes: PUBLIC }));
      system.inventory.hold('iam:role|global');
      const stuck = await system.scans.start(system.tenantId, 'manual');
      await until(async () => (await sliceStatuses(system, stuck!)).succeeded === 33);
      await system.database.db
        .update(scans)
        .set({ startedAt: sql`now() - interval '10 minutes'` })
        .where(eq(scans.id, stuck!));

      await system.scans.start(system.tenantId, 'schedule');

      const asked = (await pendingRows(system)).filter((row) => row.cause === `scan:${stuck}`);
      expect(asked.map((row) => row.ruleId).sort()).toEqual(RULES.map((rule) => rule.id).sort());
    });
  });

  describe('one run at a time, and no change missed', () => {
    it('two runs of the same check at once give one finding and one event', async () => {
      const check = scriptedRule('scripted');
      check.script.result = { violations: [{ arn: 'arn:test:one', details: {} }], unknown: [] };
      const held = gate(check.rule);
      await byHand([held.rule]);
      const other = system.build();
      await request(system, [held.rule]);

      held.hold();
      const first = system.engine.evaluate(system.tenantId, 'scripted');
      await until(() => held.entered === 1);
      // While the first run is between reading and writing, a second one is refused.
      expect(await other.engine.evaluate(system.tenantId, 'scripted')).toEqual({ outcome: 'busy' });
      held.release();

      expect(await first).toMatchObject({ outcome: 'ran', opened: 1, answered: 1 });
      expect(await other.engine.evaluate(system.tenantId, 'scripted')).toEqual({
        outcome: 'nothing-pending',
      });
      expect(await findingRows(system)).toHaveLength(1);
      expect(await outboxRows(system)).toHaveLength(1);
      // The lock was released: the next request runs.
      await request(system, [held.rule]);
      expect(await other.engine.evaluate(system.tenantId, 'scripted')).toMatchObject({
        outcome: 'ran',
        opened: 0,
      });
    });

    it('eight calls for the same check at once, on two workers, run it once', async () => {
      const check = scriptedRule('scripted');
      check.script.result = { violations: [{ arn: 'arn:test:one', details: {} }], unknown: [] };
      await byHand([check.rule]);
      const other = system.build();

      // Many rounds: a lock taken after the snapshot fails this only some of the time.
      for (let round = 0; round < 60; round++) {
        await request(system, [check.rule]);
        const results = await Promise.all(
          Array.from({ length: 8 }, (_, i) =>
            (i % 2 === 0 ? system : other).engine.evaluate(system.tenantId, 'scripted'),
          ),
        );
        expect(results.filter((result) => result.outcome === 'ran')).toHaveLength(1);
      }
      expect(await findingRows(system)).toHaveLength(1);
      expect(await outboxRows(system)).toHaveLength(1);
      expect(await pendingRows(system)).toEqual([]);
    });

    it('two different checks run at the same time', async () => {
      const a = gate(scriptedRule('check-a').rule);
      const b = gate(scriptedRule('check-b').rule);
      await byHand([a.rule, b.rule]);
      await request(system, [a.rule, b.rule]);
      a.hold();
      b.hold();

      const both = Promise.all([
        system.engine.evaluate(system.tenantId, 'check-a'),
        system.engine.evaluate(system.tenantId, 'check-b'),
      ]);
      // Both are inside their run at once.
      await until(() => a.entered === 1 && b.entered === 1);
      a.release();
      b.release();

      expect(await both).toMatchObject([{ outcome: 'ran' }, { outcome: 'ran' }]);
    });

    it('a run reads one snapshot: a change that commits half-way through is not half seen', async () => {
      const seen: number[][] = [];
      let hold: Promise<void> = Promise.resolve();
      let entered = 0;
      const twoReads: FindingRule = {
        id: 'two-reads',
        subject: 's3:bucket',
        dependsOn: ['s3:bucket'],
        async evaluate(model) {
          const first = await model.list('s3:bucket');
          entered += 1;
          await hold;
          const second = await model.list('s3:bucket');
          seen.push([first.items.length, second.items.length]);
          return { violations: [], unknown: [] };
        },
      };
      await byHand([twoReads]);
      system.startWorkers();
      await deliverInOrder(system, created(bucket('first')));
      let release: () => void = () => undefined;
      hold = new Promise<void>((resolve) => (release = resolve));

      const run = system.engine.evaluate(system.tenantId, 'two-reads');
      await until(() => entered === 1);
      await deliverInOrder(system, created(bucket('second')));
      release();
      await run;
      // The second bucket committed between the two reads. Both reads show one bucket.
      expect(seen).toEqual([[1, 1]]);

      // Its request was not answered by that run, so the next run sees both.
      expect(await system.engine.evaluate(system.tenantId, 'two-reads')).toMatchObject({
        outcome: 'ran',
        answered: 1,
      });
      expect(seen[1]).toEqual([2, 2]);
    });

    it('an event that commits during a run leads to another run, which sees it', async () => {
      const held = gate(s3BucketPublic);
      await running([held.rule]);
      held.hold();
      await deliverInOrder(system, created(bucket('first')));
      await until(() => held.entered === 1);

      // The run has read the model. Now a bucket becomes public.
      const site = bucket('site', { attributes: PUBLIC });
      await deliverInOrder(system, created(site));
      held.release();
      await settled(system);

      expect(runs(system)).toMatchObject([
        { opened: 0, answered: 1 },
        { opened: 1, answered: 1 },
      ]);
      expect(findingEvents(system)).toEqual([`finding.opened ${BUCKET_RULE} ${site.arn}`]);
    });

    it('ten changes during a run lead to exactly one more run, and no request is left', async () => {
      const held = gate(s3BucketPublic);
      await running([held.rule]);
      held.hold();
      await deliverInOrder(system, created(bucket('first')));
      await until(() => held.entered === 1);

      for (let i = 0; i < 10; i++) {
        await deliverInOrder(system, created(bucket(`site-${i}`, { attributes: PUBLIC })));
      }
      expect(await pendingRows(system)).toHaveLength(11);
      held.release();
      await settled(system);
      // Give a stray run the chance to show up.
      await new Promise((resolve) => setTimeout(resolve, 200));

      expect(runs(system)).toMatchObject([
        { opened: 0, answered: 1 },
        { opened: 10, answered: 10 },
      ]);
      expect(await pendingRows(system)).toEqual([]);
      expect(findingEvents(system)).toHaveLength(10);
    });

    it('a run that crashes keeps its requests, and the check runs again', async () => {
      const check = scriptedRule('scripted');
      check.script.result = { violations: [{ arn: 'arn:test:one', details: {} }], unknown: [] };
      check.script.failures = 1;
      await byHand([check.rule]);
      await request(system, [check.rule]);

      await expect(system.engine.evaluate(system.tenantId, 'scripted')).rejects.toThrow('crashed');
      expect(await pendingRows(system)).toHaveLength(1);
      expect(await findingRows(system)).toEqual([]);
      expect(await outboxRows(system)).toEqual([]);

      // The lock did not stay behind with the failed run.
      expect(await system.engine.evaluate(system.tenantId, 'scripted')).toMatchObject({
        outcome: 'ran',
        opened: 1,
      });
      expect(await pendingRows(system)).toEqual([]);
    });

    it('an evaluate job that crashes is tried again, after a pause', async () => {
      const check = scriptedRule('scripted');
      check.script.result = { violations: [{ arn: 'arn:test:one', details: {} }], unknown: [] };
      check.script.failures = 1;
      await running([check.rule]);

      const startedAt = Date.now();
      await request(system, [check.rule]);
      await settled(system);

      // Not at the relay's next pass 20 ms later: the queue waits a second first.
      expect(Date.now() - startedAt).toBeGreaterThan(900);
      expect(check.script.failures).toBe(0);
      expect(runs(system)).toMatchObject([{ opened: 1 }]);
      expect(findingEvents(system)).toEqual(['finding.opened scripted arn:test:one']);
    });

    it('Redis loses the evaluate job; the request is still there and the relay asks again', async () => {
      await byHand();
      await deliverBucketWithoutRunning();
      expect(await system.relay.tick()).toMatchObject({ woken: 1 });
      const queue = system.queues.queue(QUEUE_NAMES.evaluate);
      expect(await queue.getJobCountByTypes('waiting')).toBe(1);
      // The same request, asked for again while the job waits, adds no second job.
      await system.relay.tick();
      expect(await queue.getJobCountByTypes('waiting')).toBe(1);

      await queue.obliterate({ force: true });
      expect(await queue.getJobCountByTypes('waiting')).toBe(0);
      expect(await pendingRows(system)).toHaveLength(1);

      system.startWorkers();
      system.consumer.register();
      system.relay.start();
      await settled(system);
      expect(findingEvents(system)).toHaveLength(1);
    });

    it('requests for a check this worker does not know are kept while recent, then dropped with a warning', async () => {
      await byHand();
      await request(system, [scriptedRule('unknown-check').rule]);

      // Recent: it may be a check that a newer worker knows.
      expect(await system.engine.evaluate(system.tenantId, 'unknown-check')).toEqual({
        outcome: 'unknown-rule',
        dropped: 0,
      });
      expect(await pendingRows(system)).toHaveLength(1);

      await system.database.db
        .update(pendingChecks)
        .set({ requestedAt: sql`now() - interval '1 hour'` });
      expect(await system.engine.evaluate(system.tenantId, 'unknown-check')).toEqual({
        outcome: 'unknown-rule',
        dropped: 1,
      });
      expect(await pendingRows(system)).toEqual([]);
      expect(system.logger.of(LogEvent.EvaluationSkipped)).toContainEqual(
        expect.objectContaining({ level: 'warn', ruleId: 'unknown-check', dropped: 1 }),
      );
    });

    it('tenants do not share a lock, requests or findings', async () => {
      const check = scriptedRule('scripted');
      check.script.result = { violations: [{ arn: 'arn:test:one', details: {} }], unknown: [] };
      const held = gate(check.rule);
      await byHand([held.rule]);
      const pending = new PendingChecks([held.rule]);
      for (const tenant of ['tenant-a', 'tenant-b']) {
        await system.database.transaction((tx) => pending.requestAll(tx, tenant, 'test'));
      }

      held.hold();
      const a = system.engine.evaluate('tenant-a', 'scripted');
      const b = system.engine.evaluate('tenant-b', 'scripted');
      // Both are inside their run at once: one tenant's run does not lock out the other's.
      await until(() => held.entered === 2);
      held.release();

      expect(await Promise.all([a, b])).toMatchObject([
        { outcome: 'ran', opened: 1, answered: 1 },
        { outcome: 'ran', opened: 1, answered: 1 },
      ]);
      // A third tenant, after the others have committed: their open findings are not its own.
      await system.database.transaction((tx) => pending.requestAll(tx, 'tenant-c', 'test'));
      expect(await system.engine.evaluate('tenant-c', 'scripted')).toMatchObject({
        outcome: 'ran',
        opened: 1,
        answered: 1,
      });

      const rows = await system.database.db.select().from(findings);
      expect(rows.map((row) => row.tenantId).sort()).toEqual(['tenant-a', 'tenant-b', 'tenant-c']);
      expect((await outboxRows(system)).map((row) => row.tenantId).sort()).toEqual([
        'tenant-a',
        'tenant-b',
        'tenant-c',
      ]);
    });

    it('a database connection that drops in the middle of a run fails that run and nothing else', async () => {
      const check = scriptedRule('scripted');
      check.script.result = { violations: [{ arn: 'arn:test:one', details: {} }], unknown: [] };
      const held = gate(check.rule);
      await byHand([held.rule]);
      await request(system, [held.rule]);

      held.hold();
      const run = system.engine.evaluate(system.tenantId, 'scripted');
      const failed = run.then(
        () => null,
        (error: unknown) => error,
      );
      await until(() => held.entered === 1);
      // Postgres closes the connection that holds the run's lock.
      await system.database.db.execute(sql`
        select pg_terminate_backend(pid) from pg_locks
        where locktype = 'advisory' and classid = 1 and pid <> pg_backend_pid()
      `);
      held.release();

      // The run fails. An `error` event without a listener would have ended the process instead.
      expect(await failed).toBeInstanceOf(Error);
      expect(await findingRows(system)).toEqual([]);
      expect(await pendingRows(system)).toHaveLength(1);
      // The lock went with the connection, and the pool gives out a working one.
      expect(await system.engine.evaluate(system.tenantId, 'scripted')).toMatchObject({
        outcome: 'ran',
        opened: 1,
      });
    });

    /** Applies one public bucket through the writer with no worker running. */
    async function deliverBucketWithoutRunning(): Promise<void> {
      const site = bucket('site', { attributes: PUBLIC });
      await system.events.handle({
        id: 'by-hand',
        name: 'event.received',
        data: {
          tenantId: system.tenantId,
          event: created(site),
          receivedAt: new Date().toISOString(),
        },
        attempt: 1,
        maxAttempts: 1,
      });
    }
  });

  describe('publishing once', () => {
    const many = (count: number) =>
      Array.from({ length: count }, (_, i) => ({
        arn: `arn:test:${String(i).padStart(4, '0')}`,
        details: {},
      }));

    it('a finding committed by a worker that died before any relay pass is published once by the next worker', async () => {
      const check = scriptedRule('scripted');
      check.script.result = { violations: many(1), unknown: [] };
      await byHand([check.rule]);
      await request(system, [check.rule]);
      // The run commits its finding and outbox row, and the process dies before any relay pass.
      await system.engine.evaluate(system.tenantId, 'scripted');
      expect(await outboxRows(system)).toMatchObject([
        { topic: 'finding.opened', publishedAt: null },
      ]);

      // Another worker starts.
      const restarted = system.build();
      restarted.consumer.register();
      expect(await restarted.relay.tick()).toMatchObject({ published: 1 });
      expect(await restarted.relay.tick()).toMatchObject({ published: 0 });
      await settledByHand();

      expect(findingEvents(system)).toEqual(['finding.opened scripted arn:test:0000']);
    });

    it('a crash after publishing and before marking; the second publish is dropped', async () => {
      const check = scriptedRule('scripted');
      check.script.result = { violations: many(1), unknown: [] };
      await byHand([check.rule]);
      await request(system, [check.rule]);
      await system.engine.evaluate(system.tenantId, 'scripted');
      const [row] = await outboxRows(system);
      // What a relay does before it dies: the job is added, the row is not marked.
      await system.queues.add(
        QUEUE_NAMES.findingEvents,
        'finding.opened',
        {
          ...(row!.payload as {
            findingId: string;
            ruleId: string;
            arn: string;
            occurredAt: string;
          }),
          type: 'finding.opened',
          details: {},
          outboxId: String(row!.id),
          tenantId: system.tenantId,
        },
        { jobId: outboxJobId(row!.id) },
      );
      system.consumer.register();
      await until(() => findingEvents(system).length === 1);

      // The next relay finds the row unpublished and publishes it again.
      expect(await system.relay.tick()).toMatchObject({ published: 1 });
      await settledByHand();
      await new Promise((resolve) => setTimeout(resolve, 200));

      expect(findingEvents(system)).toHaveLength(1);
      expect((await outboxRows(system))[0]?.publishedAt).not.toBeNull();
    });

    it('two relays at once publish every row once, in outbox order', async () => {
      const check = scriptedRule('scripted');
      check.script.result = { violations: many(250), unknown: [] };
      await byHand([check.rule]);
      const other = system.build();
      await request(system, [check.rule]);
      await system.engine.evaluate(system.tenantId, 'scripted');
      // Then every finding resolves: 250 more rows, each after its `opened`.
      check.script.result = { violations: [], unknown: [] };
      await request(system, [check.rule]);
      await system.engine.evaluate(system.tenantId, 'scripted');

      const passes = await Promise.all([
        system.relay.tick(),
        other.relay.tick(),
        system.relay.tick(),
        other.relay.tick(),
      ]);
      await system.relay.tick();
      expect(passes.reduce((sum, pass) => sum + pass.published, 0)).toBe(500);

      system.consumer.register();
      await settledByHand();
      const consumed = system.logger.lines
        .filter((line) => typeof line.outboxId === 'string')
        .map((line) => Number(line.outboxId));
      const stored = (await outboxRows(system)).map((row) => row.id);
      expect(consumed).toEqual(stored);
      expect(new Set(consumed).size).toBe(500);
    });

    it('rows are published lowest id first, whatever order the table returns them in', async () => {
      await byHand();
      const event = (id: number) => ({
        tenantId: system.tenantId,
        id,
        topic: 'finding.opened',
        payload: {
          type: 'finding.opened',
          findingId: `f-${id}`,
          ruleId: 'scripted',
          arn: `arn:test:${id}`,
          occurredAt: new Date().toISOString(),
          details: {},
        },
      });
      // Written highest id first, so the table's own order is the wrong one.
      for (const id of [50, 40, 30, 20, 10])
        await system.database.db.insert(outbox).values(event(id));

      expect(await system.relay.tick()).toMatchObject({ published: 5 });
      system.consumer.register();
      await settledByHand();

      expect(system.logger.of(LogEvent.FindingOpened).map((line) => line.outboxId)).toEqual([
        '10',
        '20',
        '30',
        '40',
        '50',
      ]);
    });

    it('a row with a topic no route knows is left alone and does not block the others', async () => {
      const check = scriptedRule('scripted');
      check.script.result = { violations: many(1), unknown: [] };
      await byHand([check.rule]);
      await system.database.db
        .insert(outbox)
        .values({ tenantId: system.tenantId, topic: 'audit.recorded', payload: {} });
      await request(system, [check.rule]);
      await system.engine.evaluate(system.tenantId, 'scripted');

      expect(await system.relay.tick()).toMatchObject({ published: 1 });

      expect(
        (await outboxRows(system)).map((row) => [row.topic, row.publishedAt !== null]),
      ).toEqual([
        ['audit.recorded', false],
        ['finding.opened', true],
      ]);
    });

    it('a change in details refreshes the finding and publishes nothing', async () => {
      const check = scriptedRule('scripted');
      check.script.result = {
        violations: [{ arn: 'arn:test:one', details: { usedBy: [] } }],
        unknown: [],
      };
      await byHand([check.rule]);
      await request(system, [check.rule]);
      await system.engine.evaluate(system.tenantId, 'scripted');

      check.script.result = {
        violations: [{ arn: 'arn:test:one', details: { usedBy: ['i-1'] } }],
        unknown: [],
      };
      await request(system, [check.rule]);
      const second = await system.engine.evaluate(system.tenantId, 'scripted');

      expect(second).toMatchObject({ outcome: 'ran', opened: 0, resolved: 0, refreshed: 1 });
      expect(await findingRows(system)).toMatchObject([
        { status: 'open', details: { usedBy: ['i-1'] } },
      ]);
      expect(await outboxRows(system)).toHaveLength(1);
    });

    /** Waits for the consumer to work through what the relay published by hand. */
    async function settledByHand(): Promise<void> {
      await until(
        () => queueIdle(system, QUEUE_NAMES.findingEvents),
        15_000,
        'the consumer to finish',
      );
    }
  });
});
