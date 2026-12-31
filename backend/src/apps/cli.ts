import { sql } from 'drizzle-orm';
import { loadConfig } from '../config/config.ts';
import { Neo4jGraphStore } from '../modules/graph/neo4j-graph.store.ts';
import { Database } from '../platform/db/database.ts';
import { TABLE_NAMES } from '../platform/db/schema.ts';
import { DeadLetters } from '../platform/dead-letters/dead-letters.ts';
import { LogEvent } from '../platform/logging/log-events.ts';
import { createLogger } from '../platform/logging/logger.ts';
import { Metrics } from '../platform/metrics/metrics.ts';
import { BullJobQueue } from '../platform/queue/bullmq.job-queue.ts';
import { QUEUE_NAMES, type ScanStartJob } from '../platform/queue/queues.ts';
import { RedisConnections } from '../platform/queue/redis.ts';
import { withTimeout } from '../platform/with-timeout.ts';

/**
 * Maintenance commands, run inside a backend container:
 *
 *   docker compose exec worker node dist/apps/cli.js scan
 *
 * scan       Asks for a full scan now. A worker picks the request up. If a
 *            scan is already running the request is skipped, as for a
 *            scheduled one.
 * schedule   Prints the repeating scan schedule the workers registered:
 *            how often, and when the next one is due.
 * reset      Deletes everything the backend stored: the graph in Neo4j,
 *            every queue in Redis and every table's rows in Postgres. It
 *            refuses while workers or the consumer are running;
 *            `scripts/reset.sh` stops them first.
 * graph:rebuild
 *            Empties this tenant's graph and queues every live resource
 *            to be copied again. A worker does the copying.
 * dead:list  Prints the newest 50 jobs that failed on their last try.
 * dead:requeue <id>
 *            Puts one of them back on its queue, to be tried again.
 * graph:counts
 *            Prints how many resources, stand-in nodes and relationships
 *            Postgres holds and how many the graph holds, and the sum of
 *            all versions on each side. They are equal once the
 *            `graph-sync` queue is empty, unless a job failed for good
 *            (then run graph:rebuild). Exits 2 when they differ.
 */
const USAGE =
  'usage: node dist/apps/cli.js scan | schedule | reset | graph:rebuild | graph:counts | ' +
  'dead:list | dead:requeue <id>';
const TIMEOUT_MS = 30_000;
/** ARNs per `graph-sync` job queued by `graph:rebuild`. */
const REBUILD_BATCH = 200;

const config = loadConfig();
let redis: RedisConnections | undefined;
/** Connects on first use, so a usage error does not open a connection. */
function queue(): BullJobQueue {
  redis ??= new RedisConnections(config.redisUrl, { failFast: false });
  return new BullJobQueue(redis, config);
}
/** Runs `work` with a Postgres pool and closes the pool afterwards. */
async function withDatabase<T>(work: (database: Database) => Promise<T>): Promise<T> {
  const database = new Database(config.databaseUrl);
  try {
    return await work(database);
  } finally {
    await database.onApplicationShutdown();
  }
}
const deadLetters = (database: Database) =>
  new DeadLetters(database, queue(), createLogger('cli', config), new Metrics('cli'));

