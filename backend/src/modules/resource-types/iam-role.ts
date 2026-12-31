import { iamArn, objects, type ResourceTypeDef } from './resource-type.ts';

export const iamRole: ResourceTypeDef = {
  type: 'iam:role',
  scope: 'global',
  arnOf: iamArn('role'),
  // Attached policies carry their ARN. AWS-managed ones live under the
  // `aws` account (`arn:aws:iam::aws:policy/...`), so the ARN is used as given.
  edges: (a, link) =>
    objects(a.AttachedPolicies).flatMap((policy) => link.toArn('has-policy', policy.PolicyArn)),
};
