import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { allSlices } from '../../src/modules/resource-types/index.ts';
import {
  compose,
  deliver,
  inParallel,
  listFromSimulator,
  logs,
  pool,
  query,
  sh,
  shuffled,
  sleep,
  until,
} from './support.ts';

/**
 * The whole system, end to end: the compose stack with
 * three workers against the real simulator, from an empty database, through
 * the simulator's full timeline. It takes about 13 minutes, most of it
 * waiting for the timeline. Run it with `npm run test:e2e`.
 *
 * It resets the stack: everything stored is deleted first.
 *
 * It runs with `SCAN_DELETE_MODE=slice`. The simulator denies one slice in
 * most scans, so in the default mode few scans may delete, and the model
 * would not match the simulator after a deletion that sent no event.
 * The default mode has its own tests (integration, and `scripts/verify.sh`).
 * The stack is left running in `slice` mode; `docker compose up -d` puts it
 * back.
 */

const RUN = Date.now().toString(36);
const WORKERS = 3;
const REGIONS = ['us-east-1', 'eu-west-1', 'ap-southeast-2'];
/**
 * A region no scan lists, so the made-up resources below are never swept
 * and never collide with the simulator's.
 */
const OUTSIDE = 'eu-central-1';
const ACCOUNT = '000000000000';
const MODE = { SCAN_DELETE_MODE: 'slice' };

let resetAt: Date;

function resource(type: string, arn: string, id: string, version: number, attributes: object) {
  return {
    arn,
    id,
    type,
    region: OUTSIDE,
    accountId: ACCOUNT,
    tags: { Name: id },
    version,
    lastModified: new Date().toISOString(),
    attributes,
  };
}

function event(
  type: string,
  subject: { arn: string; type: string },
  version: number,
  extra: object = {},
) {
  return {
    eventId: `evt_e2e_${RUN}_${subject.arn.split('/').pop()}_v${version}`,
    type,
    occurredAt: new Date().toISOString(),
    arn: subject.arn,
    resourceType: subject.type,
    region: OUTSIDE,
    accountId: ACCOUNT,
    version,
    ...extra,
  };
}

/** True when no check is waiting and no finding event is unpublished. */
async function settled(): Promise<boolean> {
  const [row] = await query<{ waiting: string }>(
    `select (select count(*) from pending_checks) + (select count(*) from outbox where published_at is null) as waiting`,
  );
  return row?.waiting === '0';
}

/** The worker's outcome lines for events of this run whose id contains `part`. */
async function outcomes(part: string) {
  const lines = await logs('worker', resetAt);
  return lines.filter(
    (line) =>
      typeof line.outcome === 'string' &&
      typeof line.event === 'string' &&
      line.event.startsWith('event.') &&
      String(line.eventId).startsWith(`evt_e2e_${RUN}_${part}`),
  );
}

beforeAll(async () => {
  // The images of the code as it is now.
  await compose(['build', '--quiet']);
  resetAt = new Date();
  await sh('./scripts/reset.sh', ['--scale', `worker=${WORKERS}`], MODE);
}, 300_000);

afterAll(async () => {
  await pool.end();
});

