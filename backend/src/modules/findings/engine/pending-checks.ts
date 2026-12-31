import { Inject, Injectable } from '@nestjs/common';
import type { Tx } from '../../../platform/db/database.ts';
import { pendingChecks } from '../../../platform/db/schema.ts';
import { currentTraceparent } from '../../../platform/tracing/tracing.ts';
import { FINDING_RULES, type FindingRule } from '../rules/index.ts';

/**
 * Asks for checks to run again. A row in `pending_checks`
 * means "this check must run again for this tenant". It is inserted in the
 * transaction that changed the model, so the request exists exactly when
 * the change does.
 */
@Injectable()
export class PendingChecks {
  constructor(@Inject(FINDING_RULES) private readonly rules: readonly FindingRule[]) {}

  /** The checks that read any of these resource types. */
  affectedBy(changedTypes: Iterable<string>): FindingRule[] {
    const types = new Set(changedTypes);
    return this.rules.filter((rule) => rule.dependsOn.some((type) => types.has(type)));
  }

  /** After an event or refetch: the checks that read any of the changed types. */
  async requestFor(
    tx: Tx,
    tenantId: string,
    changedTypes: Iterable<string>,
    cause: string,
  ): Promise<void> {
    await this.insert(tx, tenantId, this.affectedBy(changedTypes), cause);
  }

  /** After a scan: every check, once. */
  async requestAll(tx: Tx, tenantId: string, cause: string): Promise<void> {
    await this.insert(tx, tenantId, this.rules, cause);
  }

  private async insert(
    tx: Tx,
    tenantId: string,
    rules: readonly FindingRule[],
    cause: string,
  ): Promise<void> {
    if (rules.length === 0) return;
    const traceparent = currentTraceparent();
    await tx
      .insert(pendingChecks)
      .values(rules.map((rule) => ({ tenantId, ruleId: rule.id, cause, traceparent })));
  }
}
