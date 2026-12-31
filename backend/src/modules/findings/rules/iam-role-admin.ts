import { adminAccess, whoCanAssume } from '../aws/iam-admin.ts';
import { GLOBAL } from '../../resource-types/index.ts';
import { object, objects } from '../../resource-types/resource-type.ts';
import { type Listing, type ModelResource, find } from '../model-reader.ts';
import { ResolvedReason } from '../resolved-reasons.ts';
import type { FindingRule, FullRuleResult } from './rule.ts';

/**
 * IAM roles with full admin access, and what runs with them. What counts as
 * admin is in `findings/aws/iam-admin.ts`.
 *
 * A role's policies come from two places: inline (`RolePolicyList`) and
 * attached (`AttachedPolicies`, whose documents are in the stored
 * `iam:policy` resources, AWS-managed ones included).
 */
export const iamRoleAdmin: FindingRule = {
  id: 'iam-role-admin',
  subject: 'iam:role',
  dependsOn: ['iam:role', 'iam:policy', 'iam:instance-profile', 'ec2:instance', 'lambda:function'],

  async evaluate(model) {
    const roles = await model.list('iam:role');
    const policies = await model.list('iam:policy');
    const users = usersOfRoles(
      await model.list('iam:instance-profile'),
      await model.list('ec2:instance'),
      await model.list('lambda:function'),
    );

    const result: FullRuleResult = { violations: [], unknown: [], fine: [] };
    for (const role of roles.items) {
      const { grants, unreadable } = adminGrants(role, policies);
      if (grants.length > 0) {
        result.violations.push({
          arn: role.arn,
          details: {
            grantedBy: grants,
            assumableBy: whoCanAssume(role.attributes.AssumeRolePolicyDocument),
            usedBy: users.of(role.arn),
            // False when a slice needed for `usedBy` has never been read: the list may be short.
            usedByComplete: users.complete,
          },
        });
      } else if (unreadable.length > 0) {
        // No policy we could read grants admin, and at least one could not be read.
        result.unknown.push({
          arn: role.arn,
          reason: `could not read the document of ${unreadable.join(', ')}`,
        });
      } else {
        // Both lists are arrays here: a role without one of them is unknown.
        const count = (list: unknown) => (Array.isArray(list) ? list.length : 0);
        const policyCount =
          count(role.attributes.RolePolicyList) + count(role.attributes.AttachedPolicies);
        result.fine.push({
          arn: role.arn,
          reason:
            policyCount === 0
              ? ResolvedReason.RoleHasNoPolicies
              : ResolvedReason.RolePoliciesNotAdmin,
          seen: { policies: policyCount },
        });
      }
    }
    return result;
  },
};

interface Grant {
  policy: string;
  how: 'inline' | 'attached';
  policyArn?: string;
  statementId: string | null;
}

/** The policies of a role that grant admin, and the policies whose document could not be read. */
function adminGrants(
  role: ModelResource,
  policies: Listing,
): { grants: Grant[]; unreadable: string[] } {
  const grants: Grant[] = [];
  const unreadable: string[] = [];
  // A role we hold without one of its two policy lists is one we cannot answer for.
  if (!Array.isArray(role.attributes.RolePolicyList)) unreadable.push('its inline policies');
  if (!Array.isArray(role.attributes.AttachedPolicies)) unreadable.push('its attached policies');

  for (const inline of objects(role.attributes.RolePolicyList)) {
    const name = typeof inline.PolicyName === 'string' ? inline.PolicyName : '(unnamed)';
    const access = adminAccess(inline.PolicyDocument);
    if (access.answer === 'admin') {
      grants.push({ policy: name, how: 'inline', statementId: access.sid });
    } else if (access.answer === 'unknown') {
      unreadable.push(`inline policy ${name}`);
    }
  }

  for (const attached of objects(role.attributes.AttachedPolicies)) {
    const policyArn = attached.PolicyArn;
    if (typeof policyArn !== 'string') {
      unreadable.push('an attached policy without an ARN');
      continue;
    }
    const name = typeof attached.PolicyName === 'string' ? attached.PolicyName : policyArn;
    // A role cannot have a policy attached that does not exist, so a policy
    // we do not hold means our data is behind, whether or not the policy
    // slice was ever read. Either way its document cannot be read.
    const policy = find(policies, policyArn, GLOBAL);
    const access =
      policy.state === 'found'
        ? adminAccess(policy.resource.attributes.Document)
        : ({ answer: 'unknown' } as const);
    if (access.answer === 'admin') {
      grants.push({ policy: name, how: 'attached', policyArn, statementId: access.sid });
    } else if (access.answer === 'unknown') {
      unreadable.push(`attached policy ${policyArn}`);
    }
  }

  return { grants, unreadable };
}

interface RoleUser {
  arn: string;
  type: string;
  /** For an instance: the instance profile that gives it the role. */
  through?: string;
}

/** What runs with each role: Lambdas by their `Role`, instances through their instance profile. */
function usersOfRoles(
  profiles: Listing,
  instances: Listing,
  lambdas: Listing,
): { of(roleArn: string): RoleUser[]; complete: boolean } {
  const byRole = new Map<string, RoleUser[]>();
  const add = (roleArn: string, user: RoleUser) => {
    byRole.set(roleArn, [...(byRole.get(roleArn) ?? []), user]);
  };

  for (const lambda of lambdas.items) {
    const roleArn = lambda.attributes.Role;
    if (typeof roleArn === 'string') add(roleArn, { arn: lambda.arn, type: lambda.type });
  }

  const rolesOfProfile = new Map<string, string[]>();
  for (const profile of profiles.items) {
    const roleArns = objects(profile.attributes.Roles)
      .map((entry) => entry.Arn)
      .filter((arn): arn is string => typeof arn === 'string');
    rolesOfProfile.set(profile.arn, roleArns);
  }
  for (const instance of instances.items) {
    const profileArn = object(instance.attributes.IamInstanceProfile).Arn;
    if (typeof profileArn !== 'string') continue;
    for (const roleArn of rolesOfProfile.get(profileArn) ?? []) {
      add(roleArn, { arn: instance.arn, type: instance.type, through: profileArn });
    }
  }

  return {
    // Sorted, so the same users always give the same details.
    of: (roleArn) => [...(byRole.get(roleArn) ?? [])].sort((a, b) => a.arn.localeCompare(b.arn)),
    complete: [profiles, instances, lambdas].every((listing) => listing.unread.length === 0),
  };
}
