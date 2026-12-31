import { ec2Arn, type ResourceTypeDef } from './resource-type.ts';

/** An Elastic IP. Its ARN uses `elastic-ip/` and the allocation id. */
export const ec2Address: ResourceTypeDef = {
  type: 'ec2:address',
  scope: 'regional',
  arnOf: ec2Arn('elastic-ip'),
  // An address can also sit on a network interface; interfaces are not a
  // type we store, so only the instance is linked.
  edges: (a, link) => link.toId('associated-with', 'ec2:instance', a.InstanceId),
};
