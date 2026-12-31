import { ec2Arn, type ResourceTypeDef } from './resource-type.ts';

export const ec2Subnet: ResourceTypeDef = {
  type: 'ec2:subnet',
  scope: 'regional',
  arnOf: ec2Arn('subnet'),
  edges: (a, link) => link.toId('in-vpc', 'ec2:vpc', a.VpcId),
};
