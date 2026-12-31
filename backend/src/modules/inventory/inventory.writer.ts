import { Inject, Injectable } from '@nestjs/common';
import type { Tx } from '../../platform/db/database.ts';
import { LogEvent } from '../../platform/logging/log-events.ts';
import { type AppLogger, LOGGER } from '../../platform/logging/logger.ts';
import { METRICS, type Metrics } from '../../platform/metrics/metrics.ts';
import { writeModelChanged } from '../../platform/outbox/outbox.ts';
import { PendingChecks } from '../findings/engine/pending-checks.ts';
import { edgesOf, resourceType } from '../resource-types/index.ts';
import { type Decision, type Input, type Stored, decide } from './decide.ts';
import { type Content, diffContent } from './diff.ts';
import {
  type ResourceRow,
  type Source,
  type SweptRow,
  findForUpdate,
  lockArns,
  replaceEdges,
  stampHeard,
  stampSeen,
  sweepUnseen,
  toStored,
  writeLive,
  writeTombstone,
} from './inventory.repository.ts';
import { type Resource, type ResourceIdentity, identityOf } from './resource.ts';

/** One piece of news about one ARN, ready to be applied. */
export interface Change {
  identity: ResourceIdentity;
  input: Input;
  /** The resource's modification time: `lastModified` of a snapshot, `occurredAt` of an event. */
  lastModified: Date | null;
}

/** What applying one `Change` did. */
export interface Applied {
  identity: ResourceIdentity;
  input: Input;
  decision: Decision;
  /** True when the stored resource changed, appeared or was marked deleted. */
  changed: boolean;
  /** The version stored before this change, if there was a row. */
  versionBefore: number | null;
  /** What was stored before this change. */
  before: Stored;
  /** The type stored before this change, if there was a row. */
  typeBefore: string | null;
}

export interface ApplyOptions {
  /** For scan pages: the scan that listed these resources. */
  scanId?: string;
  /** For events and refetches: the event id, recorded on a deletion. */
  eventId?: string;
}

/**
 * Wraps a full resource as a snapshot `Change`. `at` is when the event says
 * the change happened, or, for a scan or refetch, when the request was sent.
 */
export function snapshotChange(
  resource: Resource,
  origin: 'scan' | 'refetch' | 'event',
  at?: Date,
): Change {
  return {
    identity: identityOf(resource),
    input: {
      kind: 'snapshot',
      origin,
      version: resource.version,
      attributes: resource.attributes,
      tags: resource.tags,
      ...(origin === 'event' ? { occurredAt: at } : { readAt: at }),
    },
    lastModified: resource.lastModified ? new Date(resource.lastModified) : null,
  };
}

/**
 * The one write path of the model. Scan pages, events
 * and refetches all come through `apply`, which locks the ARNs, reads what
 * is stored, asks `decide()` and performs the answer in the caller's
 * transaction.
 *
 * When an event or refetch changed the model, the same transaction asks for
 * the checks that read the changed types to run again. A scan page does
 * not: the scan asks for every check once, when it ends.
 *
 * Every call that changed something also writes one `model.changed` outbox
 * row with the ARNs, which is what feeds the graph copy.
 */
@Injectable()
export class InventoryWriter {
  constructor(
    @Inject(LOGGER) private readonly logger: AppLogger,
    @Inject(METRICS) private readonly metrics: Metrics,
    @Inject(PendingChecks) private readonly pendingChecks: PendingChecks,
  ) {}

