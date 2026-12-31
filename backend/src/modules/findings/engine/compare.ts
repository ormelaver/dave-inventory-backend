import type { Json } from '../model-reader.ts';
import type { Fine, RuleResult, Violation } from '../rules/rule.ts';

/** An open finding, as far as the comparison needs it. */
export interface OpenFinding {
  id: string;
  arn: string;
  details: Json;
}

/** What one run of a check changes. */
export interface Changes {
  /** Violations with no open finding: each becomes a finding and one `finding.opened`. */
  toOpen: Violation[];
  /**
   * Open findings whose resource is no longer a violation: each is resolved
   * with one `finding.resolved`. `why` is the check's reason for calling the
   * resource fine as it is now; absent when the check did not list the
   * resource, which is the case when it was deleted.
   */
  toResolve: (OpenFinding & { why?: Omit<Fine, 'arn'> })[];
  /** Open findings that stay open with other details. No event. */
  toRefresh: { id: string; details: Json }[];
  /** Open findings left exactly as they are, including those the check could not decide. */
  unchanged: number;
}

/**
 * Compares a check's result with its open findings. Pure: the same inputs
 * always give the same changes, which is why
 * running a check twice publishes nothing the second time.
 *
 *   open finding?   check says    →
 *   no              violation     open it
 *   yes             violation     keep; refresh details if they differ
 *   yes             unknown       keep as it is
 *   yes             fine, or in   resolve it, with the reason the check gave
 *                   no list
 *   no              unknown       nothing
 */
export function compare(open: OpenFinding[], result: RuleResult): Changes {
  // If a check names an ARN twice, the first answer counts.
  const violations = new Map<string, Violation>();
  for (const violation of result.violations) {
    if (!violations.has(violation.arn)) violations.set(violation.arn, violation);
  }
  const undecided = new Set(result.unknown.map((item) => item.arn));
  const fine = new Map<string, Omit<Fine, 'arn'>>();
  for (const { arn, ...why } of result.fine ?? []) {
    if (!fine.has(arn)) fine.set(arn, why);
  }
  const openArns = new Set(open.map((finding) => finding.arn));

  const changes: Changes = { toOpen: [], toResolve: [], toRefresh: [], unchanged: 0 };
  for (const violation of violations.values()) {
    if (!openArns.has(violation.arn)) changes.toOpen.push(violation);
  }
  for (const finding of open) {
    const violation = violations.get(finding.arn);
    if (violation) {
      if (canonical(violation.details) === canonical(finding.details)) changes.unchanged += 1;
      else changes.toRefresh.push({ id: finding.id, details: violation.details });
    } else if (undecided.has(finding.arn)) {
      changes.unchanged += 1;
    } else {
      const why = fine.get(finding.arn);
      changes.toResolve.push(why === undefined ? finding : { ...finding, why });
    }
  }
  return changes;
}

/** JSON with object keys in a fixed order. Postgres `jsonb` does not keep key order, so plain JSON cannot be compared. */
export function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, inner: unknown) =>
    typeof inner === 'object' && inner !== null && !Array.isArray(inner)
      ? Object.fromEntries(Object.entries(inner).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : inner,
  );
}
