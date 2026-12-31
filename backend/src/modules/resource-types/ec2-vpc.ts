import { ec2Arn, type ResourceTypeDef } from './resource-type.ts';

export const ec2Vpc: ResourceTypeDef = {
  type: 'ec2:vpc',
  scope: 'regional',
  arnOf: ec2Arn('vpc'),
  edges: () => [],
};
