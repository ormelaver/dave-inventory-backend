import { describe, expect, it } from 'vitest';
import { ebsVolumeUnattached } from '../../src/modules/findings/rules/ebs-volume-unattached.ts';
import { ec2InstancePublicSubnet } from '../../src/modules/findings/rules/ec2-instance-public-subnet.ts';
import { eipUnassociated } from '../../src/modules/findings/rules/eip-unassociated.ts';
import { iamRoleAdmin } from '../../src/modules/findings/rules/iam-role-admin.ts';
import { ResolvedReason } from '../../src/modules/findings/resolved-reasons.ts';
import { RULES } from '../../src/modules/findings/rules/index.ts';
import { s3BucketPublic } from '../../src/modules/findings/rules/s3-bucket-public.ts';
import { RESOURCE_TYPES } from '../../src/modules/resource-types/index.ts';
import {
  ADMIN_STATEMENT,
  NO_BLOCK,
  PUBLIC_READ,
  address,
  bucket,
  bucketPolicy,
  instance,
  instanceProfile,
  instanceProfileArn,
  internetGateway,
  lambda,
  policy,
  policyArn,
  role,
  roleArn,
  routeTable,
  subnet,
  volume,
} from '../integration/support/fixtures.ts';
import { MemoryModel, asModel, modelOf } from './support/model.ts';

const arns = (items: { arn: string }[]) => items.map((item) => item.arn).sort();

describe('the list of checks', () => {
  it('has unique ids, and each check reads only registered types and depends on its subject', () => {
    const types = new Set(RESOURCE_TYPES.map((def) => def.type));
    expect(new Set(RULES.map((rule) => rule.id)).size).toBe(RULES.length);
    for (const rule of RULES) {
      expect(rule.dependsOn, rule.id).toContain(rule.subject);
      for (const type of rule.dependsOn) expect(types.has(type), `${rule.id}: ${type}`).toBe(true);
    }
  });

  it('each check lists only types it declares in dependsOn', async () => {
    // A type a check reads and does not declare would change without the check running again.
    for (const rule of RULES) {
      const listed: string[] = [];
      await rule.evaluate({
        list: (type) => {
          listed.push(type);
          return Promise.resolve({ type, items: [], unread: [] });
        },
      });
      expect([...new Set(listed)].sort(), rule.id).toEqual([...rule.dependsOn].sort());
    }
  });
});

describe('s3-bucket-public', () => {
  it('reports the public bucket and not its blocked twin (the seed data case)', async () => {
    const publicPolicy = bucketPolicy(PUBLIC_READ);
    const website = bucket('orders-website', { attributes: { Policy: publicPolicy, ...NO_BLOCK } });
    const downloads = bucket('orders-downloads', { attributes: { Policy: publicPolicy } });
    const plain = bucket('logs');

    const result = await s3BucketPublic.evaluate(modelOf(website, downloads, plain));

    expect(arns(result.violations)).toEqual([website.arn]);
    expect(result.unknown).toEqual([]);
    // The other two are fine, and the check says why. A finding that was open resolves with that reason.
    expect(result.fine).toEqual([
      { arn: downloads.arn, reason: ResolvedReason.BucketPublicAccessRestricted },
      { arn: plain.arn, reason: ResolvedReason.BucketHasNoPolicy },
    ]);
    expect(result.violations[0]?.details).toEqual({
      publicStatements: [
        { sid: 'PublicRead', actions: ['s3:GetObject'], resources: ['arn:aws:s3:::*/*'] },
      ],
      publicAccessBlock: null,
    });
  });

  it('answers unknown for a bucket whose policy cannot be read', async () => {
    const broken = bucket('broken', { attributes: { Policy: '{', ...NO_BLOCK } });
    const result = await s3BucketPublic.evaluate(modelOf(broken));
    expect(result).toMatchObject({
      violations: [],
      unknown: [{ arn: broken.arn, reason: 'the bucket policy could not be read' }],
    });
  });

  it('ignores a name or tag that says public', async () => {
    const named = bucket('public-assets', { tags: { Visibility: 'public' } });
    expect((await s3BucketPublic.evaluate(modelOf(named))).violations).toEqual([]);
  });
});

