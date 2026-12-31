import { and, asc, eq, sql } from 'drizzle-orm';
import type { Queryable, Tx } from '../../platform/db/database.ts';
import { scanSlices, scans, sliceCoverage } from '../../platform/db/schema.ts';
import type { Slice } from '../resource-types/index.ts';

/** The SQL of scans, their slices and the per-slice coverage record. */

export type ScanRow = typeof scans.$inferSelect;
export type SliceRow = typeof scanSlices.$inferSelect;

const FINAL: readonly string[] = ['succeeded', 'denied', 'failed'];
export const isFinal = (status: string): boolean => FINAL.includes(status);

/**
 * Creates a running scan with one pending slice per entry. Returns null when
 * the tenant already has a running scan: the partial unique index allows one,
 * and a second insert is dropped instead of raising an error.
 */
export async function createScan(
  tx: Tx,
  tenantId: string,
  trigger: string,
  slices: Slice[],
): Promise<ScanRow | null> {
  const inserted = await tx
    .insert(scans)
    .values({ tenantId, trigger, status: 'running', slicesTotal: slices.length })
    .onConflictDoNothing({ target: scans.tenantId, where: sql`${scans.status} = 'running'` })
    .returning();
  const scan = inserted[0];
  if (!scan) return null;
  await tx
    .insert(scanSlices)
    .values(slices.map((slice) => ({ tenantId, scanId: scan.id, ...slice })));
  return scan;
}

export async function findRunningScan(
  db: Queryable,
  tenantId: string,
): Promise<ScanRow | undefined> {
  const rows = await db
    .select()
    .from(scans)
    .where(and(eq(scans.tenantId, tenantId), eq(scans.status, 'running')));
  return rows[0];
}

/**
 * Locks and returns the tenant's running scan if it started more than
 * `timeoutSeconds` ago, by the database's clock.
 */
export async function lockStuckScan(
  tx: Tx,
  tenantId: string,
  timeoutSeconds: number,
): Promise<ScanRow | undefined> {
  const rows = await tx
    .select()
    .from(scans)
    .where(
      and(
        eq(scans.tenantId, tenantId),
        eq(scans.status, 'running'),
        sql`${scans.startedAt} < now() - make_interval(secs => ${timeoutSeconds})`,
      ),
    )
    .for('update');
  return rows[0];
}

/**
 * Reads the scan row with a shared lock, held until the transaction ends.
 * A page takes it while it saves, so the scan cannot be finished or
 * abandoned in the middle of that save: those take the row exclusively
 * and wait. Pages do not block each other.
 */
export async function shareScan(
  tx: Tx,
  tenantId: string,
  scanId: string,
): Promise<ScanRow | undefined> {
  const rows = await tx
    .select()
    .from(scans)
    .where(and(eq(scans.tenantId, tenantId), eq(scans.id, scanId)))
    .for('share');
  return rows[0];
}

/** Locks the scan row, so only one worker at a time decides whether the scan is over. */
export async function lockScan(
  tx: Tx,
  tenantId: string,
  scanId: string,
): Promise<ScanRow | undefined> {
  const rows = await tx
    .select()
    .from(scans)
    .where(and(eq(scans.tenantId, tenantId), eq(scans.id, scanId)))
    .for('update');
  return rows[0];
}

export async function findScan(
  db: Queryable,
  tenantId: string,
  scanId: string,
): Promise<ScanRow | undefined> {
  const rows = await db
    .select()
    .from(scans)
    .where(and(eq(scans.tenantId, tenantId), eq(scans.id, scanId)));
  return rows[0];
}

const sliceKey = (tenantId: string, scanId: string, slice: Slice) =>
  and(
    eq(scanSlices.tenantId, tenantId),
    eq(scanSlices.scanId, scanId),
    eq(scanSlices.type, slice.type),
    eq(scanSlices.region, slice.region),
  );

export async function findSlice(
  db: Queryable,
  tenantId: string,
  scanId: string,
  slice: Slice,
): Promise<SliceRow | undefined> {
  const rows = await db
    .select()
    .from(scanSlices)
    .where(sliceKey(tenantId, scanId, slice));
  return rows[0];
}

/** Reads the slice row and locks it until the transaction ends. */
export async function lockSlice(
  tx: Tx,
  tenantId: string,
  scanId: string,
  slice: Slice,
): Promise<SliceRow | undefined> {
  const rows = await tx
    .select()
    .from(scanSlices)
    .where(sliceKey(tenantId, scanId, slice))
    .for('update');
  return rows[0];
}

export async function listSlices(
  db: Queryable,
  tenantId: string,
  scanId: string,
): Promise<SliceRow[]> {
  return db
    .select()
    .from(scanSlices)
    .where(and(eq(scanSlices.tenantId, tenantId), eq(scanSlices.scanId, scanId)))
    .orderBy(asc(scanSlices.type), asc(scanSlices.region));
}

