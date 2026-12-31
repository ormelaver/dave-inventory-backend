import { isNull, sql } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { outbox } from '../../src/platform/db/schema.ts';
import { LogEvent } from '../../src/platform/logging/log-events.ts';
import { QUEUE_NAMES } from '../../src/platform/queue/queues.ts';
import { runScan } from './support/db.ts';
import { created, deleted, deliverInOrder, updated } from './support/events.ts';
import { findingEvents } from './support/findings.ts';
import {
  NO_BLOCK,
  PUBLIC_READ,
  bucket,
  bucketPolicy,
  bump,
  instance,
  subnet,
  volume,
  vpc,
} from './support/fixtures.ts';
import { type TestSystem, createSystem, queueIdle } from './support/harness.ts';
import { until } from './support/until.ts';

/**
 * The graph copy, with real Postgres, Redis and BullMQ
 * workers and a graph kept in memory. The Cypher itself is tested against
 * a real Neo4j in `neo4j.test.ts`.
 */
describe('graph copy', () => {
  let system: TestSystem;

  async function running(env: Record<string, string> = {}): Promise<TestSystem> {
    system = await createSystem({ RELAY_POLL_MS: '20', ...env });
    system.startWorkers();
    system.consumer.register();
    system.relay.start();
    return system;
  }

  afterEach(async () => {
    await system?.close();
  });

  /** Every `model.changed` row published and every `graph-sync` job done. */
  async function copied(): Promise<void> {
    await until(
      async () => {
        const unpublished = await system.database.db
          .select({ id: outbox.id })
          .from(outbox)
          .where(isNull(outbox.publishedAt));
        if (unpublished.length > 0) return false;
        return queueIdle(system, QUEUE_NAMES.graphSync);
      },
      15_000,
      'the graph copy to catch up',
    );
  }

  /** What Postgres holds, counted the way the graph counts. */
  async function inPostgres() {
    const found = await system.database.db.execute<{
      resources: number;
      stubs: number;
      relationships: number;
      versions: number;
    }>(sql`
      select
        (select count(*)::int from resources where deleted_at is null) as resources,
        (select count(distinct e.dst_arn)::int from resource_edges e where not exists (
           select 1 from resources r where r.arn = e.dst_arn and r.deleted_at is null)) as stubs,
        (select count(*)::int from resource_edges) as relationships,
        (select coalesce(sum(version), 0)::int from resources where deleted_at is null) as versions
    `);
    return found.rows[0];
  }

  const node = (arn: string) => system.graph.get(system.tenantId, arn);

  it('after a scan the graph holds every live resource and relationship', async () => {
    await running();
    const net = vpc('vpc-1');
    const sub = subnet('subnet-1', 'vpc-1');
    const web = instance('i-1', 'subnet-1', { tags: { Name: 'web' } });
    // Its subnet is not in the account we can read.
    const lost = instance('i-2', 'subnet-unknown');
    system.inventory.put(net, sub, web, lost, volume('vol-1'));
    await runScan(system);
    await copied();

    expect(await system.graph.counts(system.tenantId)).toEqual(await inPostgres());
    expect((await inPostgres())?.resources).toBe(5);
    expect((await inPostgres())?.stubs).toBeGreaterThanOrEqual(1);
    expect(node(web.arn)).toMatchObject({
      type: 'ec2:instance',
      region: 'us-east-1',
      version: 1,
      tags: { Name: 'web' },
      attributes: { SubnetId: 'subnet-1' },
    });
    expect(node(web.arn)?.edges).toContainEqual({ kind: 'in-subnet', dstArn: sub.arn });
  });

  it('a second scan that finds nothing new writes nothing to the graph', async () => {
    await running();
    system.inventory.put(vpc('vpc-1'), subnet('subnet-1', 'vpc-1'));
    await runScan(system);
    await copied();
    const rowsBefore = (await system.database.db.select({ id: outbox.id }).from(outbox)).length;
    await runScan(system);
    await copied();
    expect((await system.database.db.select({ id: outbox.id }).from(outbox)).length).toBe(
      rowsBefore,
    );
  });

  it('an event that changes a resource updates its node, and a delete event removes it', async () => {
    await running();
    const disk = volume('vol-1');
    await deliverInOrder(system, created(disk));
    await copied();
    expect(node(disk.arn)).toMatchObject({ version: 1, attributes: { State: 'available' } });

    await deliverInOrder(system, updated(bump(disk, { State: 'in-use' })));
    await copied();
    expect(node(disk.arn)).toMatchObject({ version: 2, attributes: { State: 'in-use' } });

    await deliverInOrder(system, deleted(disk, 3));
    await copied();
    expect(node(disk.arn)).toBeUndefined();
    expect(await system.graph.counts(system.tenantId)).toEqual(await inPostgres());
  });

  it('a resource a scan no longer lists leaves the graph', async () => {
    await running();
    const kept = volume('vol-kept');
    const gone = volume('vol-gone');
    system.inventory.put(kept, gone);
    await runScan(system);
    await copied();
    expect(node(gone.arn)).toBeDefined();

    system.inventory.remove(gone.arn);
    const scan = await runScan(system);
    expect(scan.deletions).toBe(1);
    await copied();
    expect(node(gone.arn)).toBeUndefined();
    expect(node(kept.arn)).toBeDefined();
  });

  it('a job copies what Postgres holds now, whatever it was queued for', async () => {
    await running();
    const disk = volume('vol-1');
    await deliverInOrder(system, created(disk), deleted(disk, 2));
    await copied();

    // A late copy of the first job, and one for an ARN nobody knows.
    const result = await system.graphSync.sync(system.tenantId, [disk.arn, 'arn:aws:s3:::never']);
    expect(result).toEqual({ written: 0, removed: 2 });
    expect(node(disk.arn)).toBeUndefined();
    expect(await system.graphSync.sync(system.tenantId, [])).toEqual({ written: 0, removed: 0 });
  });

  it('two copies of one resource at once: the older read is never written after the newer', async () => {
    await running();
    const disk = volume('vol-1');
    await deliverInOrder(system, created(disk));
    await copied();

    // Hold the next write to the graph back.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let writes = 0;
    system.graph.beforeApply = async () => {
      if (writes++ === 0) await gate;
    };
    const other = system.build(); // a second worker process, handlers not started
    const older = system.graphSync.sync(system.tenantId, [disk.arn]); // reads version 1, then waits
    await until(() => writes === 1, 5000, 'the first copy to reach the graph');

    // Version 2 is stored and its own job is copied meanwhile.
    await deliverInOrder(system, updated(bump(disk, { State: 'in-use' })));
    const newer = other.graphSync.sync(system.tenantId, [disk.arn]);
    await new Promise((resolve) => setTimeout(resolve, 200));
    release();
    await Promise.all([older, newer]);
    await copied();

    expect(node(disk.arn)).toMatchObject({ version: 2 });
  });

  it('while the graph is down everything else works, and the copy catches up when it is back', async () => {
    await running();
    system.graph.failing = true;
    const site = bucket('site', { attributes: { Policy: bucketPolicy(PUBLIC_READ), ...NO_BLOCK } });
    await deliverInOrder(system, created(site));

    // The event was applied, the check ran and the consumer got the finding.
    await until(() => findingEvents(system).length === 1, 10_000, 'the finding to be published');
    expect(findingEvents(system)).toEqual([`finding.opened s3-bucket-public ${site.arn}`]);
    // The graph job failed and is waiting for its next try.
    await until(
      () =>
        system.logger.of(LogEvent.JobRetrying).some((line) => line.queue === QUEUE_NAMES.graphSync),
      10_000,
      'the graph job to fail once',
    );
    expect(node(site.arn)).toBeUndefined();
    expect(system.logger.of(LogEvent.JobFailed)).toEqual([]);

    system.graph.failing = false;
    await until(() => node(site.arn) !== undefined, 15_000, 'the retry to copy the bucket');
    expect(await system.graph.counts(system.tenantId)).toEqual(await inPostgres());
  }, 30_000);
});
