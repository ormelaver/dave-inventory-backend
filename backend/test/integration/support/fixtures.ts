import type { Resource } from '../../../src/modules/inventory/resource.ts';

/** Builders for resources shaped like the simulator's, for the fake client. */

export const ACCOUNT = '111122223333';

interface Options {
  region?: string;
  version?: number;
  tags?: Record<string, unknown>;
  attributes?: Record<string, unknown>;
}

function ec2(type: string, noun: string, id: string, idField: string, options: Options): Resource {
  const region = options.region ?? 'us-east-1';
  return {
    arn: `arn:aws:ec2:${region}:${ACCOUNT}:${noun}/${id}`,
    id,
    type,
    region,
    accountId: ACCOUNT,
    tags: options.tags ?? {},
    version: options.version ?? 1,
    lastModified: '2026-12-01T00:00:00.000Z',
    attributes: { [idField]: id, ...options.attributes },
  };
}

export const vpc = (id: string, options: Options = {}): Resource =>
  ec2('ec2:vpc', 'vpc', id, 'VpcId', options);

export const subnet = (id: string, vpcId: string, options: Options = {}): Resource =>
  ec2('ec2:subnet', 'subnet', id, 'SubnetId', {
    ...options,
    attributes: { VpcId: vpcId, ...options.attributes },
  });

export const volume = (id: string, options: Options = {}): Resource =>
  ec2('ec2:volume', 'volume', id, 'VolumeId', {
    ...options,
    attributes: { State: 'available', Attachments: [], ...options.attributes },
  });

export const instance = (id: string, subnetId: string, options: Options = {}): Resource =>
  ec2('ec2:instance', 'instance', id, 'InstanceId', {
    ...options,
    attributes: {
      State: { Name: 'running' },
      SubnetId: subnetId,
      SecurityGroups: [],
      ...options.attributes,
    },
  });

export const lambda = (name: string, roleArn: string, options: Options = {}): Resource => {
  const region = options.region ?? 'us-east-1';
  const arn = `arn:aws:lambda:${region}:${ACCOUNT}:function:${name}`;
  return {
    arn,
    id: name,
    type: 'lambda:function',
    region,
    accountId: ACCOUNT,
    tags: options.tags ?? {},
    version: options.version ?? 1,
    lastModified: '2026-12-01T00:00:00.000Z',
    attributes: { FunctionName: name, FunctionArn: arn, Role: roleArn, ...options.attributes },
  };
};

export const bucket = (name: string, options: Options = {}): Resource => ({
  arn: `arn:aws:s3:::${name}`,
  id: name,
  type: 's3:bucket',
  region: options.region ?? 'eu-west-1',
  accountId: ACCOUNT,
  tags: options.tags ?? {},
  version: options.version ?? 1,
  lastModified: '2026-12-01T00:00:00.000Z',
  attributes: {
    Name: name,
    Policy: null,
    PublicAccessBlock: {
      BlockPublicAcls: true,
      IgnorePublicAcls: true,
      BlockPublicPolicy: true,
      RestrictPublicBuckets: true,
    },
    ...options.attributes,
  },
});

export const roleArn = (name: string): string => `arn:aws:iam::${ACCOUNT}:role/${name}`;

export const role = (name: string, options: Options = {}): Resource => ({
  arn: roleArn(name),
  id: `AROA${name.toUpperCase()}`,
  type: 'iam:role',
  region: 'global',
  accountId: ACCOUNT,
  tags: options.tags ?? {},
  version: options.version ?? 1,
  lastModified: '2026-12-01T00:00:00.000Z',
  attributes: {
    RoleName: name,
    AssumeRolePolicyDocument: { Version: '2012-10-17', Statement: [] },
    AttachedPolicies: [],
    RolePolicyList: [],
    ...options.attributes,
  },
});

/** The same resource at a higher version, with some attributes changed. */
export function bump(resource: Resource, attributes: Record<string, unknown> = {}): Resource {
  return {
    ...resource,
    version: resource.version + 1,
    attributes: { ...resource.attributes, ...attributes },
  };
}

