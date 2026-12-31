import { Inject, Injectable } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { DATABASE, type Database, type Tx } from '../../platform/db/database.ts';
import { LogEvent } from '../../platform/logging/log-events.ts';
import { type AppLogger, LOGGER } from '../../platform/logging/logger.ts';
import { METRICS, type Metrics } from '../../platform/metrics/metrics.ts';
import type { ReceivedJob } from '../../platform/queue/job-queue.ts';
import type { GraphSyncJob } from '../../platform/queue/queues.ts';
import { GRAPH_STORE, type GraphNode, type GraphStore } from './graph-store.ts';

/** First key of the advisory lock "one graph write per tenant at a time". The second is a hash of the tenant. */
const GRAPH_LOCK = 3;

interface Row extends Record<string, unknown> {
  arn: string;
  type: string;
  region: string;
  account_id: string;
  id: string;
  version: number;
  tags: Record<string, unknown>;
  attributes: Record<string, unknown>;
  live: boolean;
  edges: { kind: string; dstArn: string }[];
}

/**
 * Handles `graph-sync`: copies the named resources from Postgres into the
 * graph.
 *
 * The job carries only ARNs. What is written is what Postgres holds when
 * the job runs, never what the job was about, so a job that is late,
 * repeated or out of order still writes the current state.
 *
 * For that to hold, the read and the write of two jobs must not overlap:
 * otherwise an older read could be written after a newer one and stay. So
 * a job holds an advisory lock for its tenant from before the read until
 * after the write. BullMQ's `concurrency: 1` covers one worker process;
 * the lock covers all of them.
 */
@Injectable()
export class GraphSyncService {
  constructor(
    @Inject(DATABASE) private readonly database: Database,
    @Inject(GRAPH_STORE) private readonly graph: GraphStore,
    @Inject(LOGGER) private readonly logger: AppLogger,
    @Inject(METRICS) private readonly metrics: Metrics,
  ) {}

  async handle(job: ReceivedJob<GraphSyncJob>): Promise<void> {
    const { tenantId, arns } = job.data;
    const result = await this.sync(tenantId, arns);
    this.metrics.graphCopied(result.written, result.removed);
    this.logger.debug(
      { event: LogEvent.GraphSynced, tenantId, ...result },
      'resources copied to the graph',
    );
  }

  async sync(tenantId: string, arns: string[]): Promise<{ written: number; removed: number }> {
    if (arns.length === 0) return { written: 0, removed: 0 };
    return this.database.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(${GRAPH_LOCK}, hashtext(${tenantId}))`);
      const { upsert, remove } = await this.read(tx, tenantId, arns);
      // The transaction stays open across this call only to hold the lock.
      await this.graph.apply(tenantId, { upsert, remove });
      return { written: upsert.length, removed: remove.length };
    });
  }

  private async read(
    tx: Tx,
    tenantId: string,
    arns: string[],
  ): Promise<{ upsert: GraphNode[]; remove: string[] }> {
    // One statement, so the resources and their relationships are from the same moment.
    const found = await tx.execute<Row>(sql`
      select r.arn, r.type, r.region, r.aws_account_id as account_id, r.resource_id as id,
             r.version, r.tags, r.attributes, r.deleted_at is null as live,
             coalesce(
               (select jsonb_agg(jsonb_build_object('kind', e.kind, 'dstArn', e.dst_arn))
                from resource_edges e
                where e.tenant_id = r.tenant_id and e.src_arn = r.arn),
               '[]'::jsonb) as edges
      from resources r
      where r.tenant_id = ${tenantId}
        and r.arn in (select jsonb_array_elements_text(${JSON.stringify(arns)}::jsonb))
    `);
    const upsert: GraphNode[] = found.rows
      .filter((row) => row.live)
      .map((row) => ({
        arn: row.arn,
        type: row.type,
        region: row.region,
        accountId: row.account_id,
        id: row.id,
        version: row.version,
        tags: row.tags,
        attributes: row.attributes,
        edges: row.edges,
      }));
    // Deleted in Postgres, or not there at all.
    const live = new Set(upsert.map((node) => node.arn));
    return { upsert, remove: arns.filter((arn) => !live.has(arn)) };
  }
}