describe('iam-role-admin', () => {
  const attach = (name: string, awsManaged = false) => ({
    AttachedPolicies: [{ PolicyName: name, PolicyArn: policyArn(name, awsManaged) }],
  });

  it('finds admin through an inline policy, a customer policy and an AWS policy', async () => {
    const inline = role('legacy-batch', {
      attributes: {
        RolePolicyList: [
          { PolicyName: 'legacy-full-access', PolicyDocument: { Statement: [ADMIN_STATEMENT] } },
        ],
      },
    });
    const customer = role('deployer', { attributes: attach('deploy-everything') });
    const aws = role('ops-automation', { attributes: attach('AdministratorAccess', true) });
    const reader = role('reader', { attributes: attach('ReadOnly', true) });

    const result = await iamRoleAdmin.evaluate(
      modelOf(
        inline,
        customer,
        aws,
        reader,
        policy('deploy-everything', [{ Sid: 'All', ...ADMIN_STATEMENT }]),
        policy('AdministratorAccess', [ADMIN_STATEMENT], { awsManaged: true }),
        policy('ReadOnly', [{ Effect: 'Allow', Action: ['s3:Get*'], Resource: '*' }], {
          awsManaged: true,
        }),
      ),
    );

    expect(arns(result.violations)).toEqual(arns([inline, customer, aws]));
    expect(result.unknown).toEqual([]);
    const grantedBy = (arn: string) =>
      result.violations.find((violation) => violation.arn === arn)?.details.grantedBy;
    expect(grantedBy(inline.arn)).toEqual([
      { policy: 'legacy-full-access', how: 'inline', statementId: null },
    ]);
    expect(grantedBy(customer.arn)).toEqual([
      {
        policy: 'deploy-everything',
        how: 'attached',
        policyArn: policyArn('deploy-everything'),
        statementId: 'All',
      },
    ]);
    expect(grantedBy(aws.arn)).toEqual([
      {
        policy: 'AdministratorAccess',
        how: 'attached',
        policyArn: policyArn('AdministratorAccess', true),
        statementId: null,
      },
    ]);
  });

  it('reads the document, never the name: AdministratorAccess that allows little is not admin', async () => {
    const misnamed = role('misnamed', { attributes: attach('AdministratorAccess', true) });
    const result = await iamRoleAdmin.evaluate(
      modelOf(
        misnamed,
        policy(
          'AdministratorAccess',
          [{ Effect: 'Allow', Action: 's3:ListBucket', Resource: '*' }],
          {
            awsManaged: true,
          },
        ),
      ),
    );
    expect(result).toMatchObject({
      violations: [],
      unknown: [],
      fine: [
        { arn: misnamed.arn, reason: ResolvedReason.RolePoliciesNotAdmin, seen: { policies: 1 } },
      ],
    });
  });

  it('"*" on a single resource is not admin', async () => {
    const narrow = role('narrow', {
      attributes: {
        RolePolicyList: [
          {
            PolicyName: 'one-bucket',
            PolicyDocument: {
              Statement: [{ Effect: 'Allow', Action: '*', Resource: 'arn:aws:s3:::one' }],
            },
          },
        ],
      },
    });
    expect(await iamRoleAdmin.evaluate(modelOf(narrow))).toMatchObject({
      violations: [],
      unknown: [],
    });
  });

  it('answers unknown when an attached policy is not in the model, read slice or not', async () => {
    const orphan = role('orphan', { attributes: attach('missing-policy') });
    const reason = `could not read the document of attached policy ${policyArn('missing-policy')}`;

    const read = await iamRoleAdmin.evaluate(modelOf(orphan));
    const neverRead = await iamRoleAdmin.evaluate(modelOf(orphan).unread('iam:policy', 'global'));

    expect(read).toMatchObject({ violations: [], unknown: [{ arn: orphan.arn, reason }] });
    expect(neverRead).toEqual(read);
  });

  it.each([
    [
      'an inline policy whose document cannot be read',
      { RolePolicyList: [{ PolicyName: 'odd', PolicyDocument: '{broken' }] },
      'could not read the document of inline policy odd',
    ],
    [
      'no list of attached policies',
      { AttachedPolicies: undefined },
      'could not read the document of its attached policies',
    ],
    [
      'no list of inline policies',
      { RolePolicyList: null },
      'could not read the document of its inline policies',
    ],
    [
      'an attached policy without an ARN',
      { AttachedPolicies: [{ PolicyName: 'nameless' }] },
      'could not read the document of an attached policy without an ARN',
    ],
  ])('answers unknown, not fine, for a role with %s', async (_name, attributes, reason) => {
    const odd = role('odd', { attributes });
    expect(await iamRoleAdmin.evaluate(modelOf(odd))).toMatchObject({
      violations: [],
      unknown: [{ arn: odd.arn, reason }],
    });
  });

  it('still reports a role when one policy proves admin and another cannot be read', async () => {
    const mixed = role('mixed', {
      attributes: {
        AttachedPolicies: [
          { PolicyName: 'missing-policy', PolicyArn: policyArn('missing-policy') },
          { PolicyName: 'AdministratorAccess', PolicyArn: policyArn('AdministratorAccess', true) },
        ],
      },
    });
    const result = await iamRoleAdmin.evaluate(
      modelOf(mixed, policy('AdministratorAccess', [ADMIN_STATEMENT], { awsManaged: true })),
    );
    expect(arns(result.violations)).toEqual([mixed.arn]);
    expect(result.unknown).toEqual([]);
  });

  it('lists what runs with the role: a Lambda, and an instance through its profile', async () => {
    const admin = role('admin', {
      attributes: {
        ...attach('AdministratorAccess', true),
        AssumeRolePolicyDocument: {
          Statement: [
            {
              Effect: 'Allow',
              Principal: { Service: 'lambda.amazonaws.com' },
              Action: 'sts:AssumeRole',
            },
          ],
        },
      },
    });
    const fn = lambda('nightly', admin.arn);
    const otherFn = lambda('other', roleArn('someone-else'));
    const profile = instanceProfile('admin-profile', ['admin']);
    const server = instance('i-1', 'subnet-1', {
      attributes: { IamInstanceProfile: { Arn: profile.arn } },
    });
    const plainServer = instance('i-2', 'subnet-1');

    const result = await iamRoleAdmin.evaluate(
      modelOf(
        admin,
        fn,
        otherFn,
        profile,
        server,
        plainServer,
        policy('AdministratorAccess', [ADMIN_STATEMENT], { awsManaged: true }),
      ),
    );

    expect(result.violations[0]?.details).toMatchObject({
      assumableBy: ['Service: lambda.amazonaws.com'],
      usedBy: [
        { arn: server.arn, type: 'ec2:instance', through: instanceProfileArn('admin-profile') },
        { arn: fn.arn, type: 'lambda:function' },
      ],
      usedByComplete: true,
    });
  });

  it('reports an admin role nobody uses, and says when the list of users may be short', async () => {
    const admin = role('admin', { attributes: attach('AdministratorAccess', true) });
    const model = modelOf(
      admin,
      policy('AdministratorAccess', [ADMIN_STATEMENT], { awsManaged: true }),
    );

    const complete = await iamRoleAdmin.evaluate(model);
    expect(complete.violations[0]?.details).toMatchObject({ usedBy: [], usedByComplete: true });

    // Any of the three types that `usedBy` is built from.
    for (const [type, region] of [
      ['lambda:function', 'eu-west-1'],
      ['ec2:instance', 'us-east-1'],
      ['iam:instance-profile', 'global'],
    ] as const) {
      const partial = await iamRoleAdmin.evaluate(
        modelOf(
          admin,
          policy('AdministratorAccess', [ADMIN_STATEMENT], { awsManaged: true }),
        ).unread(type, region),
      );
      expect(partial.violations[0]?.details, type).toMatchObject({
        usedBy: [],
        usedByComplete: false,
      });
    }
  });
});

