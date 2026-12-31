import type { Json, ModelReader } from '../model-reader.ts';
import type { ResolvedReasonCode } from '../resolved-reasons.ts';

/**
 * One kind of problem. To add one, write a file in
 * this folder and add it to the list in `index.ts`.
 *
 * Words: the README calls this a check. In the code the definition is a
 * rule, a request to run it is a row in `pending_checks`, and one run of it
 * is an evaluation.
 */
export interface FindingRule {
  /** Stored on every finding, for example `s3-bucket-public`. Never change it once findings exist. */
  id: string;
  /** The resource type findings are raised on. */
  subject: string;
  /** The check runs again when a resource of any of these types changes. Must include every type it lists. */
  dependsOn: string[];
  /** Reads the model and answers for every resource of the subject type. No other side effects. */
  evaluate(model: ModelReader): Promise<RuleResult>;
}

/**
 * Every resource of the subject type ends in one of the three lists. One in
 * `unknown` could not be decided: no finding opens for it, and one that is
 * already open stays open. One in `fine` is not a violation, and says why:
 * when it had an open finding, that reason is stored as the reason the
 * finding was resolved.
 *
 * A resource in no list is treated as fine without a reason.
 */
export interface RuleResult {
  violations: Violation[];
  unknown: Undecided[];
  fine?: Fine[];
}

/** A result with all three lists, as the checks in this folder build it. */
export type FullRuleResult = Required<RuleResult>;

export interface Violation {
  arn: string;
  /** What the check saw, for whoever reads the finding. */
  details: Json;
}

export interface Undecided {
  arn: string;
  reason: string;
}

export interface Fine {
  arn: string;
  /** Which of the check's conditions makes this resource fine: a number from `resolved-reasons.ts`. */
  reason: ResolvedReasonCode;
  /** The ids behind the reason, for example the instance a volume is attached to. For the log. */
  seen?: Json;
}
