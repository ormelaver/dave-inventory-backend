import { and, eq, isNotNull, isNull } from 'drizzle-orm';
import type { Queryable } from '../../platform/db/database.ts';
import { resources, sliceCoverage } from '../../platform/db/schema.ts';
import { GLOBAL, resourceType } from '../resource-types/index.ts';
import type { Json } from '../resource-types/resource-type.ts';

/**
 * How the checks read the model.
 *
 * A check must be able to tell "this resource is not there" from "we could
 * not look". So a listing carries, next to the resources, the slices of
 * that type that have never been read in full.
 */

export type { Json };

/** A live resource, as a check sees it. Tags are left out on purpose: no check may read them. */
export interface ModelResource {
  arn: string;
  type: string;
  region: string;
  accountId: string;
  id: string;
  version: number;
  attributes: Json;
}

export interface Listing {
  type: string;
  /** Every live resource of the type that we hold. */
  items: ModelResource[];
  /**
   * The regions (`global` for a global type) whose slice of this type has
   * never been listed in full. A resource missing from `items` may still
   * exist there. A slice that was read once and is denied now is not in
   * this list: its data is older, and still used.
   */
  unread: string[];
}

export interface ModelReader {
  list(type: string): Promise<Listing>;
}

/** Each listing's resources by ARN, built on first use. */
const INDEXES = new WeakMap<Listing, Map<string, ModelResource>>();

/** The three answers to "is this resource there?". */
export type Found =
  | { state: 'found'; resource: ModelResource }
  /** Its slice has been read and it is not in it. */
  | { state: 'absent' }
  /** Its slice has never been read, so we cannot say. */
  | { state: 'unreadable' };

/**
 * Looks one resource up in a listing. `region` is the region the resource
 * would be in; for a global type it is ignored.
 */
export function find(listing: Listing, arn: string, region: string): Found {
  let byArn = INDEXES.get(listing);
  if (!byArn) {
    byArn = new Map(listing.items.map((item) => [item.arn, item]));
    INDEXES.set(listing, byArn);
  }
  const resource = byArn.get(arn);
  if (resource) return { state: 'found', resource };
  const slice = resourceType(listing.type)?.scope === 'global' ? GLOBAL : region;
  return listing.unread.includes(slice) ? { state: 'unreadable' } : { state: 'absent' };
}

/** The same, for a resource named by its id (a subnet id, a gateway id) in a region and account. */
export function findById(
  listing: Listing,
  id: string,
  place: { region: string; accountId: string },
): Found {
  const def = resourceType(listing.type);
  if (!def) throw new Error(`resource type "${listing.type}" is not registered`);
  return find(listing, def.arnOf(id, place), place.region);
}

/** Reads the model from Postgres. Give it a transaction to read one consistent snapshot. */
export class DbModelReader implements ModelReader {
  constructor(
    private readonly db: Queryable,
    private readonly tenantId: string,
    /** The regions the scans cover (`REGIONS`). */
    private readonly regions: readonly string[],
  ) {}

  async list(type: string): Promise<Listing> {
    const def = resourceType(type);
    if (!def) throw new Error(`resource type "${type}" is not registered`);

    const items = await this.db
      .select({
        arn: resources.arn,
        type: resources.type,
        region: resources.region,
        accountId: resources.awsAccountId,
        id: resources.resourceId,
        version: resources.version,
        attributes: resources.attributes,
      })
      .from(resources)
      .where(
        and(
          eq(resources.tenantId, this.tenantId),
          eq(resources.type, type),
          isNull(resources.deletedAt),
        ),
      );

    const readOnce = await this.db
      .select({ region: sliceCoverage.region })
      .from(sliceCoverage)
      .where(
        and(
          eq(sliceCoverage.tenantId, this.tenantId),
          eq(sliceCoverage.type, type),
          isNotNull(sliceCoverage.lastSuccessAt),
        ),
      );
    const read = new Set(readOnce.map((row) => row.region));
    const slices = def.scope === 'global' ? [GLOBAL] : this.regions;

    return { type, items, unread: slices.filter((region) => !read.has(region)) };
  }
}