describe('ec2-instance-public-subnet', () => {
  const VPC = 'vpc-1';
  const gateway = internetGateway('igw-1', VPC);
  const publicTable = routeTable('rtb-public', VPC, {
    subnets: ['subnet-web'],
    internetGateway: 'igw-1',
  });
  const privateTable = routeTable('rtb-private', VPC, { subnets: ['subnet-db'] });
  const mainTable = routeTable('rtb-main', VPC, { main: true, internetGateway: 'igw-1' });
  const web = subnet('subnet-web', VPC, { tags: { Tier: 'public' } });
  const db = subnet('subnet-db', VPC, { tags: { Tier: 'public' } });
  // Tagged private, with no association of its own: it uses the main table.
  const forgotten = subnet('subnet-forgotten', VPC, { tags: { Tier: 'private' } });
  const network = [gateway, publicTable, privateTable, mainTable, web, db, forgotten];

  it('reports instances by their route table, whatever the subnet tag says', async () => {
    const inWeb = instance('i-web', 'subnet-web', {
      attributes: { PublicIpAddress: '198.51.100.7' },
    });
    const inDb = instance('i-db', 'subnet-db', { attributes: { PublicIpAddress: '198.51.100.8' } });
    const inForgotten = instance('i-forgotten', 'subnet-forgotten');

    const result = await ec2InstancePublicSubnet.evaluate(
      modelOf(...network, inWeb, inDb, inForgotten),
    );

    expect(arns(result.violations)).toEqual(arns([inWeb, inForgotten]));
    expect(result.unknown).toEqual([]);
    const details = (arn: string) =>
      result.violations.find((violation) => violation.arn === arn)?.details;
    expect(details(inWeb.arn)).toEqual({
      subnetId: 'subnet-web',
      vpcId: VPC,
      routeTableId: 'rtb-public',
      routeTableChosenBy: 'explicit association',
      internetGatewayId: 'igw-1',
      route: '0.0.0.0/0',
      publicIp: '198.51.100.7',
    });
    expect(details(inForgotten.arn)).toMatchObject({
      routeTableId: 'rtb-main',
      routeTableChosenBy: 'main route table',
      publicIp: null,
    });
  });

  it('skips instances that are terminated or shutting down', async () => {
    const gone = instance('i-gone', 'subnet-web', {
      attributes: { State: { Name: 'terminated' } },
    });
    const going = instance('i-going', 'subnet-web', {
      attributes: { State: { Name: 'shutting-down' } },
    });
    const stopped = instance('i-stopped', 'subnet-web', {
      attributes: { State: { Name: 'stopped' } },
    });

    const result = await ec2InstancePublicSubnet.evaluate(
      modelOf(...network, gone, going, stopped),
    );

    expect(arns(result.violations)).toEqual([stopped.arn]);
    expect(result.fine).toEqual([
      { arn: gone.arn, reason: ResolvedReason.InstanceGone, seen: { state: 'terminated' } },
      { arn: going.arn, reason: ResolvedReason.InstanceGone, seen: { state: 'shutting-down' } },
    ]);
  });

  it('is not public when the route points to a gateway that is gone or attached elsewhere', async () => {
    const server = instance('i-web', 'subnet-web');
    const withoutGateway = network.filter((item) => item !== gateway);

    const gone = await ec2InstancePublicSubnet.evaluate(modelOf(...withoutGateway, server));
    const elsewhere = await ec2InstancePublicSubnet.evaluate(
      modelOf(...withoutGateway, internetGateway('igw-1', 'vpc-other'), server),
    );

    const fine = [
      {
        arn: server.arn,
        reason: ResolvedReason.SubnetNotPublic,
        seen: { routeTableId: 'rtb-public', subnetId: 'subnet-web', vpcId: 'vpc-1' },
      },
    ];
    expect(gone).toEqual({ violations: [], unknown: [], fine });
    expect(elsewhere).toEqual({ violations: [], unknown: [], fine });
  });

  it('does not use a route table of another region', async () => {
    const server = instance('i-far', 'subnet-far', { region: 'eu-west-1' });
    const far = subnet('subnet-far', VPC, { region: 'eu-west-1' });
    // The only table that names this subnet is in us-east-1.
    const stray = routeTable('rtb-stray', VPC, {
      subnets: ['subnet-far'],
      internetGateway: 'igw-1',
    });

    const result = await ec2InstancePublicSubnet.evaluate(modelOf(gateway, stray, far, server));

    expect(result.violations).toEqual([]);
    expect(result.unknown).toEqual([
      { arn: server.arn, reason: 'no route table found for subnet subnet-far' },
    ]);
  });

  describe('answers unknown when it cannot see what it needs', () => {
    const server = instance('i-web', 'subnet-web');
    const without = (...missing: unknown[]) =>
      new MemoryModel().add(
        ...[...network, server].filter((item) => !missing.includes(item)).map(asModel),
      );

    it.each([
      [
        'the route tables of the region were never read',
        () => without(publicTable, privateTable, mainTable).unread('ec2:route-table', 'us-east-1'),
        'the route tables of us-east-1 have never been read',
      ],
      [
        'the gateway slice was never read',
        () => without(gateway).unread('ec2:internet-gateway', 'us-east-1'),
        'the internet gateways of us-east-1 have never been read',
      ],
      [
        'the subnet is not in the model',
        () => without(web),
        'subnet subnet-web is not in the model',
      ],
      [
        'no route table applies to the subnet',
        () => without(publicTable, mainTable),
        'no route table found for subnet subnet-web',
      ],
    ])('%s', async (_name, model, reason) => {
      const result = await ec2InstancePublicSubnet.evaluate(model());
      expect(result).toMatchObject({ violations: [], unknown: [{ arn: server.arn, reason }] });
    });

    it('the instance has no subnet id, or its subnet no VPC id', async () => {
      const lost = instance('i-lost', 'subnet-web', { attributes: { SubnetId: undefined } });
      const inOdd = instance('i-odd', 'subnet-odd');
      const odd = subnet('subnet-odd', VPC, { attributes: { VpcId: undefined } });

      const result = await ec2InstancePublicSubnet.evaluate(modelOf(...network, odd, lost, inOdd));

      expect(result.violations).toEqual([]);
      expect(result.unknown).toEqual([
        { arn: lost.arn, reason: 'the instance has no SubnetId' },
        { arn: inOdd.arn, reason: 'subnet subnet-odd has no VpcId' },
      ]);
    });

    it('but an unread slice in another region does not matter', async () => {
      const model = modelOf(...network, server).unread('ec2:route-table', 'eu-west-1');
      const result = await ec2InstancePublicSubnet.evaluate(model);
      expect(arns(result.violations)).toEqual([server.arn]);
    });
  });
});

