import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { APP_CONFIG } from '../../../config/config.module.ts';
import type { AppConfig } from '../../../config/config.ts';
import { DATABASE, type Database, type Tx } from '../../../platform/db/database.ts';
import * as schema from '../../../platform/db/schema.ts';
import { findings, pendingChecks, resources } from '../../../platform/db/schema.ts';
import { LogEvent } from '../../../platform/logging/log-events.ts';
import { type AppLogger, LOGGER } from '../../../platform/logging/logger.ts';
import { METRICS, type Metrics } from '../../../platform/metrics/metrics.ts';
import { writeOutbox } from '../../../platform/outbox/outbox.ts';
import type { ReceivedJob } from '../../../platform/queue/job-queue.ts';
import type { EvaluateJob, FindingEventJob } from '../../../platform/queue/queues.ts';
import { DbModelReader } from '../model-reader.ts';
import { FINDING_RULES, type FindingRule } from '../rules/index.ts';
import { RESOLVED_REASON_TEXT, ResolvedReason } from '../resolved-reasons.ts';
import { compare } from './compare.ts';

/** First key of the advisory lock "one run per tenant and check". The second is a hash of both. */
const EVALUATION_LOCK = 1;
/** No single query of a run may take longer. A run that hangs would hold its check's lock for ever. */
const STATEMENT_TIMEOUT_MS = 30_000;
/**
 * Requests for a check this process does not know are left alone for this
 * long. During a deploy that adds a check, a worker still running the old
 * code must not throw away the requests the new code wrote.
 */
const UNKNOWN_RULE_GRACE_MINUTES = 15;
/** How many of the requests a run answered are named in its log line and finding events. */
const MAX_CAUSES = 20;

/** What one call of `evaluate` did. */
export type Evaluation =
  | {
      outcome: 'ran';
      /** This run. The finding events it wrote carry the same id. */
      evaluationId: string;
      violations: number;
      unknown: number;
      opened: number;
      resolved: number;
      refreshed: number;
      /** How many requests (`pending_checks` rows) this run answered. */
      answered: number;
      /** What made those requests: `scan:<scanId>` or `event:<eventId>`, the first 20. */
      causes: string[];
      /** Why resources could not be decided, with a count for each reason (the ten most common). */
      unknownReasons?: Record<string, number>;
    }
  /** Another run of the same check holds the lock. The requests stay and will be asked again. */
  | { outcome: 'busy' }
  /** Nothing asked for this check. */
  | { outcome: 'nothing-pending' }
  /** No check has this id here. Requests older than the grace period were dropped. */
  | { outcome: 'unknown-rule'; dropped: number };

/** The payload of a finding event as stored in the outbox: the job without the fields the relay adds. */
type FindingEvent = Omit<FindingEventJob, 'outboxId' | 'tenantId'>;

/**
 * Runs one check for one tenant and records what changed. The steps, all on
 * one database connection:
 *
 *   1. Take the lock for this tenant and check, or stop if a run holds it.
 *   2. Open a REPEATABLE READ transaction: everything below sees one
 *      snapshot of the database, taken after the lock was held.
 *   3. Read the requests (`pending_checks`). None: stop.
 *   4. Run the check and compare with the open findings.
 *   5. Write findings and outbox rows, delete exactly the requests read in
 *      step 3, commit.
 *   6. Release the lock.
 *
 * Why this publishes each change once: the comparison in step 4 is against
 * the open findings in the same snapshot, the lock means no other run of
 * this check is between its own steps 2 and 5, and a finding and its outbox
 * row commit together. A request that commits during a run is not in the
 * run's snapshot, is not deleted, and leads to one more run.
 */
@Injectable()
export class FindingsEngine {
  private readonly byId: Map<string, FindingRule>;

  constructor(
    @Inject(DATABASE) private readonly database: Database,
    @Inject(FINDING_RULES) rules: readonly FindingRule[],
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(LOGGER) private readonly logger: AppLogger,
    @Inject(METRICS) private readonly metrics: Metrics,
  ) {
    this.byId = new Map(rules.map((rule) => [rule.id, rule]));
  }

  /**
   * The `evaluate` job. A run that throws is tried again by the queue with
   * a growing delay; its requests are untouched, so nothing is lost while it waits.
   */
  async handle(job: ReceivedJob<EvaluateJob>): Promise<void> {
    await this.evaluate(job.data.tenantId, job.data.ruleId);
  }

