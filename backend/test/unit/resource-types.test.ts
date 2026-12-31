import { describe, expect, it } from 'vitest';
import {
  RESOURCE_TYPES,
  allSlices,
  edgesOf,
  resourceType,
  sliceRegionOf,
} from '../../src/modules/resource-types/index.ts';

const place = { region: 'eu-west-1', accountId: '111122223333' };
const ec2 = (noun: string, id: string) => `arn:aws:ec2:eu-west-1:111122223333:${noun}/${id}`;
const edges = (type: string, attributes: Record<string, unknown>) =>
  edgesOf({ type, attributes, ...place }).map((edge) => `${edge.kind} ${edge.dstArn}`);

describe('the registry', () => {
  it('lists 10 regional and 4 global types, which makes 34 slices over 3 regions', () => {
    expect(RESOURCE_TYPES.filter((def) => def.scope === 'regional')).toHaveLength(10);
    expect(RESOURCE_TYPES.filter((def) => def.scope === 'global')).toHaveLength(4);
    const slices = allSlices(['us-east-1', 'eu-west-1', 'ap-southeast-2']);
    expect(slices).toHaveLength(34);
    expect(slices).toContainEqual({ type: 's3:bucket', region: 'global' });
    expect(slices).toContainEqual({ type: 'ec2:volume', region: 'eu-west-1' });
    expect(slices.filter((slice) => slice.type === 'iam:role')).toHaveLength(1);
  });

  it('puts a bucket in the global slice although it has its own region', () => {
    expect(sliceRegionOf('s3:bucket', 'eu-west-1')).toBe('global');
    expect(sliceRegionOf('ec2:instance', 'eu-west-1')).toBe('eu-west-1');
    expect(sliceRegionOf('made:up', 'eu-west-1')).toBe('eu-west-1');
  });

  it('builds the ARNs the simulator uses', () => {
    expect(resourceType('ec2:address')?.arnOf('eipalloc-1', place)).toBe(
      ec2('elastic-ip', 'eipalloc-1'),
    );
    expect(resourceType('rds:db-instance')?.arnOf('db1', place)).toBe(
      'arn:aws:rds:eu-west-1:111122223333:db:db1',
    );
    expect(resourceType('lambda:function')?.arnOf('fn', place)).toBe(
      'arn:aws:lambda:eu-west-1:111122223333:function:fn',
    );
    expect(resourceType('s3:bucket')?.arnOf('b', place)).toBe('arn:aws:s3:::b');
    expect(resourceType('iam:role')?.arnOf('r', place)).toBe('arn:aws:iam::111122223333:role/r');
  });
});

