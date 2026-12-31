import { iamArn, objects, type ResourceTypeDef } from './resource-type.ts';

export const iamInstanceProfile: ResourceTypeDef = {
  type: 'iam:instance-profile',
  scope: 'global',
  arnOf: iamArn('instance-profile'),
  edges: (a, link) => objects(a.Roles).flatMap((role) => link.toArn('has-role', role.Arn)),
};
