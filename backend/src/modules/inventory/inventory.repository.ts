import { and, eq, inArray, sql } from 'drizzle-orm';
import type { Tx } from '../../platform/db/database.ts';
import { resourceEdges, resources } from '../../platform/db/schema.ts';
import { type Edge, sliceRegionOf } from '../resource-types/index.ts';
import type { Json, Stored } from './decide.ts';
import type { ResourceIdentity } from './resource.ts';

/** The SQL of the model. Called only by `InventoryWriter` and by tests. */

export type ResourceRow = typeof resources.$inferSelect;

/** What last changed a row. */
export type Source = 'scan' | 'event' | 'merge' | 'refetch';

/**
 * Takes a lock per ARN that lasts until the transaction ends, so two workers
 * never decide about the same ARN at once. An advisory lock works for an ARN
 * that has no row yet, which a row lock cannot do. The ARNs are sorted so
 * that two transactions always take shared locks in the same order.
 */
export async function lockArns(tx: Tx, tenantId: string, arns: string[]): Promise<void> {
  const sorted = [...new Set(arns)].sort();
  // The list travels as one JSON parameter; the rows come back in array order.
  await tx.execute(sql`
    select pg_advisory_xact_lock(hashtextextended(${tenantId} || chr(31) || arn, 0))
    from jsonb_array_elements_text(${JSON.stringify(sorted)}::jsonb) as arn
  `);
}

/**
 * Reads the rows and locks them. The row lock makes the deletion sweep,
 * which is one UPDATE and takes no advisory locks, wait for this
 * transaction and then look at the row again.
 */
export async function findForUpdate(
  tx: Tx,
  tenantId: string,
  arns: string[],
): Promise<Map<string, ResourceRow>> {
  if (arns.length === 0) return new Map();
  const rows = await tx
    .select()
    .from(resources)
    .where(and(eq(resources.tenantId, tenantId), inArray(resources.arn, arns)))
    .for('update');
  return new Map(rows.map((row) => [row.arn, row]));
}

/** Turns a row into the state `decide()` reasons about. */
export function toStored(row: ResourceRow | undefined): Stored {
  if (!row) return { state: 'none' };
  if (row.deletedAt === null) {
    return { state: 'live', version: row.version, attributes: row.attributes, tags: row.tags };
  }
  if (row.deletedReason === 'event') return { state: 'deleted', version: row.version };
  return { state: 'absent', version: row.version, absentSince: row.absentSince ?? row.deletedAt };
}

export interface LiveWrite {
  identity: ResourceIdentity;
  version: number;
  attributes: Json;
  tags: Json;
  lastModified: Date | null;
  source: Source;
  /** Set when a scan listed the resource. */
  scanId: string | null;
  /** True when an event or fetch told us about it (anything but a scan). */
  heard: boolean;
}

/** The columns that say which resource a row is. The same for a live row and a tombstone. */
function identityColumns(tenantId: string, identity: LiveWrite['identity']) {
  return {
    tenantId,
    arn: identity.arn,
    type: identity.type,
    region: identity.region,
    sliceRegion: sliceRegionOf(identity.type, identity.region),
    awsAccountId: identity.accountId,
    resourceId: identity.id ?? idFromArn(identity.arn),
  };
}

/** Inserts the resource or replaces what is stored, and clears any tombstone. */
export async function writeLive(tx: Tx, tenantId: string, write: LiveWrite): Promise<void> {
  const { identity } = write;
  await tx
    .insert(resources)
    .values({
      ...identityColumns(tenantId, identity),
      tags: write.tags,
      attributes: write.attributes,
      version: write.version,
      lastModified: write.lastModified,
      source: write.source,
      lastSeenScanId: write.scanId,
    })
    .onConflictDoUpdate({
      target: [resources.tenantId, resources.arn],
      set: {
        type: sql`excluded.type`,
        region: sql`excluded.region`,
        sliceRegion: sql`excluded.slice_region`,
        awsAccountId: sql`excluded.aws_account_id`,
        resourceId: sql`excluded.resource_id`,
        tags: sql`excluded.tags`,
        attributes: sql`excluded.attributes`,
        version: sql`excluded.version`,
        lastModified: sql`excluded.last_modified`,
        source: sql`excluded.source`,
        updatedAt: sql`now()`,
        lastSeenScanId: sql`coalesce(excluded.last_seen_scan_id, ${resources.lastSeenScanId})`,
        lastHeardAt: write.heard ? sql`now()` : sql`${resources.lastHeardAt}`,
        deletedAt: null,
        deletedReason: null,
        deletedBy: null,
        absentSince: null,
      },
    });
}

export interface TombstoneWrite {
  identity: ResourceIdentity;
  version: number;
  /** `event` writes a hard tombstone, `fetch-404` a soft one. */
  reason: 'event' | 'fetch-404';
  /** The event id behind it. */
  deletedBy: string | null;
  /** For a 404: when the fetch was sent. Null for a delete event. */
  absentSince: Date | null;
  source: Source;
}