// Attribute shapes below are copied from the simulator's API on 2026-12-29.
describe('relationships read from attributes', () => {
  it('instance: subnet, VPC, security groups, volumes and instance profile', () => {
    expect(
      edges('ec2:instance', {
        SubnetId: 'subnet-1',
        VpcId: 'vpc-1',
        SecurityGroups: [{ GroupId: 'sg-1' }, { GroupId: 'sg-2' }],
        BlockDeviceMappings: [{ DeviceName: '/dev/xvda', Ebs: { VolumeId: 'vol-1' } }],
        IamInstanceProfile: { Arn: 'arn:aws:iam::111122223333:instance-profile/app', Id: 'AIPA1' },
      }),
    ).toEqual([
      `in-subnet ${ec2('subnet', 'subnet-1')}`,
      `in-vpc ${ec2('vpc', 'vpc-1')}`,
      `uses-security-group ${ec2('security-group', 'sg-1')}`,
      `uses-security-group ${ec2('security-group', 'sg-2')}`,
      `has-volume ${ec2('volume', 'vol-1')}`,
      'uses-instance-profile arn:aws:iam::111122223333:instance-profile/app',
    ]);
  });

  it('route table: VPC, associated subnets and internet gateways, not the local route', () => {
    expect(
      edges('ec2:route-table', {
        VpcId: 'vpc-1',
        Associations: [
          { RouteTableAssociationId: 'rtbassoc-1', Main: true },
          { RouteTableAssociationId: 'rtbassoc-2', SubnetId: 'subnet-1', Main: false },
        ],
        Routes: [
          { DestinationCidrBlock: '10.0.0.0/16', GatewayId: 'local', State: 'active' },
          { DestinationCidrBlock: '0.0.0.0/0', GatewayId: 'igw-1', State: 'active' },
        ],
      }),
    ).toEqual([
      `in-vpc ${ec2('vpc', 'vpc-1')}`,
      `associated-with ${ec2('subnet', 'subnet-1')}`,
      `routes-to ${ec2('internet-gateway', 'igw-1')}`,
    ]);
  });

  it('subnet, security group, internet gateway, volume and address', () => {
    expect(edges('ec2:subnet', { VpcId: 'vpc-1' })).toEqual([`in-vpc ${ec2('vpc', 'vpc-1')}`]);
    expect(edges('ec2:security-group', { VpcId: 'vpc-1' })).toEqual([
      `in-vpc ${ec2('vpc', 'vpc-1')}`,
    ]);
    expect(
      edges('ec2:internet-gateway', { Attachments: [{ VpcId: 'vpc-1', State: 'available' }] }),
    ).toEqual([`attached-to ${ec2('vpc', 'vpc-1')}`]);
    expect(
      edges('ec2:volume', { Attachments: [{ InstanceId: 'i-1', State: 'attached' }] }),
    ).toEqual([`attached-to ${ec2('instance', 'i-1')}`]);
    expect(edges('ec2:volume', { Attachments: [] })).toEqual([]);
    expect(edges('ec2:address', { AssociationId: 'eipassoc-1', InstanceId: 'i-1' })).toEqual([
      `associated-with ${ec2('instance', 'i-1')}`,
    ]);
    expect(edges('ec2:address', { PublicIp: '1.2.3.4' })).toEqual([]);
  });

  it('database: VPC, subnets and security groups', () => {
    expect(
      edges('rds:db-instance', {
        VpcSecurityGroups: [{ VpcSecurityGroupId: 'sg-1', Status: 'active' }],
        DBSubnetGroup: {
          VpcId: 'vpc-1',
          Subnets: [{ SubnetIdentifier: 'subnet-1' }, { SubnetIdentifier: 'subnet-2' }],
        },
      }),
    ).toEqual([
      `in-vpc ${ec2('vpc', 'vpc-1')}`,
      `in-subnet ${ec2('subnet', 'subnet-1')}`,
      `in-subnet ${ec2('subnet', 'subnet-2')}`,
      `uses-security-group ${ec2('security-group', 'sg-1')}`,
    ]);
  });

  it('Lambda: its role, and its VPC settings when it has them', () => {
    const roleArn = 'arn:aws:iam::111122223333:role/exec';
    expect(edges('lambda:function', { Role: roleArn })).toEqual([`runs-as ${roleArn}`]);
    expect(
      edges('lambda:function', {
        Role: roleArn,
        VpcConfig: { VpcId: 'vpc-1', SubnetIds: ['subnet-1'], SecurityGroupIds: ['sg-1'] },
      }),
    ).toEqual([
      `runs-as ${roleArn}`,
      `in-vpc ${ec2('vpc', 'vpc-1')}`,
      `in-subnet ${ec2('subnet', 'subnet-1')}`,
      `uses-security-group ${ec2('security-group', 'sg-1')}`,
    ]);
  });

  it('role: attached policies by ARN, including AWS-managed ones', () => {
    expect(
      edges('iam:role', {
        AttachedPolicies: [
          { PolicyName: 'deploy', PolicyArn: 'arn:aws:iam::111122223333:policy/deploy' },
          {
            PolicyName: 'AdministratorAccess',
            PolicyArn: 'arn:aws:iam::aws:policy/AdministratorAccess',
          },
        ],
      }),
    ).toEqual([
      'has-policy arn:aws:iam::111122223333:policy/deploy',
      'has-policy arn:aws:iam::aws:policy/AdministratorAccess',
    ]);
  });

  it('instance profile: its roles', () => {
    expect(
      edges('iam:instance-profile', {
        Roles: [{ RoleName: 'web', Arn: 'arn:aws:iam::111122223333:role/web' }],
      }),
    ).toEqual(['has-role arn:aws:iam::111122223333:role/web']);
  });

  it('gives no edges, and does not throw, for surprising shapes or unknown types', () => {
    expect(
      edges('ec2:instance', { SubnetId: 42, SecurityGroups: 'sg-1', BlockDeviceMappings: [null] }),
    ).toEqual([]);
    expect(edges('made:up', { VpcId: 'vpc-1' })).toEqual([]);
    expect(edges('s3:bucket', { Policy: null })).toEqual([]);
  });

  it('does not repeat an edge', () => {
    expect(
      edges('ec2:instance', { SecurityGroups: [{ GroupId: 'sg-1' }, { GroupId: 'sg-1' }] }),
    ).toEqual([`uses-security-group ${ec2('security-group', 'sg-1')}`]);
  });
});
