import { type Statement, parsePolicy, readPolicy } from './policy.ts';

/**
 * Does a policy document give full admin access?
 *
 * Admin means one statement with `Effect: Allow`, the action `*`, the
 * resource `*` and no condition. The policy's name is never looked at: a
 * policy called `AdministratorAccess` is admin only if its document says so.
 *
 * Not admin for this check: `NotAction`, a service wildcard such as `iam:*`,
 * a narrower resource, or several narrower permissions that add up to admin.
 */
export type AdminAnswer =
  { answer: 'admin'; sid: string | null } | { answer: 'not-admin' } | { answer: 'unknown' };

export function adminAccess(document: unknown): AdminAnswer {
  const policy = readPolicy(document);
  if (!policy) return { answer: 'unknown' };
  const grant = policy.statements.find(isAdminStatement);
  if (grant) return { answer: 'admin', sid: grant.sid };
  // A statement we could not read might be the one that grants it.
  return policy.unreadable > 0 ? { answer: 'unknown' } : { answer: 'not-admin' };
}

function isAdminStatement(statement: Statement): boolean {
  return (
    statement.effect === 'Allow' &&
    !statement.notAction &&
    !statement.notResource &&
    statement.condition === null &&
    // `*:*` is another spelling of every action.
    statement.actions.some((action) => action === '*' || action === '*:*') &&
    statement.resources.includes('*')
  );
}

/**
 * Who a role's trust policy lets assume it, as readable strings such as
 * `Service: lambda.amazonaws.com` or `AWS: arn:aws:iam::111122223333:root`.
 * Null when the trust policy cannot be read.
 */
export function whoCanAssume(trustPolicy: unknown): string[] | null {
  const statements = parsePolicy(trustPolicy);
  if (!statements) return null;
  const result = new Set<string>();
  for (const statement of statements) {
    if (statement.effect !== 'Allow') continue;
    if (statement.anyPrincipal) result.add('anyone');
    for (const [kind, values] of Object.entries(statement.principals)) {
      for (const value of values) result.add(`${kind}: ${value}`);
    }
  }
  return [...result].sort();
}