export const routeTable = (
  id: string,
  vpcId: string,
  options: Options & {
    /** The VPC's main route table. */
    main?: boolean;
    /** Subnets explicitly associated with it. */
    subnets?: string[];
    /** The gateway its `0.0.0.0/0` route points to, if it has such a route. */
    internetGateway?: string;
  } = {},
): Resource =>
  ec2('ec2:route-table', 'route-table', id, 'RouteTableId', {
    ...options,
    attributes: {
      VpcId: vpcId,
      Routes: [
        { State: 'active', GatewayId: 'local', DestinationCidrBlock: '10.0.0.0/16' },
        ...(options.internetGateway
          ? [
              {
                State: 'active',
                GatewayId: options.internetGateway,
                DestinationCidrBlock: '0.0.0.0/0',
              },
            ]
          : []),
      ],
      Associations: [
        ...(options.main ? [{ Main: true, RouteTableAssociationId: `rtbassoc-main-${id}` }] : []),
        ...(options.subnets ?? []).map((SubnetId) => ({
          Main: false,
          SubnetId,
          RouteTableAssociationId: `rtbassoc-${id}-${SubnetId}`,
        })),
      ],
      ...options.attributes,
    },
  });

export const internetGateway = (
  id: string,
  vpcId: string | null,
  options: Options = {},
): Resource =>
  ec2('ec2:internet-gateway', 'internet-gateway', id, 'InternetGatewayId', {
    ...options,
    attributes: {
      Attachments: vpcId ? [{ State: 'available', VpcId: vpcId }] : [],
      ...options.attributes,
    },
  });

export const address = (allocationId: string, options: Options = {}): Resource =>
  ec2('ec2:address', 'elastic-ip', allocationId, 'AllocationId', {
    ...options,
    attributes: { Domain: 'vpc', PublicIp: '203.0.113.10', ...options.attributes },
  });

/** The AWS-managed policy of that name, or a customer policy in the test account. */
export const policyArn = (name: string, awsManaged = false): string =>
  `arn:aws:iam::${awsManaged ? 'aws' : ACCOUNT}:policy/${name}`;

export const policy = (
  name: string,
  statements: Record<string, unknown>[],
  options: Options & { awsManaged?: boolean } = {},
): Resource => ({
  arn: policyArn(name, options.awsManaged),
  id: `ANPA${name.toUpperCase()}`,
  type: 'iam:policy',
  region: 'global',
  accountId: ACCOUNT,
  tags: options.tags ?? {},
  version: options.version ?? 1,
  lastModified: '2026-12-01T00:00:00.000Z',
  attributes: {
    Arn: policyArn(name, options.awsManaged),
    PolicyName: name,
    IsAWSManaged: options.awsManaged ?? false,
    Document: { Version: '2012-10-17', Statement: statements },
    ...options.attributes,
  },
});

export const instanceProfileArn = (name: string): string =>
  `arn:aws:iam::${ACCOUNT}:instance-profile/${name}`;

export const instanceProfile = (
  name: string,
  roleNames: string[],
  options: Options = {},
): Resource => ({
  arn: instanceProfileArn(name),
  id: `AIPA${name.toUpperCase()}`,
  type: 'iam:instance-profile',
  region: 'global',
  accountId: ACCOUNT,
  tags: options.tags ?? {},
  version: options.version ?? 1,
  lastModified: '2026-12-01T00:00:00.000Z',
  attributes: {
    InstanceProfileName: name,
    Roles: roleNames.map((RoleName) => ({ RoleName, Arn: roleArn(RoleName) })),
    ...options.attributes,
  },
});

/** A bucket policy as the simulator stores it: a JSON string. */
export const bucketPolicy = (...statements: Record<string, unknown>[]): string =>
  JSON.stringify({ Version: '2012-10-17', Statement: statements });

/** The statement that makes a bucket public: anyone may read its objects. */
export const PUBLIC_READ = {
  Sid: 'PublicRead',
  Effect: 'Allow',
  Principal: '*',
  Action: 's3:GetObject',
  Resource: 'arn:aws:s3:::*/*',
};

/** No Block Public Access settings at all, as on the simulator's public bucket. */
export const NO_BLOCK = { PublicAccessBlock: null };

export const ADMIN_STATEMENT = { Effect: 'Allow', Action: '*', Resource: '*' };
