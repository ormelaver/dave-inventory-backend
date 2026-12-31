import { object, type ResourceTypeDef } from './resource-type.ts';

export const lambdaFunction: ResourceTypeDef = {
  type: 'lambda:function',
  scope: 'regional',
  arnOf: (name, place) => `arn:aws:lambda:${place.region}:${place.accountId}:function:${name}`,
  edges: (a, link) => {
    // VpcConfig is present only for functions that run inside a VPC.
    const vpc = object(a.VpcConfig);
    const ids = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
    return [
      ...link.toArn('runs-as', a.Role),
      ...link.toId('in-vpc', 'ec2:vpc', vpc.VpcId),
      ...ids(vpc.SubnetIds).flatMap((id) => link.toId('in-subnet', 'ec2:subnet', id)),
      ...ids(vpc.SecurityGroupIds).flatMap((id) =>
        link.toId('uses-security-group', 'ec2:security-group', id),
      ),
    ];
  },
};