  async apply(
    tx: Tx,
    tenantId: string,
    changes: Change[],
    options: ApplyOptions = {},
  ): Promise<Applied[]> {
    // The steps below assume one change per ARN. If a list names an ARN
    // twice, the repeats are applied afterwards, in order.
    const first: Change[] = [];
    const repeats: Change[] = [];
    const seen = new Set<string>();
    for (const change of changes) {
      (seen.has(change.identity.arn) ? repeats : first).push(change);
      seen.add(change.identity.arn);
    }

    const arns = first.map((change) => change.identity.arn);
    await lockArns(tx, tenantId, arns);
    const rows = await findForUpdate(tx, tenantId, arns);

    const results: Applied[] = [];
    const untouched: string[] = []; // rows that exist and were not rewritten
    for (const change of first) {
      const row = rows.get(change.identity.arn);
      const before = toStored(row);
      const decision = decide(before, change.input);
      const changed = await this.perform(tx, tenantId, change, decision, row, options);
      if (row && !changed) untouched.push(row.arn);
      results.push({
        identity: change.identity,
        input: change.input,
        decision,
        changed,
        versionBefore: row?.version ?? null,
        before,
        typeBefore: row?.type ?? null,
      });
    }

    // Even when nothing changed, a scan listing counts as "seen" and anything
    // else counts as "heard". The deletion sweep depends on both.
    const scanChange = first.some(
      (change) => change.input.kind === 'snapshot' && change.input.origin === 'scan',
    );
    if (scanChange && options.scanId) await stampSeen(tx, tenantId, untouched, options.scanId);
    if (!scanChange) {
      await stampHeard(tx, tenantId, untouched);
      const changedTypes = results.filter((result) => result.changed).flatMap(typesOf);
      if (changedTypes.length > 0) {
        const cause = options.eventId ? `event:${options.eventId}` : 'event';
        await this.pendingChecks.requestFor(tx, tenantId, changedTypes, cause);
      }
    }

    // For the graph copy: one outbox row naming what this call changed.
    await writeModelChanged(
      tx,
      tenantId,
      results.filter((result) => result.changed).map((result) => result.identity.arn),
    );

    if (repeats.length > 0) results.push(...(await this.apply(tx, tenantId, repeats, options)));
    return results;
  }

  /** Carries out one decision. Returns whether the model changed. */
  private async perform(
    tx: Tx,
    tenantId: string,
    change: Change,
    decision: Decision,
    row: ResourceRow | undefined,
    options: ApplyOptions,
  ): Promise<boolean> {
    const { identity, input } = change;
    switch (decision.action) {
      case 'store': {
        if (input.kind !== 'snapshot') throw new Error('only a snapshot can be stored');
        const fromScan = input.origin === 'scan';
        await writeLive(tx, tenantId, {
          identity,
          version: input.version,
          attributes: input.attributes,
          tags: input.tags,
          lastModified: change.lastModified,
          source: input.origin,
          scanId: fromScan ? (options.scanId ?? null) : null,
          heard: !fromScan,
        });
        await replaceEdges(
          tx,
          tenantId,
          identity.arn,
          edgesOf({ ...identity, attributes: input.attributes }),
        );
        return true;
      }
      case 'merge': {
        if (input.kind !== 'change' || !row) throw new Error('a merge needs a stored resource');
        // The event names only the ARN; everything else stays as stored.
        const stored: ResourceIdentity = {
          arn: row.arn,
          type: row.type,
          region: row.region,
          accountId: row.awsAccountId,
          id: row.resourceId,
        };
        await writeLive(tx, tenantId, {
          identity: stored,
          version: input.version,
          attributes: decision.attributes,
          tags: row.tags,
          lastModified: change.lastModified,
          source: 'merge',
          scanId: null,
          heard: true,
        });
        await replaceEdges(
          tx,
          tenantId,
          row.arn,
          edgesOf({ ...stored, attributes: decision.attributes }),
        );
        return true;
      }
      case 'delete':
      case 'mark-absent': {
        const source: Source = input.kind === 'absence' ? 'refetch' : 'event';
        await writeTombstone(tx, tenantId, {
          identity: row
            ? { ...identity, type: row.type, region: row.region, id: row.resourceId }
            : identity,
          version: decision.version,
          reason: decision.action === 'delete' ? 'event' : 'fetch-404',
          deletedBy: options.eventId ?? null,
          absentSince: input.kind === 'absence' ? input.observedAt : null,
          source,
        });
        return true;
      }
      case 'refetch':
      case 'ignore':
        return false;
    }
  }

  /**
   * The deletion sweep at the end of a scan: marks as gone the live
   * resources of the slices that scan read in full and that it did not list
   * (see `sweepUnseen`). The caller decides whether the scan may delete at all.
   */
  async sweep(tx: Tx, tenantId: string, scanId: string): Promise<SweptRow[]> {
    const swept = await sweepUnseen(tx, tenantId, scanId);
    await writeModelChanged(
      tx,
      tenantId,
      swept.map((row) => row.arn),
    );
    return swept;
  }

  /**
   * Asks for every check to run. A scan calls this in the transaction that
   * ends it, finished or abandoned: its pages changed the model without
   * asking, and this is the one request that answers them all.
   */
  requestAllChecks(tx: Tx, tenantId: string, scanId: string): Promise<void> {
    return this.pendingChecks.requestAll(tx, tenantId, `scan:${scanId}`);
  }