/**
 * Marks the resource deleted and keeps the row. The last known
 * attributes stay on the row. For an ARN that was never stored, a row with
 * empty attributes is inserted, so that later news about it has a version
 * to be compared with.
 */
export async function writeTombstone(
  tx: Tx,
  tenantId: string,
  write: TombstoneWrite,
): Promise<void> {
  const { identity } = write;
  await tx
    .insert(resources)
    .values({
      ...identityColumns(tenantId, identity),
      tags: {},
      attributes: {},
      version: write.version,
      source: write.source,
      deletedAt: sql`now()`,
      deletedReason: write.reason,
      deletedBy: write.deletedBy,
      absentSince: write.absentSince,
    })
    .onConflictDoUpdate({
      target: [resources.tenantId, resources.arn],
      set: {
        version: sql`excluded.version`,
        source: sql`excluded.source`,
        updatedAt: sql`now()`,
        lastHeardAt: sql`now()`,
        deletedAt: sql`now()`,
        deletedReason: sql`excluded.deleted_reason`,
        deletedBy: sql`excluded.deleted_by`,
        absentSince: sql`excluded.absent_since`,
      },
    });
  await replaceEdges(tx, tenantId, identity.arn, []);
}

/** Replaces the resource's outgoing edges with `edges`. */
export async function replaceEdges(
  tx: Tx,
  tenantId: string,
  srcArn: string,
  edges: Edge[],
): Promise<void> {
  await tx
    .delete(resourceEdges)
    .where(and(eq(resourceEdges.tenantId, tenantId), eq(resourceEdges.srcArn, srcArn)));
  if (edges.length === 0) return;
  await tx
    .insert(resourceEdges)
    .values(edges.map((edge) => ({ tenantId, srcArn, kind: edge.kind, dstArn: edge.dstArn })));
}

/** Records that `scanId` listed these ARNs, without changing anything else. */
export async function stampSeen(
  tx: Tx,
  tenantId: string,
  arns: string[],
  scanId: string,
): Promise<void> {
  if (arns.length === 0) return;
  await tx
    .update(resources)
    .set({ lastSeenScanId: scanId })
    .where(and(eq(resources.tenantId, tenantId), inArray(resources.arn, arns)));
}

/** Records that we heard about these ARNs just now, without changing anything else. */
export async function stampHeard(tx: Tx, tenantId: string, arns: string[]): Promise<void> {
  if (arns.length === 0) return;
  await tx
    .update(resources)
    .set({ lastHeardAt: sql`now()` })
    .where(and(eq(resources.tenantId, tenantId), inArray(resources.arn, arns)));
}

/** The last part of an ARN, used as the id when the simulator's `id` is unknown. */
function idFromArn(arn: string): string {
  return arn.split(/[/:]/).pop() || arn;
}

/** A resource the deletion sweep marked as gone. */
export interface SweptRow extends Record<string, unknown> {
  arn: string;
  type: string;
  region: string;
  version: number;
}

/**
 * The deletion sweep: marks as gone every live
 * resource that a scan should have listed and did not.
 *
 * A resource is swept when all of these hold:
 *   - its slice (type and region) was read in full by this scan,
 *   - this scan did not list it (`last_seen_scan_id` is another scan's, or
 *     empty for a resource only ever known from events),
 *   - nothing was heard about it since the scan started. Precisely: the
 *     transaction that last handled news about it began before the
 *     transaction that created the scan. Both times are the database's.
 *
 * It is one UPDATE. A row that an event is changing at this moment is
 * locked by that transaction, so the UPDATE waits for it and then checks
 * the row's new values; an event that arrived in time keeps its resource.
 * The row stays, as a soft tombstone whose `absent_since` is the scan's start.
 */
export async function sweepUnseen(tx: Tx, tenantId: string, scanId: string): Promise<SweptRow[]> {
  const swept = await tx.execute<SweptRow>(sql`
    update resources r
    set deleted_at = now(),
        deleted_reason = 'scan',
        deleted_by = ${scanId},
        absent_since = sc.started_at,
        updated_at = now()
    from scan_slices sl
    join scans sc on sc.tenant_id = sl.tenant_id and sc.id = sl.scan_id
    where sl.tenant_id = ${tenantId}
      and sl.scan_id = ${scanId}::uuid
      and sl.status = 'succeeded'
      and r.tenant_id = sl.tenant_id
      and r.type = sl.type
      and r.slice_region = sl.region
      and r.deleted_at is null
      and r.last_seen_scan_id is distinct from sl.scan_id
      and r.last_heard_at < sc.started_at
    returning r.arn, r.type, r.region, r.version
  `);
  if (swept.rows.length > 0) {
    const arns = JSON.stringify(swept.rows.map((row) => row.arn));
    await tx.execute(sql`
      delete from resource_edges
      where tenant_id = ${tenantId}
        and src_arn in (select jsonb_array_elements_text(${arns}::jsonb))
    `);
  }
  return swept.rows;
}
