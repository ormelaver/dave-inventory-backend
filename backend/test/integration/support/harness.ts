import { sql } from 'drizzle-orm';
import { inject } from 'vitest';
import { WorkerProcessors } from '../../../src/apps/worker.processors.ts';
import { type AppConfig, loadConfig } from '../../../src/config/config.ts';
import { EventProcessor } from '../../../src/modules/events/event.processor.ts';
import { RefetchService } from '../../../src/modules/events/refetch.service.ts';
import { FindingsConsumer } from '../../../src/modules/findings/consumer/findings.consumer.ts';
import { FindingsEngine } from '../../../src/modules/findings/engine/findings.engine.ts';
import { GraphSyncService } from '../../../src/modules/graph/graph-sync.service.ts';
import { PendingChecks } from '../../../src/modules/findings/engine/pending-checks.ts';
import { type FindingRule, RULES } from '../../../src/modules/findings/rules/index.ts';
import { InventoryWriter } from '../../../src/modules/inventory/inventory.writer.ts';
import { ScanService } from '../../../src/modules/scan/scan.service.ts';
import { Database } from '../../../src/platform/db/database.ts';
import { TABLE_NAMES } from '../../../src/platform/db/schema.ts';
import { DeadLetters } from '../../../src/platform/dead-letters/dead-letters.ts';
import type { LogEventName } from '../../../src/platform/logging/log-events.ts';
import type { AppLogger, LogFields } from '../../../src/platform/logging/logger.ts';
import { Metrics } from '../../../src/platform/metrics/metrics.ts';
import { Relay } from '../../../src/platform/outbox/relay.ts';
import { BullJobQueue } from '../../../src/platform/queue/bullmq.job-queue.ts';
import { BullWorkerRunner } from '../../../src/platform/queue/bullmq.worker-runner.ts';
import type { QueueName } from '../../../src/platform/queue/queues.ts';
import { RedisConnections } from '../../../src/platform/queue/redis.ts';
import { FakeInventoryClient } from '../../support/fake-inventory.client.ts';
import { MemoryGraphStore } from '../../support/memory-graph.store.ts';
import { sample } from '../../support/sample.ts';

/** A logger that keeps every line, so tests can assert on what was logged. */
export class RecordingLogger implements AppLogger {
  readonly lines: (LogFields & { level: string })[] = [];
  debug = (fields: LogFields) => void this.lines.push({ level: 'debug', ...fields });
  info = (fields: LogFields) => void this.lines.push({ level: 'info', ...fields });
  warn = (fields: LogFields) => void this.lines.push({ level: 'warn', ...fields });
  error = (fields: LogFields) => void this.lines.push({ level: 'error', ...fields });

  /** The lines with this `event`, in order. */
  of(event: LogEventName): (LogFields & { level: string })[] {
    return this.lines.filter((line) => line.event === event);
  }
}

/**
 * One worker process, built by hand from the same classes the real worker
 * uses, with the fake simulator in place of HTTP. Several can share one
 * database and one set of queues, which is how the tests run "two workers".
 */
export interface TestWorker {
  config: AppConfig;
  database: Database;
  queues: BullJobQueue;
  runner: BullWorkerRunner;
  writer: InventoryWriter;
  scans: ScanService;
  events: EventProcessor;
  refetch: RefetchService;
  engine: FindingsEngine;
  /** Not started by `startWorkers`: a test calls `relay.tick()` or `relay.start()` itself. */
  relay: Relay;
  consumer: FindingsConsumer;
  graphSync: GraphSyncService;
  deadLetters: DeadLetters;
  processors: WorkerProcessors;
  close(): Promise<void>;
}

