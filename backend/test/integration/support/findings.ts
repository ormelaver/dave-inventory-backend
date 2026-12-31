import { and, asc, eq, isNull, ne } from 'drizzle-orm';
import { PendingChecks } from '../../../src/modules/findings/engine/pending-checks.ts';
import type { FindingRule, RuleResult } from '../../../src/modules/findings/rules/index.ts';
import { findings, outbox, pendingChecks } from '../../../src/platform/db/schema.ts';
import { LogEvent } from '../../../src/platform/logging/log-events.ts';
import { QUEUE_NAMES, type QueueName } from '../../../src/platform/queue/queues.ts';
import { type TestSystem, queueIdle } from './harness.ts';
import { until } from './until.ts';

/** Reads and helpers for the findings tests. */

export async function findingRows(system: TestSystem, ruleId?: string) {
  return system.database.db
    .select()
    .from(findings)
    .where(
      and(eq(findings.tenantId, system.tenantId), ruleId ? eq(findings.ruleId, ruleId) : undefined),
    )
    .orderBy(asc(findings.openedAt), asc(findings.resourceArn));
}

/** The ARNs with an open finding of this check, sorted. */
export async function openFindings(system: TestSystem, ruleId: string): Promise<string[]> {
  const rows = await findingRows(system, ruleId);
  return rows
    .filter((row) => row.status === 'open')
    .map((row) => row.resourceArn)
    .sort();
}

export async function pendingRows(system: TestSystem) {
  return system.database.db.select().from(pendingChecks).orderBy(asc(pendingChecks.id));
}

/**
 * The outbox rows, without those for the graph copy (`model.changed`):
 * every model change writes one, and these tests are about findings.
 */
export async function outboxRows(system: TestSystem) {
  return system.database.db
    .select()
    .from(outbox)
    .where(ne(outbox.topic, 'model.changed'))
    .orderBy(asc(outbox.id));
}

/** What the consumer logged, in order: `finding.opened s3-bucket-public arn:…`. */
export function findingEvents(system: TestSystem): string[] {
  return system.logger.lines
    .filter(
      (line) => line.event === LogEvent.FindingOpened || line.event === LogEvent.FindingResolved,
    )
    .map((line) => `${line.event} ${String(line.ruleId)} ${String(line.arn)}`);
}

/** The `evaluation.ran` lines, optionally of one check. */
export function runs(system: TestSystem, ruleId?: string) {
  return system.logger
    .of(LogEvent.EvaluationRan)
    .filter((line) => ruleId === undefined || line.ruleId === ruleId);
}

/**
 * Waits until the findings pipeline has nothing left to do: no request for
 * a check, no unpublished outbox row, and no evaluation or finding event
 * waiting or running. Needs a relay that is running.
 */
export async function settled(system: TestSystem): Promise<void> {
  const idle = (queue: QueueName) => queueIdle(system, queue);
  await until(
    async () => {
      if ((await pendingRows(system)).length > 0) return false;
      const unpublished = await system.database.db
        .select({ id: outbox.id })
        .from(outbox)
        .where(isNull(outbox.publishedAt));
      if (unpublished.length > 0) return false;
      return (await idle(QUEUE_NAMES.evaluate)) && (await idle(QUEUE_NAMES.findingEvents));
    },
    15_000,
    'the checks to run and their events to be consumed',
  );
}

/** Asks for these checks to run, as a scan does when it ends. */
export async function request(
  system: TestSystem,
  rules: readonly FindingRule[],
  cause = 'test',
): Promise<void> {
  await system.database.transaction((tx) =>
    new PendingChecks(rules).requestAll(tx, system.tenantId, cause),
  );
}

/** A check whose answer the test sets. */
export function scriptedRule(id: string, dependsOn: string[] = ['s3:bucket']) {
  const script: { result: RuleResult; failures: number } = {
    result: { violations: [], unknown: [] },
    /** The next this many runs throw. */
    failures: 0,
  };
  const rule: FindingRule = {
    id,
    subject: dependsOn[0] ?? 's3:bucket',
    dependsOn,
    evaluate() {
      if (script.failures > 0) {
        script.failures -= 1;
        return Promise.reject(new Error('the check crashed'));
      }
      return Promise.resolve(script.result);
    },
  };
  return { rule, script };
}

/**
 * Wraps a check so a test can stop it after it has read the model and
 * before it returns: the moment in which other changes can commit.
 */
export function gated(rule: FindingRule) {
  let gate: Promise<void> | null = null;
  let open: () => void = () => undefined;
  const state = {
    /** How many runs have read the model so far. */
    entered: 0,
    rule: {
      ...rule,
      async evaluate(model) {
        const result = await rule.evaluate(model);
        state.entered += 1;
        if (gate) await gate;
        return result;
      },
    } satisfies FindingRule,
    /** Runs from now on stop after reading, until `release`. */
    hold() {
      gate = new Promise<void>((resolve) => (open = resolve));
    },
    release() {
      gate = null;
      open();
    },
  };
  return state;
}