describe('from an empty database, with three workers', () => {
  it('the first scan ends with every slice decided, and all three workers took part', async () => {
    const scan = await until('the first scan to end', 120_000, async () => {
      const rows = await query<{ id: string; status: string; slices_total: number }>(
        `select id, status, slices_total from scans where status <> 'running' order by started_at limit 1`,
      );
      return rows[0];
    });
    expect(scan.slices_total).toBe(allSlices(REGIONS).length);
    const slices = await query<{ status: string; count: string }>(
      `select status, count(*) from scan_slices where scan_id = $1 group by status`,
      [scan.id],
    );
    for (const slice of slices) expect(['succeeded', 'denied', 'failed']).toContain(slice.status);

    // Each worker counts the slices it read in full: 34 in this scan,
    // shared between the three.
    for (let index = 1; index <= WORKERS; index += 1) {
      const metrics = await compose([
        'exec',
        '-T',
        '--index',
        String(index),
        'worker',
        'wget',
        '-qO-',
        'localhost:3001/metrics',
      ]);
      const sample = metrics
        .split('\n')
        .find((line) => line.startsWith('dave_scan_slices_total{status="succeeded"'));
      expect(Number(sample?.split(' ').pop() ?? 0), `worker ${index}`).toBeGreaterThan(0);
    }
  }, 180_000);

  it('a burst of 320 deliveries, shuffled and each sent twice: all answered in time, every resource ends at its last version', async () => {
    const GROUPS = 25;
    const LAST = 6;
    const deliveries: object[] = [];
    const groups = Array.from({ length: GROUPS }, (_, i) => {
      const id = `sg-e2e${RUN}${String(i).padStart(2, '0')}`;
      return {
        id,
        arn: `arn:aws:ec2:${OUTSIDE}:${ACCOUNT}:security-group/${id}`,
        type: 'ec2:security-group',
        deleted: i < 10,
      };
    });
    for (const group of groups) {
      for (let version = 1; version <= LAST; version++) {
        const body = resource(group.type, group.arn, group.id, version, {
          GroupId: group.id,
          Rules: version,
        });
        const delivery = event('resource.updated', group, version, { resource: body });
        deliveries.push(delivery, delivery);
      }
      if (group.deleted) {
        const delivery = event('resource.deleted', group, LAST + 1);
        deliveries.push(delivery, delivery);
      }
    }
    expect(deliveries).toHaveLength(320);

    const answers = await inParallel(shuffled(deliveries, 42), 25, (delivery) =>
      deliver(delivery as Record<string, unknown>),
    );
    expect(answers.filter((answer) => answer.status !== 202)).toEqual([]);
    // The simulator gives up on a delivery after 2 seconds.
    expect(Math.max(...answers.map((answer) => answer.ms))).toBeLessThan(2000);

    // One outcome line per delivery, whatever the order they were handled in.
    const lines = await until('an outcome for every delivery', 60_000, async () => {
      const found = await outcomes('sg-');
      return found.length >= deliveries.length && found;
    });
    expect(lines).toHaveLength(deliveries.length);
    expect(lines.filter((line) => line.outcome === 'refetch')).toEqual([]);

    const rows = await query<{ arn: string; version: number; deleted_reason: string | null }>(
      `select arn, version, deleted_reason from resources where arn = any($1)`,
      [groups.map((group) => group.arn)],
    );
    expect(rows).toHaveLength(GROUPS);
    for (const group of groups) {
      const row = rows.find((candidate) => candidate.arn === group.arn);
      expect(row, group.arn).toMatchObject(
        group.deleted
          ? { version: LAST + 1, deleted_reason: 'event' }
          : { version: LAST, deleted_reason: null },
      );
    }
  }, 120_000);

  it('findings under shuffled and repeated events: each is opened once and resolved at most once', async () => {
    const VOLUMES = 12;
    const volumes = Array.from({ length: VOLUMES }, (_, i) => {
      const id = `vol-e2e${RUN}${String(i).padStart(2, '0')}`;
      return {
        id,
        arn: `arn:aws:ec2:${OUTSIDE}:${ACCOUNT}:volume/${id}`,
        type: 'ec2:volume',
        index: i,
      };
    });
    const update = (volume: (typeof volumes)[number], version: number, attached: boolean) =>
      event('resource.updated', volume, version, {
        resource: resource(volume.type, volume.arn, volume.id, version, {
          VolumeId: volume.id,
          State: attached ? 'in-use' : 'available',
          Attachments: attached ? [{ InstanceId: 'i-e2e', State: 'attached' }] : [],
        }),
      });

    // Round 1: every volume appears, attached to nothing.
    const first = volumes.flatMap((volume) => [update(volume, 1, false), update(volume, 1, false)]);
    expect((await inParallel(shuffled(first, 7), 12, deliver)).map((a) => a.status)).toEqual(
      first.map(() => 202),
    );
    await until('a finding for every volume', 60_000, async () => {
      const [row] = await query<{ open: string }>(
        `select count(*) as open from findings where status = 'open' and resource_arn = any($1)`,
        [volumes.map((volume) => volume.arn)],
      );
      return row?.open === String(VOLUMES) && (await settled());
    });

    // Round 2: attached (v2), detached (v3), attached (v4), then a different
    // ending for each third: detached again, left attached, or deleted.
    const ending = (index: number) => (['unattached', 'attached', 'deleted'] as const)[index % 3]!;
    const second = volumes.flatMap((volume) => {
      const list = [update(volume, 2, true), update(volume, 3, false), update(volume, 4, true)];
      if (ending(volume.index) === 'unattached') list.push(update(volume, 5, false));
      if (ending(volume.index) === 'deleted') list.push(event('resource.deleted', volume, 5));
      return list.flatMap((delivery) => [delivery, delivery]);
    });
    expect((await inParallel(shuffled(second, 11), 12, deliver)).map((a) => a.status)).toEqual(
      second.map(() => 202),
    );
    await until('every delivery handled and every check run', 90_000, async () => {
      const handled = await outcomes('vol-');
      return handled.length >= first.length + second.length && (await settled());
    });

    const findings = await query<{ id: string; resource_arn: string; status: string }>(
      `select id, resource_arn, status from findings where resource_arn = any($1)`,
      [volumes.map((volume) => volume.arn)],
    );
    for (const volume of volumes) {
      const open = findings.filter(
        (row) => row.resource_arn === volume.arn && row.status === 'open',
      );
      expect(open, `${volume.id} ends ${ending(volume.index)}`).toHaveLength(
        ending(volume.index) === 'unattached' ? 1 : 0,
      );
    }
    await expectEachFindingLoggedOnce(findings);
  }, 240_000);
});

