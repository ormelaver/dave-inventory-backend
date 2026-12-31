import { object, objects, type ResourceTypeDef } from './resource-type.ts';

export const rdsDbInstance: ResourceTypeDef = {
  type: 'rds:db-instance',
  scope: 'regional',
  arnOf: (id, place) => `arn:aws:rds:${place.region}:${place.accountId}:db:${id}`,
  edges: (a, link) => {
    const subnetGroup = object(a.DBSubnetGroup);
    return [
      ...link.toId('in-vpc', 'ec2:vpc', subnetGroup.VpcId),
      ...objects(subnetGroup.Subnets).flatMap((subnet) =>
        link.toId('in-subnet', 'ec2:subnet', subnet.SubnetIdentifier),
      ),
      ...objects(a.VpcSecurityGroups).flatMap((group) =>
        link.toId('uses-security-group', 'ec2:security-group', group.VpcSecurityGroupId),
      ),
    ];
  },
};