  async evaluate(tenantId: string, ruleId: string): Promise<Evaluation> {
    const startedAt = Date.now();
    const rule = this.byId.get(ruleId);
    const lockKey = `${tenantId}\u001f${ruleId}`;

    // The lock is held by the connection, not by a transaction, so that it
    // is taken before the snapshot. A transaction-level lock would be taken
    // inside the transaction, and under REPEATABLE READ the snapshot could
    // then predate the previous run's commit: this run would not see the
    // findings that run opened, and would open them again.
    const client = await this.database.pool.connect();
    let broken = false;
    try {
      const lock = await client.query<{ locked: boolean }>(
        'select pg_try_advisory_lock($1, hashtext($2)) as locked',
        [EVALUATION_LOCK, lockKey],
      );
      if (!lock.rows[0]?.locked) {
        this.logger.debug(
          { event: LogEvent.EvaluationSkipped, tenantId, ruleId, reason: 'busy' },
          'evaluation skipped: another run of this check is in progress',
        );
        return { outcome: 'busy' };
      }
      let result: Evaluation;
      try {
        result = await drizzle(client, { schema }).transaction(
          (tx) => (rule ? this.run(tx, tenantId, rule) : this.dropRequests(tx, tenantId, ruleId)),
          { isolationLevel: 'repeatable read' },
        );
      } finally {
        await client
          .query('select pg_advisory_unlock($1, hashtext($2))', [EVALUATION_LOCK, lockKey])
          .catch(() => {
            // The unlock did not go through. Closing the connection releases the lock.
            broken = true;
          });
      }
      this.log(tenantId, ruleId, result, Date.now() - startedAt);
      return result;
    } catch (error) {
      // After an error the connection may be left inside a transaction or
      // still holding the lock. Close it instead of returning it to the pool.
      broken = true;
      throw error;
    } finally {
      client.release(broken);
    }
  }

  private async run(tx: Tx, tenantId: string, rule: FindingRule): Promise<Evaluation> {
    await tx.execute(sql.raw(`set local statement_timeout = ${STATEMENT_TIMEOUT_MS}`));
    const requests = await tx
      .select({ id: pendingChecks.id, cause: pendingChecks.cause })
      .from(pendingChecks)
      .where(and(eq(pendingChecks.tenantId, tenantId), eq(pendingChecks.ruleId, rule.id)))
      .orderBy(asc(pendingChecks.id));
    if (requests.length === 0) return { outcome: 'nothing-pending' };

    const model = new DbModelReader(tx, tenantId, this.config.inventory.regions);
    const result = await rule.evaluate(model);

    const open = await tx
      .select({ id: findings.id, arn: findings.resourceArn, details: findings.details })
      .from(findings)
      .where(
        and(
          eq(findings.tenantId, tenantId),
          eq(findings.ruleId, rule.id),
          eq(findings.status, 'open'),
        ),
      );
    const changes = compare(open, result);

    // The transaction's start time, so all rows of one run carry the same moment.
    // Read as a number: a raw query through Drizzle returns timestamps as text.
    const clock = await tx.execute<{ ms: string }>(
      sql`select extract(epoch from now()) * 1000 as ms`,
    );
    const now = new Date(Number(clock.rows[0]?.ms));
    const occurredAt = now.toISOString();
    // The oldest request this run answers. A run can answer several.
    const cause = requests[0]?.cause ?? null;
    const causes = [...new Set(requests.map((request) => request.cause))].slice(0, MAX_CAUSES);

    const evaluationId = randomUUID();
    for (const violation of changes.toOpen) {
      const id = randomUUID();
      await tx.insert(findings).values({
        tenantId,
        id,
        ruleId: rule.id,
        resourceArn: violation.arn,
        status: 'open',
        details: violation.details,
        openedAt: now,
        openedBy: cause,
      });
      const event: FindingEvent = {
        type: 'finding.opened',
        findingId: id,
        ruleId: rule.id,
        arn: violation.arn,
        occurredAt,
        causes,
        evaluationId,
        details: violation.details,
      };
      await writeOutbox(tx, tenantId, 'finding.opened', { ...event });
    }

    const live = await this.liveAmong(
      tx,
      tenantId,
      changes.toResolve.map((finding) => finding.arn),
    );
    for (const finding of changes.toResolve) {
      // Why it is not a violation any more: the check's reason, unless the
      // resource is gone. The table stores the number; the event has the
      // text too, and the ids the check saw.
      const isLive = live.has(finding.arn);
      const reasonCode = !isLive
        ? ResolvedReason.ResourceDeleted
        : (finding.why?.reason ?? ResolvedReason.NoLongerAViolation);
      const seen = isLive ? finding.why?.seen : undefined;
      await tx
        .update(findings)
        .set({
          status: 'resolved',
          resolvedAt: now,
          resolvedReason: reasonCode,
          resolvedBy: cause,
        })
        .where(and(eq(findings.tenantId, tenantId), eq(findings.id, finding.id)));
      const event: FindingEvent = {
        type: 'finding.resolved',
        findingId: finding.id,
        ruleId: rule.id,
        arn: finding.arn,
        occurredAt,
        reason: RESOLVED_REASON_TEXT[reasonCode],
        reasonCode,
        ...(seen !== undefined && { seen }),
        causes,
        evaluationId,
        details: finding.details,
      };
      await writeOutbox(tx, tenantId, 'finding.resolved', { ...event });
    }

    for (const refresh of changes.toRefresh) {
      await tx
        .update(findings)
        .set({ details: refresh.details })
        .where(and(eq(findings.tenantId, tenantId), eq(findings.id, refresh.id)));
    }

    // Exactly the requests read above, by id. One that arrived since is not
    // in this snapshot, stays, and leads to the next run.
    await tx.delete(pendingChecks).where(
      and(
        eq(pendingChecks.tenantId, tenantId),
        inArray(
          pendingChecks.id,
          requests.map((request) => request.id),
        ),
      ),
    );

    return {
      outcome: 'ran',
      violations: result.violations.length,
      unknown: result.unknown.length,
      opened: changes.toOpen.length,
      resolved: changes.toResolve.length,
      refreshed: changes.toRefresh.length,
      answered: requests.length,
      causes,
      evaluationId,
      ...(result.unknown.length > 0 && { unknownReasons: countReasons(result.unknown) }),
    };
  }