describe("after the simulator's whole timeline", () => {
  it('the model equals what the simulator lists, and every finding was opened once and resolved at most once', async () => {
    // The simulator logs each step of its timeline as `step n of m`.
    await until("the simulator's last step", 900_000, async () => {
      const out = await compose([
        'logs',
        '--no-log-prefix',
        '--since',
        resetAt.toISOString(),
        'inventory-sim',
      ]);
      return out.split('\n').some((text) => {
        try {
          const line = JSON.parse(text) as { step?: number; of?: number };
          return line.step !== undefined && line.step === line.of;
        } catch {
          return false;
        }
      });
    });
    await sleep(3000); // the last step's events
    // The database's clock, because `started_at` below is written with it.
    const [clock] = await query<{ now: Date }>(`select now() as now`);
    const timelineEnded = clock!.now;

    const scan = await until(
      'a scan that started after the last step to end',
      300_000,
      async () => {
        const rows = await query<{ id: string; status: string }>(
          `select id, status from scans where started_at > $1 and status <> 'running' order by started_at limit 1`,
          [timelineEnded],
        );
        return rows[0];
      },
    );
    await until('every check to run', 60_000, settled);

    // 1. The model against the simulator, slice by slice.
    const readByScan = new Set(
      (
        await query<{ type: string; region: string }>(
          `select type, region from scan_slices where scan_id = $1 and status = 'succeeded'`,
          [scan.id],
        )
      ).map((slice) => `${slice.type}|${slice.region}`),
    );
    let compared = 0;
    const skipped: string[] = [];
    for (const slice of allSlices(REGIONS)) {
      const key = `${slice.type}|${slice.region}`;
      const truth = readByScan.has(key) ? await listFromSimulator(slice.type, slice.region) : null;
      if (!truth) {
        skipped.push(key); // denied for the scan, or for us
        continue;
      }
      const stored = await query<{ arn: string; version: number }>(
        `select arn, version from resources where type = $1 and slice_region = $2 and deleted_at is null`,
        [slice.type, slice.region],
      );
      expect(Object.fromEntries(stored.map((row) => [row.arn, row.version])), key).toEqual(
        Object.fromEntries(truth),
      );
      compared += 1;
    }
    expect(compared).toBeGreaterThanOrEqual(allSlices(REGIONS).length - 2);

    // 2. Findings: the database against what the consumer logged.
    const findings = await query<{ id: string; resource_arn: string; status: string }>(
      `select id, resource_arn, status from findings`,
    );
    expect(findings.length).toBeGreaterThan(0);
    await expectEachFindingLoggedOnce(findings);
    const doubles = await query(
      `select rule_id, resource_arn from findings where status = 'open' group by 1, 2 having count(*) > 1`,
    );
    expect(doubles).toEqual([]);

    // 3. Nothing was lost or left over on the way.
    // The receiver first: an event that arrives between the two reads then
    // shows up as handled twice, never as lost.
    const receiverLines = await logs('receiver', resetAt);
    await sleep(2000);
    const workerLines = await logs('worker', resetAt);
    const received = receiverLines.filter((line) => line.event === 'webhook.received');
    // The simulator's own events got in. Without this, scans alone would
    // make the model match and a broken webhook would go unnoticed.
    expect(
      received.filter((line) => !String(line.eventId).startsWith('evt_e2e_')).length,
    ).toBeGreaterThan(0);
    expect(receiverLines.filter((line) => line.event === 'webhook.rejected')).toEqual([]);
    const handled = new Set(
      workerLines.filter((line) => typeof line.outcome === 'string').map((line) => line.eventId),
    );
    expect(
      received.filter((line) => !handled.has(line.eventId)).map((line) => line.eventId),
    ).toEqual([]);
    expect(workerLines.filter((line) => line.event === 'job.failed')).toEqual([]);
    expect(await query(`select id from scans where status = 'abandoned'`)).toEqual([]);

    // 4. The graph copy caught up: same counts and same versions as Postgres.
    const graph = await until('the graph to equal Postgres', 60_000, async () => {
      const out = await compose([
        'exec',
        '-T',
        'worker',
        'node',
        'dist/apps/cli.js',
        'graph:counts',
      ]).catch((error: unknown) => String(error));
      return out.split('\n').includes('equal') && out;
    });

    const summary = await query(
      `select rule_id, status, count(*)::int as findings from findings group by 1, 2 order by 1, 2`,
    );
    const scans = await query(
      `select status, count(*)::int as scans, sum(deletions)::int as deletions from scans group by 1`,
    );
    console.log(
      JSON.stringify(
        {
          comparedSlices: compared,
          skipped,
          deliveries: received.length,
          summary,
          scans,
          graph: graph.split('\n').slice(0, 2),
        },
        null,
        1,
      ),
    );
  }, 1_500_000);
});

/** Every finding has one `finding.opened` line; a resolved one has one `finding.resolved` line, an open one none. */
async function expectEachFindingLoggedOnce(
  findings: { id: string; status: string }[],
): Promise<void> {
  const count = (lines: Record<string, unknown>[], event: string, id: string) =>
    lines.filter((line) => line.event === event && line.findingId === id).length;
  // The consumer may be a moment behind the database.
  const lines = await until('the consumer to log every finding event', 30_000, async () => {
    const found = await logs('findings-consumer', resetAt);
    const complete = findings.every(
      (finding) =>
        count(found, 'finding.opened', finding.id) >= 1 &&
        (finding.status !== 'resolved' || count(found, 'finding.resolved', finding.id) >= 1),
    );
    return complete && found;
  });
  const wrong = findings
    .map((finding) => ({
      ...finding,
      opened: count(lines, 'finding.opened', finding.id),
      resolved: count(lines, 'finding.resolved', finding.id),
    }))
    .filter(
      (finding) =>
        finding.opened !== 1 || finding.resolved !== (finding.status === 'resolved' ? 1 : 0),
    );
  expect(wrong).toEqual([]);
}
