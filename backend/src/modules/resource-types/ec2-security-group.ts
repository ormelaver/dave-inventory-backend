import { ec2Arn, type ResourceTypeDef } from './resource-type.ts';

export const ec2SecurityGroup: ResourceTypeDef = {
  type: 'ec2:security-group',
  scope: 'regional',
  arnOf: ec2Arn('security-group'),
  edges: (a, link) => link.toId('in-vpc', 'ec2:vpc', a.VpcId),
};