  /** Logs and counts each resource a sweep removed. Call it after the transaction has committed. */
  logSwept(tenantId: string, scanId: string, swept: SweptRow[]): void {
    for (const row of swept) {
      this.metrics.resourceDeleted('scan');
      this.logger.info(
        {
          event: LogEvent.ResourceDeleted,
          tenantId,
          arn: row.arn,
          resourceType: row.type,
          region: row.region,
          scanId,
          reason: 'scan',
          version: row.version,
        },
        'resource deleted: the scan read its slice in full and did not list it',
      );
    }
  }

  /**
   * Logs what a batch did to the model: what a scan found changed, and
   * deletions, corrections and unknown types. Call it after the transaction
   * has committed.
   */
  logOutcomes(tenantId: string, results: Applied[], options: ApplyOptions = {}): void {
    for (const result of results) {
      const base = {
        tenantId,
        arn: result.identity.arn,
        resourceType: result.identity.type,
        scanId: options.scanId,
        eventId: options.eventId,
      };
      const { decision } = result;
      if (options.scanId && result.changed) {
        // An event's or fetch's own line says what it changed (`changeFields`).
        // A resource stored for the first time is logged at debug level: the
        // first scan would write one line for each resource of the account.
        const level = result.versionBefore === null ? 'debug' : 'info';
        this.logger[level](
          {
            event: LogEvent.ScanFoundChange,
            ...base,
            version: 'version' in result.input ? result.input.version : null,
            storedVersion: result.versionBefore,
            ...contentFields(result),
          },
          result.before.state === 'live'
            ? 'the scan found a changed resource'
            : 'the scan found a new resource',
        );
      }
      if (decision.action === 'delete' || decision.action === 'mark-absent') {
        const reason = decision.action === 'delete' ? 'event' : 'fetch-404';
        this.metrics.resourceDeleted(reason);
        this.logger.info(
          {
            event: LogEvent.ResourceDeleted,
            ...base,
            reason,
            version: decision.version,
          },
          reason === 'event'
            ? 'resource deleted: a resource.deleted event said so'
            : 'resource deleted: a fetch returned 404',
        );
      }
      if (decision.action === 'store' && decision.corrected) {
        this.logger.warn(
          {
            event: LogEvent.ResourceCorrected,
            ...base,
            version: result.input.kind === 'snapshot' ? result.input.version : undefined,
          },
          'stored content differed from the simulator at the same version; replaced',
        );
      }
      if (decision.action === 'store' && !resourceType(result.identity.type)) {
        this.logger.warn(
          { event: LogEvent.ResourceTypeUnknown, ...base },
          'resource type is not registered; stored without relationships',
        );
      }
    }
  }

  /**
   * What one news item did to the model, as fields for the log line that says
   * what became of it: `changed` (each field before and after), `resource`
   * (as stored now) and `checks` (the checks it asked for). Empty when
   * nothing changed; only `checks` after a deletion.
   */
  changeFields(result: Applied): { changed?: object; resource?: Content; checks?: string[] } {
    if (!result.changed) return {};
    return {
      checks: this.pendingChecks.affectedBy(typesOf(result)).map((rule) => rule.id),
      ...contentFields(result),
    };
  }
}

/**
 * Both the type we had stored and the type the news gives. They are the same
 * unless an event names the wrong type, and then both sets of checks look.
 */
function typesOf(result: Applied): string[] {
  return result.typeBefore ? [result.typeBefore, result.identity.type] : [result.identity.type];
}

/** What is stored after this change, or null if it stored no content. */
function contentAfter({ decision, input, before }: Applied): Content | null {
  if (decision.action === 'store' && input.kind === 'snapshot') {
    return { attributes: input.attributes, tags: input.tags };
  }
  if (decision.action === 'merge' && before.state === 'live') {
    return { attributes: decision.attributes, tags: before.tags };
  }
  return null;
}

/** `changed` is absent when the resource was not there before. */
function contentFields(result: Applied): { changed?: object; resource?: Content } {
  const after = contentAfter(result);
  if (!after) return {};
  const { before } = result;
  return {
    ...(before.state === 'live' && { changed: diffContent(before, after) }),
    resource: after,
  };
}