const commands: Record<string, () => Promise<void>> = {
  async scan() {
    await queue().add(QUEUE_NAMES.scanControl, 'scan.start', {
      tenantId: config.tenantId,
      trigger: 'manual',
    });
    console.log(`scan requested for tenant "${config.tenantId}"`);
  },

  async schedule() {
    const schedules = await queue().queue(QUEUE_NAMES.scanControl).getJobSchedulers();
    if (schedules.length === 0) {
      console.log('no schedule is registered (a worker registers it when it starts)');
      return;
    }
    for (const schedule of schedules) {
      // BullMQ moves `next` forward each time the schedule fires, so a time
      // in the future means the schedule is alive.
      const seconds = schedule.next ? Math.round((schedule.next - Date.now()) / 1000) : null;
      const data = schedule.template?.data as ScanStartJob | undefined;
      const tenant = data?.tenantId ?? 'unknown';
      console.log(
        `${schedule.name} for tenant "${tenant}" every ${(schedule.every ?? 0) / 1000} s, ` +
          (seconds === null ? 'next run unknown' : `next in ${seconds} s`),
      );
    }
  },

  async reset() {
    const queues = queue();
    // A running worker would write again right after, and its scan schedule
    // is only registered when it boots, so scans would stop for good.
    const running = (
      await Promise.all(Object.values(QUEUE_NAMES).map((name) => queues.queue(name).getWorkers()))
    ).flat();
    if (running.length > 0 && !process.argv.includes('--force')) {
      throw new Error(
        'workers or the consumer are running; stop them first (scripts/reset.sh does), or pass --force',
      );
    }

    // The graph before the rest: if Neo4j cannot be reached, nothing has
    // been deleted yet and the reset can simply be run again.
    const graph = new Neo4jGraphStore(config.neo4j);
    try {
      await graph.clear();
    } catch (error) {
      throw new Error(
        `could not empty the graph in Neo4j at ${config.neo4j.uri}; nothing was deleted`,
        { cause: error },
      );
    } finally {
      await graph.close();
    }

    let deleted = 0;
    try {
      // Then Redis. The relay names a job after its outbox row id, and the
      // ids start again at 1 below: an old job left in Redis with the same
      // name would make BullMQ drop the new one.
      const pattern = `${config.queuePrefix}:*`;
      let cursor = '0';
      do {
        const [next, keys] = await redis!.producer.scan(cursor, 'MATCH', pattern, 'COUNT', 1000);
        if (keys.length > 0) deleted += await redis!.producer.unlink(...keys);
        cursor = next;
      } while (cursor !== '0');

      await withDatabase((database) =>
        database.db.execute(sql.raw(`truncate table ${TABLE_NAMES.join(', ')} restart identity`)),
      );
    } catch (error) {
      // The graph is already empty and the rest is not.
      throw new Error(
        'the graph was emptied, then the reset failed. Run the reset again, ' +
          'or keep the data and run graph:rebuild once the workers are up. ' +
          `Cause: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
    createLogger('cli', config).info(
      { event: LogEvent.SystemReset, tenantId: config.tenantId, redisKeysDeleted: deleted },
      'reset: the graph, every queue and every table emptied',
    );
  },

  async 'graph:rebuild'() {
    const { tenantId } = config;
    const database = new Database(config.databaseUrl);
    const graph = new Neo4jGraphStore(config.neo4j);
    try {
      await graph.clear(tenantId);
      const found = await database.db.execute<{ arn: string }>(
        sql`select arn from resources where tenant_id = ${tenantId} and deleted_at is null order by arn`,
      );
      const arns = found.rows.map((row) => row.arn);
      const queues = queue();
      for (let start = 0; start < arns.length; start += REBUILD_BATCH) {
        await queues.add(QUEUE_NAMES.graphSync, 'model.changed', {
          tenantId,
          arns: arns.slice(start, start + REBUILD_BATCH),
        });
      }
      createLogger('cli', config).info(
        { event: LogEvent.GraphRebuildQueued, tenantId, resources: arns.length },
        'graph emptied; every live resource queued to be copied again',
      );
    } finally {
      await graph.close();
      await database.onApplicationShutdown();
    }
  },

  async 'dead:list'() {
    const rows = await withDatabase((database) => deadLetters(database).list(config.tenantId));
    if (rows.length === 0) console.log('no dead letters');
    for (const row of rows) {
      console.log(
        `${row.id}  ${row.failedAt.toISOString()}  ${row.queue}/${row.jobName}  ` +
          `tries=${row.attempts}  ${row.requeuedAt ? 'requeued' : 'not requeued'}  ${row.error}`,
      );
    }
  },

  async 'dead:requeue'() {
    const id = Number(process.argv[3]);
    if (!Number.isInteger(id)) throw new Error('give the id of a dead letter, from dead:list');
    const row = await withDatabase((database) =>
      deadLetters(database).requeue(config.tenantId, id),
    );
    if (!row) throw new Error(`no dead letter with id ${id}`);
    console.log(`dead letter ${id} put back on ${row.queue} as ${row.jobName}`);
  },

  async 'graph:counts'() {
    const { tenantId } = config;
    const database = new Database(config.databaseUrl);
    const graph = new Neo4jGraphStore(config.neo4j);
    try {
      // A stand-in ("stub") is the far end of a relationship to a resource we do not hold.
      const found = await database.db.execute<{
        resources: number;
        stubs: number;
        relationships: number;
        versions: number;
      }>(sql`
        select
          (select count(*)::int from resources r
            where r.tenant_id = ${tenantId} and r.deleted_at is null) as resources,
          (select count(distinct e.dst_arn)::int from resource_edges e
            where e.tenant_id = ${tenantId} and not exists (
              select 1 from resources r
              where r.tenant_id = e.tenant_id and r.arn = e.dst_arn and r.deleted_at is null)) as stubs,
          (select count(*)::int from resource_edges e where e.tenant_id = ${tenantId}) as relationships,
          (select coalesce(sum(r.version), 0)::int from resources r
            where r.tenant_id = ${tenantId} and r.deleted_at is null) as versions
      `);
      const pg = found.rows[0];
      if (!pg) throw new Error('Postgres returned no counts');
      const neo = await graph.counts(tenantId);
      const line = (counts: typeof neo) =>
        `resources=${counts.resources} stubs=${counts.stubs} ` +
        `relationships=${counts.relationships} versions=${counts.versions}`;
      console.log(`postgres ${line(pg)}\nneo4j    ${line(neo)}`);
      const same = line(pg) === line(neo);
      console.log(same ? 'equal' : 'different');
      if (!same) process.exitCode = 2;
    } finally {
      await graph.close();
      await database.onApplicationShutdown();
    }
  },
};

const command = Object.hasOwn(commands, process.argv[2] ?? '')
  ? commands[process.argv[2] ?? '']
  : null;
if (!command) {
  console.error(USAGE);
  process.exitCode = 1;
} else {
  try {
    // With Redis down a queue call would wait for it to come back; give up instead.
    await withTimeout(
      command(),
      TIMEOUT_MS,
      `not finished after ${TIMEOUT_MS} ms; is the service it needs reachable?`,
    );
  } catch (error) {
    console.error(`failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
redis?.close();
// Exit even if a queue call is still waiting on the closed connection.
process.exit();
