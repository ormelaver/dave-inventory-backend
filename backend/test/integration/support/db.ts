import { and, eq } from 'drizzle-orm';
import {
  resourceEdges,
  resources,
  scanSlices,
  scans,
  sliceCoverage,
} from '../../../src/platform/db/schema.ts';
import type { TestSystem } from './harness.ts';
import { until } from './until.ts';

/** Reads the tests use to look at the database the way a reviewer would. */

export async function resourceRow(system: TestSystem, arn: string) {
  const rows = await system.database.db
    .select()
    .from(resources)
    .where(and(eq(resources.tenantId, system.tenantId), eq(resources.arn, arn)));
  return rows[0];
}

export async function liveArns(system: TestSystem): Promise<string[]> {
  const rows = await system.database.db
    .select({ arn: resources.arn, deletedAt: resources.deletedAt })
    .from(resources)
    .where(eq(resources.tenantId, system.tenantId));
  return rows
    .filter((row) => row.deletedAt === null)
    .map((row) => row.arn)
    .sort();
}

export async function edgesFrom(system: TestSystem, arn: string): Promise<string[]> {
  const rows = await system.database.db
    .select()
    .from(resourceEdges)
    .where(and(eq(resourceEdges.tenantId, system.tenantId), eq(resourceEdges.srcArn, arn)));
  return rows.map((row) => `${row.kind} ${row.dstArn}`).sort();
}

export async function scanRow(system: TestSystem, scanId: string) {
  const rows = await system.database.db
    .select()
    .from(scans)
    .where(and(eq(scans.tenantId, system.tenantId), eq(scans.id, scanId)));
  return rows[0];
}

export async function allScans(system: TestSystem) {
  return system.database.db.select().from(scans).where(eq(scans.tenantId, system.tenantId));
}

export async function sliceRow(system: TestSystem, scanId: string, type: string, region: string) {
  const rows = await system.database.db
    .select()
    .from(scanSlices)
    .where(
      and(
        eq(scanSlices.tenantId, system.tenantId),
        eq(scanSlices.scanId, scanId),
        eq(scanSlices.type, type),
        eq(scanSlices.region, region),
      ),
    );
  return rows[0];
}

export async function sliceStatuses(
  system: TestSystem,
  scanId: string,
): Promise<Record<string, number>> {
  const rows = await system.database.db
    .select({ status: scanSlices.status })
    .from(scanSlices)
    .where(and(eq(scanSlices.tenantId, system.tenantId), eq(scanSlices.scanId, scanId)));
  const counts: Record<string, number> = {};
  for (const row of rows) counts[row.status] = (counts[row.status] ?? 0) + 1;
  return counts;
}

export async function coverageRow(system: TestSystem, type: string, region: string) {
  const rows = await system.database.db
    .select()
    .from(sliceCoverage)
    .where(
      and(
        eq(sliceCoverage.tenantId, system.tenantId),
        eq(sliceCoverage.type, type),
        eq(sliceCoverage.region, region),
      ),
    );
  return rows[0];
}

/** Starts a scan directly and waits until it has finished. Returns its row. */
export async function runScan(system: TestSystem) {
  const scanId = await system.scans.start(system.tenantId, 'manual');
  if (!scanId) throw new Error('a scan is already running');
  return waitForScan(system, scanId);
}

export async function waitForScan(system: TestSystem, scanId: string) {
  await until(
    async () => (await scanRow(system, scanId))?.status !== 'running',
    15_000,
    'the scan to finish',
  );
  const row = await scanRow(system, scanId);
  if (!row) throw new Error('scan row disappeared');
  return row;
}
