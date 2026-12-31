import { ec2Arn, object, objects, type ResourceTypeDef } from './resource-type.ts';

export const ec2Instance: ResourceTypeDef = {
  type: 'ec2:instance',
  scope: 'regional',
  arnOf: ec2Arn('instance'),
  edges: (a, link) => [
    ...link.toId('in-subnet', 'ec2:subnet', a.SubnetId),
    ...link.toId('in-vpc', 'ec2:vpc', a.VpcId),
    ...objects(a.SecurityGroups).flatMap((group) =>
      link.toId('uses-security-group', 'ec2:security-group', group.GroupId),
    ),
    ...objects(a.BlockDeviceMappings).flatMap((mapping) =>
      link.toId('has-volume', 'ec2:volume', object(mapping.Ebs).VolumeId),
    ),
    // The instance names its profile by ARN.
    ...link.toArn('uses-instance-profile', object(a.IamInstanceProfile).Arn),
  ],
};