describe('ebs-volume-unattached', () => {
  it('reports a volume with an empty attachment list and no other', async () => {
    const loose = volume('vol-loose', { attributes: { Size: 20 } });
    const attached = volume('vol-used', {
      attributes: { State: 'in-use', Attachments: [{ InstanceId: 'i-1', State: 'attached' }] },
    });
    const odd = volume('vol-odd', { attributes: { Attachments: undefined } });

    const result = await ebsVolumeUnattached.evaluate(modelOf(loose, attached, odd));

    expect(result).toMatchObject({
      violations: [{ arn: loose.arn, details: { state: 'available', size: 20 } }],
      unknown: [{ arn: odd.arn, reason: 'the volume has no Attachments list' }],
      fine: [
        { arn: attached.arn, reason: ResolvedReason.VolumeAttached, seen: { instanceId: 'i-1' } },
      ],
    });
  });
});

describe('eip-unassociated', () => {
  it('reports an address that points to nothing, and not one on an instance or a network interface', async () => {
    const loose = address('eipalloc-loose', { attributes: { PublicIp: '203.0.113.5' } });
    const onInstance = address('eipalloc-instance', {
      attributes: { InstanceId: 'i-1', AssociationId: 'eipassoc-1' },
    });
    const onInterface = address('eipalloc-eni', { attributes: { NetworkInterfaceId: 'eni-1' } });

    const result = await eipUnassociated.evaluate(modelOf(loose, onInstance, onInterface));

    expect(result).toMatchObject({
      violations: [
        { arn: loose.arn, details: { publicIp: '203.0.113.5', allocationId: 'eipalloc-loose' } },
      ],
      unknown: [],
      fine: [
        {
          arn: onInstance.arn,
          reason: ResolvedReason.AddressAssociated,
          seen: { associatedWith: 'i-1' },
        },
        {
          arn: onInterface.arn,
          reason: ResolvedReason.AddressAssociated,
          seen: { associatedWith: 'eni-1' },
        },
      ],
    });
  });

  it('answers unknown for an address we hold without its description', async () => {
    const bare = address('eipalloc-bare', { attributes: { AllocationId: undefined } });
    expect(await eipUnassociated.evaluate(modelOf(bare))).toMatchObject({
      violations: [],
      unknown: [{ arn: bare.arn, reason: 'the address has no AllocationId' }],
    });
  });
});
