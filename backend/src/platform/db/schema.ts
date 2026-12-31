import { sql } from 'drizzle-orm';
import {
  bigserial,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

/**
 * The tables. `tenant_id` is the first column of every primary key.
 * `npm run db:generate` turns changes here into SQL files in `drizzle/`.
 */

const timestamptz = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });

/** One row per ARN ever seen, including deleted ones (tombstones). */
export const resources = pgTable(
  'resources',
  {
    tenantId: text('tenant_id').notNull(),
    arn: text('arn').notNull(),
    type: text('type').notNull(),
    /** The resource's own region. A bucket has one although it is listed globally. */
    region: text('region').notNull(),
    /** The region of the slice that lists this resource: `global` for global types. */
    sliceRegion: text('slice_region').notNull(),
    awsAccountId: text('aws_account_id').notNull(),
    resourceId: text('resource_id').notNull(),
    tags: jsonb('tags').$type<Record<string, unknown>>().notNull(),
    attributes: jsonb('attributes').$type<Record<string, unknown>>().notNull(),
    /** The simulator's version. On a tombstone: the version of the deletion, or the last one known. */
    version: integer('version').notNull(),
    lastModified: timestamptz('last_modified'),
    /** What last changed the row: scan, event, merge or refetch. */
    source: text('source').notNull(),
    firstSeenAt: timestamptz('first_seen_at').notNull().defaultNow(),
    updatedAt: timestamptz('updated_at').notNull().defaultNow(),
    /** The last scan that listed this ARN. The deletion sweep compares against it. */
    lastSeenScanId: uuid('last_seen_scan_id'),
    /** Last time an event or fetch told us about this ARN, or the row was created. */
    lastHeardAt: timestamptz('last_heard_at').notNull().defaultNow(),
    /** Null while the resource is live. */
    deletedAt: timestamptz('deleted_at'),
    /** `event` (hard tombstone), or `scan` / `fetch-404` (soft tombstone). */
    deletedReason: text('deleted_reason'),
    /** The scan id or event id behind the deletion. */
    deletedBy: text('deleted_by'),
    /** Soft tombstones only: the moment the absence refers to. */
    absentSince: timestamptz('absent_since'),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.arn] }),
    index('resources_live_by_slice')
      .on(t.tenantId, t.type, t.sliceRegion)
      .where(sql`${t.deletedAt} is null`),
  ],
);

/**
 * Relationships. A resource's outgoing edges are replaced together with its
 * attributes. `dst_arn` may name a resource that is not stored.
 */
export const resourceEdges = pgTable(
  'resource_edges',
  {
    tenantId: text('tenant_id').notNull(),
    srcArn: text('src_arn').notNull(),
    kind: text('kind').notNull(),
    dstArn: text('dst_arn').notNull(),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.srcArn, t.kind, t.dstArn] })],
);

/** One row per scan. At most one is `running` per tenant. */
export const scans = pgTable(
  'scans',
  {
    tenantId: text('tenant_id').notNull(),
    id: uuid('id').notNull().defaultRandom(),
    /** schedule or manual. */
    trigger: text('trigger').notNull(),
    /** running, complete (every slice read), partial, or abandoned. */
    status: text('status').notNull(),
    startedAt: timestamptz('started_at').notNull().defaultNow(),
    finishedAt: timestamptz('finished_at'),
    slicesTotal: integer('slices_total').notNull(),
    slicesSucceeded: integer('slices_succeeded').notNull().default(0),
    slicesDenied: integer('slices_denied').notNull().default(0),
    slicesFailed: integer('slices_failed').notNull().default(0),
    resourcesSeen: integer('resources_seen').notNull().default(0),
    deletions: integer('deletions').notNull().default(0),
    /** The `SCAN_DELETE_MODE` in force when the scan finished. */
    deleteMode: text('delete_mode'),
    /** Why the scan deleted nothing, or which slices it left alone, when that needs saying. */
    deletionsNote: text('deletions_note'),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.id] }),
    uniqueIndex('scans_one_running_per_tenant')
      .on(t.tenantId)
      .where(sql`${t.status} = 'running'`),
  ],
);

/** One row per type and region of a scan: the record of what could be read. */
export const scanSlices = pgTable(
  'scan_slices',
  {
    tenantId: text('tenant_id').notNull(),
    scanId: uuid('scan_id').notNull(),
    type: text('type').notNull(),
    /** A region name, or `global`. */
    region: text('region').notNull(),
    /** pending, running, succeeded, denied or failed. */
    status: text('status').notNull().default('pending'),
    /** Pages saved so far. */
    pages: integer('pages').notNull().default(0),
    resources: integer('resources').notNull().default(0),
    /** Where the next page starts; null before the first page and after the last. */
    nextCursor: text('next_cursor'),
    /** Failed tries so far. */
    attempts: integer('attempts').notNull().default(0),
    error: text('error'),
    startedAt: timestamptz('started_at'),
    finishedAt: timestamptz('finished_at'),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.scanId, t.type, t.region] })],
);

/**
 * Per type and region: when it was last read in full, and how the last try
 * went. Checks use it to tell "not there" from "could not read".
 */