  /** Which of these ARNs are live resources. The others are deleted or were never stored. */
  private async liveAmong(tx: Tx, tenantId: string, arns: string[]): Promise<Set<string>> {
    if (arns.length === 0) return new Set();
    const rows = await tx
      .select({ arn: resources.arn })
      .from(resources)
      .where(
        and(
          eq(resources.tenantId, tenantId),
          inArray(resources.arn, arns),
          isNull(resources.deletedAt),
        ),
      );
    return new Set(rows.map((row) => row.arn));
  }

  /**
   * Requests for a check that was removed from the code would be asked for
   * ever, so old ones are dropped. Recent ones stay: they may belong to a
   * check that a newer worker knows (see `UNKNOWN_RULE_GRACE_MINUTES`).
   */
  private async dropRequests(tx: Tx, tenantId: string, ruleId: string): Promise<Evaluation> {
    const dropped = await tx
      .delete(pendingChecks)
      .where(
        and(
          eq(pendingChecks.tenantId, tenantId),
          eq(pendingChecks.ruleId, ruleId),
          sql`${pendingChecks.requestedAt} < now() - make_interval(mins => ${UNKNOWN_RULE_GRACE_MINUTES})`,
        ),
      )
      .returning({ id: pendingChecks.id });
    return { outcome: 'unknown-rule', dropped: dropped.length };
  }

  private log(tenantId: string, ruleId: string, result: Evaluation, durationMs: number): void {
    if (result.outcome === 'ran') {
      this.metrics.evaluationRan(ruleId, durationMs, result.opened, result.resolved);
      this.logger.info(
        { event: LogEvent.EvaluationRan, tenantId, ruleId, ...result, durationMs },
        `check ran: ${result.opened} opened, ${result.resolved} resolved, ${result.unknown} could not be decided`,
      );
    } else if (result.outcome === 'unknown-rule' && result.dropped > 0) {
      this.logger.warn(
        {
          event: LogEvent.EvaluationSkipped,
          tenantId,
          ruleId,
          reason: 'unknown-rule',
          dropped: result.dropped,
        },
        `evaluation skipped: no check has this id; ${result.dropped} request(s) older than ${UNKNOWN_RULE_GRACE_MINUTES} minutes were dropped`,
      );
    } else if (result.outcome === 'unknown-rule') {
      this.logger.debug(
        { event: LogEvent.EvaluationSkipped, tenantId, ruleId, reason: 'unknown-rule' },
        'evaluation skipped: no check has this id here; its requests are recent and were left',
      );
    } else {
      this.logger.debug(
        { event: LogEvent.EvaluationSkipped, tenantId, ruleId, reason: result.outcome },
        'evaluation skipped: nothing asked for this check',
      );
    }
  }
}

/** How many resources were undecided for each reason, so the log line stays short. */
function countReasons(unknown: { reason: string }[]): Record<string, number> {
  const counts = new Map<string, number>();
  for (const { reason } of unknown) counts.set(reason, (counts.get(reason) ?? 0) + 1);
  return Object.fromEntries([...counts].sort((a, b) => b[1] - a[1]).slice(0, 10));
}
