import { iamArn, type ResourceTypeDef } from './resource-type.ts';

export const iamPolicy: ResourceTypeDef = {
  type: 'iam:policy',
  scope: 'global',
  arnOf: iamArn('policy'),
  edges: () => [],
};