export interface TestSystem extends TestWorker {
  tenantId: string;
  inventory: FakeInventoryClient;
  /** Stands in for Neo4j. All workers of the system write to it. */
  graph: MemoryGraphStore;
  logger: RecordingLogger;
  /** The counters of all workers of the system. */
  metrics: Metrics;
  /** The value of one counter now, or null if nothing was counted under these labels. */
  counted(name: string, labels?: Record<string, string>): Promise<number | null>;
  /** Starts handling jobs in the first worker. */
  startWorkers(): void;
  /** Adds another worker on the same database, queues and fake simulator. */
  addWorker(): TestWorker;
  /** The same, without starting its job handlers: the test calls them itself. */
  build(): TestWorker;
  close(): Promise<void>;
}

/**
 * Builds a system on the test Postgres and Redis, with empty tables and its
 * own queue prefix. Call `close()` when the test ends.
 */
export async function createSystem(
  env: Record<string, string> = {},
  /** The checks to run. Tests of the engine pass scripted ones. */
  rules: readonly FindingRule[] = RULES,
): Promise<TestSystem> {
  const config = loadConfig({
    DATABASE_URL: inject('databaseUrl'),
    REDIS_URL: inject('redisUrl'),
    QUEUE_PREFIX: `test-${Math.random().toString(36).slice(2)}`,
    TENANT_ID: 'test-tenant',
    INVENTORY_BACKOFF_MS: '20',
    INVENTORY_MAX_ATTEMPTS: '3',
    INVENTORY_RATE_PER_SECOND: '1000',
    ...env,
  });
  const inventory = new FakeInventoryClient();
  const graph = new MemoryGraphStore();
  const logger = new RecordingLogger();
  const metrics = new Metrics('test');
  const workers: TestWorker[] = [];

  const build = (): TestWorker => {
    const database = new Database(config.databaseUrl);
    const redis = new RedisConnections(config.redisUrl, { failFast: false });
    const queues = new BullJobQueue(redis, config);
    const runner = new BullWorkerRunner(redis, config, queues, logger, metrics);
    const writer = new InventoryWriter(logger, metrics, new PendingChecks(rules));
    const scans = new ScanService(database, queues, inventory, writer, config, logger, metrics);
    const events = new EventProcessor(database, queues, writer, logger, metrics);
    const refetch = new RefetchService(database, inventory, writer, logger, metrics);
    const engine = new FindingsEngine(database, rules, config, logger, metrics);
    const relay = new Relay(database, queues, config, logger, metrics);
    const consumer = new FindingsConsumer(runner, logger, metrics);
    const graphSync = new GraphSyncService(database, graph, logger, metrics);
    const deadLetters = new DeadLetters(database, queues, logger, metrics);
    const processors = new WorkerProcessors(
      runner,
      scans,
      events,
      refetch,
      engine,
      relay,
      config,
      graphSync,
      deadLetters,
    );
    const worker: TestWorker = {
      config,
      database,
      queues,
      runner,
      writer,
      scans,
      events,
      refetch,
      engine,
      relay,
      consumer,
      graphSync,
      deadLetters,
      processors,
      async close() {
        await relay.beforeApplicationShutdown();
        await runner.beforeApplicationShutdown();
        await queues.onApplicationShutdown();
        redis.close();
        await database.onApplicationShutdown();
      },
    };
    workers.push(worker);
    return worker;
  };

  const first = build();
  await first.database.db.execute(sql.raw(`truncate ${TABLE_NAMES.join(', ')}`));

  return {
    ...first,
    tenantId: config.tenantId,
    inventory,
    graph,
    logger,
    metrics,
    counted: async (name, labels) => sample(await metrics.text(), name, labels),
    startWorkers: () => first.processors.register(),
    build,
    addWorker: () => {
      const worker = build();
      worker.processors.register();
      return worker;
    },
    async close() {
      // A test that failed half-way may have left a call held; a worker
      // would wait for that job for ever.
      inventory.releaseAll();
      for (const worker of workers.splice(0)) await worker.close();
    },
  };
}

/** True when the queue has no job waiting, running or delayed. */
export async function queueIdle(system: TestSystem, queue: QueueName): Promise<boolean> {
  const left = await system.queues
    .queue(queue)
    .getJobCountByTypes('waiting', 'active', 'delayed', 'prioritized');
  return left === 0;
}