/** Records one saved page. The last page also marks the slice succeeded. */
export async function recordPage(
  tx: Tx,
  tenantId: string,
  scanId: string,
  slice: Slice,
  page: { number: number; resources: number; nextCursor: string | null },
): Promise<void> {
  const last = page.nextCursor === null;
  await tx
    .update(scanSlices)
    .set({
      status: last ? 'succeeded' : 'running',
      pages: page.number,
      resources: sql`${scanSlices.resources} + ${page.resources}`,
      nextCursor: page.nextCursor,
      error: null,
      startedAt: sql`coalesce(${scanSlices.startedAt}, now())`,
      finishedAt: last ? sql`now()` : null,
    })
    .where(sliceKey(tenantId, scanId, slice));
}

/** Records a failed try that will be retried. */
export async function recordRetry(
  db: Queryable,
  tenantId: string,
  scanId: string,
  slice: Slice,
  error: string,
): Promise<void> {
  await db
    .update(scanSlices)
    .set({
      status: 'running',
      attempts: sql`${scanSlices.attempts} + 1`,
      error,
      startedAt: sql`coalesce(${scanSlices.startedAt}, now())`,
    })
    .where(
      and(sliceKey(tenantId, scanId, slice), sql`${scanSlices.status} in ('pending', 'running')`),
    );
}

/**
 * Ends a slice as denied or failed. Does nothing if it already has a final
 * status. Returns whether this call ended it.
 */
export async function endSlice(
  tx: Tx,
  tenantId: string,
  scanId: string,
  slice: Slice,
  status: 'denied' | 'failed',
  error: string,
): Promise<boolean> {
  const updated = await tx
    .update(scanSlices)
    .set({
      status,
      error,
      attempts: status === 'failed' ? sql`${scanSlices.attempts} + 1` : scanSlices.attempts,
      startedAt: sql`coalesce(${scanSlices.startedAt}, now())`,
      finishedAt: sql`now()`,
    })
    .where(
      and(sliceKey(tenantId, scanId, slice), sql`${scanSlices.status} in ('pending', 'running')`),
    )
    .returning({ type: scanSlices.type });
  return updated.length > 0;
}

/** Updates the per-slice coverage record with the outcome of this scan's try. */
export async function recordCoverage(
  tx: Tx,
  tenantId: string,
  scanId: string,
  slice: Slice,
  status: 'succeeded' | 'denied' | 'failed',
  error: string | null,
): Promise<void> {
  const succeeded = status === 'succeeded';
  await tx
    .insert(sliceCoverage)
    .values({
      tenantId,
      type: slice.type,
      region: slice.region,
      lastSuccessScanId: succeeded ? scanId : null,
      lastSuccessAt: succeeded ? sql`now()` : null,
      lastAttemptScanId: scanId,
      lastAttemptAt: sql`now()`,
      lastAttemptStatus: status,
      lastAttemptError: error,
    })
    .onConflictDoUpdate({
      target: [sliceCoverage.tenantId, sliceCoverage.type, sliceCoverage.region],
      set: {
        // A failed try keeps the record of the last successful read.
        ...(succeeded && { lastSuccessScanId: scanId, lastSuccessAt: sql`now()` }),
        lastAttemptScanId: scanId,
        lastAttemptAt: sql`now()`,
        lastAttemptStatus: status,
        lastAttemptError: error,
      },
    });
}

/** When each slice was last read in full, keyed `type|region`. */
export async function lastSuccessBySlice(
  db: Queryable,
  tenantId: string,
): Promise<Map<string, Date>> {
  const rows = await db
    .select({
      type: sliceCoverage.type,
      region: sliceCoverage.region,
      at: sliceCoverage.lastSuccessAt,
    })
    .from(sliceCoverage)
    .where(eq(sliceCoverage.tenantId, tenantId));
  const result = new Map<string, Date>();
  for (const row of rows) if (row.at) result.set(`${row.type}|${row.region}`, row.at);
  return result;
}

export interface ScanResult {
  status: 'complete' | 'partial' | 'abandoned';
  slicesSucceeded: number;
  slicesDenied: number;
  slicesFailed: number;
  resourcesSeen: number;
  deletions: number;
  deleteMode: string;
  deletionsNote: string | null;
}

export async function finishScan(
  tx: Tx,
  tenantId: string,
  scanId: string,
  result: ScanResult,
): Promise<void> {
  await tx
    .update(scans)
    .set({ ...result, finishedAt: sql`now()` })
    .where(and(eq(scans.tenantId, tenantId), eq(scans.id, scanId)));
}
