import { type Json, type Statement, appliesToAnyone, asStrings, readPolicy } from './policy.ts';
import { ResolvedReason } from '../resolved-reasons.ts';

/**
 * Is a bucket public through its bucket policy?
 *
 * Public means: the policy has an `Allow` statement for anyone (`"*"`,
 * `{"AWS": "*"}` or `NotPrincipal`) with no condition that narrows who can
 * use it, and the bucket's `RestrictPublicBuckets` setting is not on.
 *
 * Not looked at: ACLs (the simulator has no ACL field), account-level Block
 * Public Access, and `Deny` statements that might take the access away
 * again. Names and tags are never read.
 *
 * When unsure, the answer leans to "public": a finding someone looks at and
 * closes costs less than a public bucket nobody was told about.
 */
/** Why a bucket is not public: one of the three numbers the bucket check resolves a finding with. */
type NotPublicReason =
  | typeof ResolvedReason.BucketHasNoPolicy
  | typeof ResolvedReason.BucketPolicyNotOpen
  | typeof ResolvedReason.BucketPublicAccessRestricted;

export type BucketExposure =
  | { answer: 'public'; statements: PublicStatement[] }
  | { answer: 'not-public'; reason: NotPublicReason }
  | { answer: 'unknown'; reason: string };

export interface PublicStatement {
  sid: string | null;
  actions: string[];
  resources: string[];
}

/**
 * Condition keys that tie a statement to a fixed caller or network. A
 * statement is not open to the world when one of these is compared, with a
 * plain positive operator, against values that are all specific. Anything
 * else leaves it public:
 *   - another key (a referer, TLS, a date);
 *   - a negated operator (`StringNotEquals`): everyone except some;
 *   - `…IfExists` and `ForAllValues:…`: true when the request has no such
 *     key, which is the case for a request from the internet;
 *   - `Null`: only tests whether the key is present;
 *   - a value that is open (`*`, `0.0.0.0/0`) or holds a wildcard.
 *
 * Not caught: a set of ranges that together cover every address, such as
 * `0.0.0.0/1` with `128.0.0.0/1`.
 */
const NARROWING_KEYS = new Set([
  'aws:sourceip',
  'aws:sourcevpc',
  'aws:sourcevpce',
  'aws:sourcearn',
  'aws:sourceaccount',
  'aws:sourceowner',
  'aws:principalorgid',
  'aws:principalorgpaths',
  'aws:principalaccount',
  'aws:principalarn',
  's3:dataaccesspointaccount',
  's3:dataaccesspointarn',
]);

/** Values that narrow nothing. */
const OPEN_VALUES = new Set(['*', '0.0.0.0/0', '::/0']);

export function narrowsWhoCanUseIt(condition: Statement['condition']): boolean {
  if (!condition) return false;
  for (const [operator, keys] of Object.entries(condition)) {
    if (
      /not/i.test(operator) ||
      /^null$/i.test(operator) ||
      /ifexists$/i.test(operator) ||
      /^forallvalues:/i.test(operator)
    ) {
      continue;
    }
    for (const [key, value] of Object.entries(keys)) {
      if (!NARROWING_KEYS.has(key.toLowerCase())) continue;
      const values = asStrings(value);
      if (values && values.length > 0 && values.every(isSpecific)) return true;
    }
  }
  return false;
}

/** A condition value that names something definite: not open, and without a wildcard. */
const isSpecific = (value: string): boolean => !OPEN_VALUES.has(value) && !/[*?]/.test(value);

export function bucketExposure(attributes: Json): BucketExposure {
  // `Policy: null` is the simulator's way of saying "no policy". A bucket
  // without the field at all is one we have not been told about.
  if (!('Policy' in attributes) || attributes.Policy === undefined) {
    return { answer: 'unknown', reason: 'the bucket has no Policy field' };
  }
  if (attributes.Policy === null || attributes.Policy === '') {
    return { answer: 'not-public', reason: ResolvedReason.BucketHasNoPolicy };
  }
  const policy = readPolicy(attributes.Policy);
  if (!policy) return { answer: 'unknown', reason: 'the bucket policy could not be read' };

  const open = policy.statements.filter(
    (statement) =>
      statement.effect === 'Allow' &&
      appliesToAnyone(statement) &&
      !narrowsWhoCanUseIt(statement.condition),
  );
  if (open.length === 0) {
    // A statement we could not read might be the one that opens the bucket.
    return policy.unreadable > 0
      ? { answer: 'unknown', reason: 'a statement of the bucket policy could not be read' }
      : { answer: 'not-public', reason: ResolvedReason.BucketPolicyNotOpen };
  }

  // RestrictPublicBuckets cuts off public access granted by a policy.
  // BlockPublicPolicy does not: it only stops new public policies from being
  // saved, and this one is already there.
  const block = attributes.PublicAccessBlock;
  if (typeof block === 'object' && block !== null && 'RestrictPublicBuckets' in block) {
    if (block.RestrictPublicBuckets === true) {
      return {
        answer: 'not-public',
        reason: ResolvedReason.BucketPublicAccessRestricted,
      };
    }
  }

  return {
    answer: 'public',
    statements: open.map(({ sid, actions, resources }) => ({ sid, actions, resources })),
  };
}