export const sliceCoverage = pgTable(
  'slice_coverage',
  {
    tenantId: text('tenant_id').notNull(),
    type: text('type').notNull(),
    region: text('region').notNull(),
    lastSuccessScanId: uuid('last_success_scan_id'),
    lastSuccessAt: timestamptz('last_success_at'),
    lastAttemptScanId: uuid('last_attempt_scan_id').notNull(),
    lastAttemptAt: timestamptz('last_attempt_at').notNull(),
    lastAttemptStatus: text('last_attempt_status').notNull(),
    lastAttemptError: text('last_attempt_error'),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.type, t.region] })],
);

/**
 * Problems found by the checks. A finding is `open` until the check no
 * longer reports it. A problem that comes back later is a new row, so the
 * history stays.
 */
export const findings = pgTable(
  'findings',
  {
    tenantId: text('tenant_id').notNull(),
    id: uuid('id').notNull().defaultRandom(),
    ruleId: text('rule_id').notNull(),
    resourceArn: text('resource_arn').notNull(),
    /** open or resolved. */
    status: text('status').notNull(),
    /** What the check saw. Refreshed while the finding stays open. */
    details: jsonb('details').$type<Record<string, unknown>>().notNull(),
    openedAt: timestamptz('opened_at').notNull().defaultNow(),
    resolvedAt: timestamptz('resolved_at'),
    /** Why it was resolved: a number from `modules/findings/resolved-reasons.ts`, for example 1 for `resource deleted`. */
    resolvedReason: smallint('resolved_reason'),
    /** The scan or event that led to the run which opened it: `event:<eventId>` or `scan:<scanId>`. */
    openedBy: text('opened_by'),
    /** The same for the run which resolved it. */
    resolvedBy: text('resolved_by'),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.id] }),
    // The backstop for "one open finding per check and resource": a second
    // one cannot be inserted, whatever the code does.
    uniqueIndex('findings_one_open')
      .on(t.tenantId, t.ruleId, t.resourceArn)
      .where(sql`${t.status} = 'open'`),
  ],
);

/**
 * Messages to publish, written in the same transaction as the change they
 * announce. The relay publishes them in `id` order and sets `published_at`.
 */
export const outbox = pgTable(
  'outbox',
  {
    tenantId: text('tenant_id').notNull(),
    id: bigserial('id', { mode: 'number' }).notNull(),
    /** `finding.opened`, `finding.resolved` or `model.changed`. */
    topic: text('topic').notNull(),
    payload: jsonb('payload').$type<Record<string, unknown>>().notNull(),
    createdAt: timestamptz('created_at').notNull().defaultNow(),
    publishedAt: timestamptz('published_at'),
    /** Where in a trace this row was written, when tracing is on. The relay continues from it. */
    traceparent: text('traceparent'),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.id] }),
    index('outbox_unpublished')
      .on(t.id)
      .where(sql`${t.publishedAt} is null`),
  ],
);

/**
 * Jobs that failed on their last try. Nothing reads
 * this table to decide anything: the next scan repairs what a dead job
 * missed. It is here so a person can see what failed and run it again.
 */
export const deadLetters = pgTable(
  'dead_letters',
  {
    tenantId: text('tenant_id').notNull(),
    id: bigserial('id', { mode: 'number' }).notNull(),
    queue: text('queue').notNull(),
    jobName: text('job_name').notNull(),
    jobId: text('job_id').notNull(),
    payload: jsonb('payload').$type<unknown>().notNull(),
    error: text('error').notNull(),
    attempts: integer('attempts').notNull(),
    failedAt: timestamptz('failed_at').notNull(),
    /** The id of the `dead-letter` job that brought it. Makes storing it twice a no-op. */
    deadJobId: text('dead_job_id').notNull(),
    /** When someone put the job back on its queue with `dead:requeue`. */
    requeuedAt: timestamptz('requeued_at'),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.id] }),
    uniqueIndex('dead_letters_once').on(t.tenantId, t.deadJobId),
  ],
);

/**
 * "This check must run again." Whoever changes the model inserts a row in
 * the same transaction. Rows are only inserted and deleted, never
 * updated, so writers do not wait on each other.
 */
export const pendingChecks = pgTable(
  'pending_checks',
  {
    tenantId: text('tenant_id').notNull(),
    id: bigserial('id', { mode: 'number' }).notNull(),
    ruleId: text('rule_id').notNull(),
    requestedAt: timestamptz('requested_at').notNull().defaultNow(),
    /** `event:<id>` or `scan:<id>`; plain `event` if a change came without an event id. */
    cause: text('cause').notNull(),
    /** Where in a trace the request was made, when tracing is on. */
    traceparent: text('traceparent'),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.id] }),
    index('pending_checks_by_rule').on(t.tenantId, t.ruleId),
  ],
);

/**
 * Every table the backend writes, for the reset and for the tests' clean
 * start. A new table goes here too. The migrations' own table is not listed.
 */
export const TABLE_NAMES = [
  'resources',
  'resource_edges',
  'scans',
  'scan_slices',
  'slice_coverage',
  'findings',
  'outbox',
  'pending_checks',
  'dead_letters',
] as const;
