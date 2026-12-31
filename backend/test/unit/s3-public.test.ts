import { describe, expect, it } from 'vitest';
import { bucketExposure, narrowsWhoCanUseIt } from '../../src/modules/findings/aws/s3-public.ts';
import { parsePolicy } from '../../src/modules/findings/aws/policy.ts';
import { PUBLIC_READ, bucketPolicy } from '../integration/support/fixtures.ts';

const BLOCK_ALL = {
  BlockPublicAcls: true,
  IgnorePublicAcls: true,
  BlockPublicPolicy: true,
  RestrictPublicBuckets: true,
};
const DENY_INSECURE = {
  Sid: 'DenyInsecureTransport',
  Effect: 'Deny',
  Principal: '*',
  Action: 's3:*',
  Resource: 'arn:aws:s3:::b/*',
  Condition: { Bool: { 'aws:SecureTransport': 'false' } },
};
const withCondition = (Condition: object) => ({ ...PUBLIC_READ, Condition });

describe('bucketExposure', () => {
  it.each([
    ['no policy', { Policy: null, PublicAccessBlock: null }, 'not-public'],
    ['an empty policy string', { Policy: '', PublicAccessBlock: null }, 'not-public'],
    [
      'a public policy, no block settings at all',
      { Policy: bucketPolicy(PUBLIC_READ), PublicAccessBlock: null },
      'public',
    ],
    ['a public policy, PublicAccessBlock missing', { Policy: bucketPolicy(PUBLIC_READ) }, 'public'],
    [
      'a public policy with every block setting on',
      { Policy: bucketPolicy(PUBLIC_READ), PublicAccessBlock: BLOCK_ALL },
      'not-public',
    ],
    [
      'a public policy with only RestrictPublicBuckets on',
      { Policy: bucketPolicy(PUBLIC_READ), PublicAccessBlock: { RestrictPublicBuckets: true } },
      'not-public',
    ],
    [
      'a public policy with BlockPublicPolicy on and RestrictPublicBuckets off',
      {
        Policy: bucketPolicy(PUBLIC_READ),
        PublicAccessBlock: { ...BLOCK_ALL, RestrictPublicBuckets: false },
      },
      'public',
    ],
    ['no Policy field at all', {}, 'unknown'],
    [
      'an Allow for everyone except one account (NotPrincipal)',
      {
        Policy: bucketPolicy({
          Sid: 'AllButOne',
          Effect: 'Allow',
          NotPrincipal: { AWS: 'arn:aws:iam::111122223333:root' },
          Action: 's3:GetObject',
          Resource: 'arn:aws:s3:::b/*',
        }),
        PublicAccessBlock: null,
      },
      'public',
    ],
    [
      'an Allow for everyone from one VPC endpoint "if the key exists"',
      {
        Policy: bucketPolicy(
          withCondition({ StringEqualsIfExists: { 'aws:SourceVpce': 'vpce-1' } }),
        ),
        PublicAccessBlock: null,
      },
      'public',
    ],
    [
      'a statement we cannot read next to a public one',
      { Policy: bucketPolicy({ Effect: 'Perhaps' }, PUBLIC_READ), PublicAccessBlock: null },
      'public',
    ],
    [
      'a statement we cannot read next to a harmless one',
      {
        Policy: bucketPolicy(
          { Effect: 'Perhaps' },
          { ...PUBLIC_READ, Principal: { Service: 'cloudfront.amazonaws.com' } },
        ),
        PublicAccessBlock: null,
      },
      'unknown',
    ],
    [
      'only a Deny for everyone',
      { Policy: bucketPolicy(DENY_INSECURE), PublicAccessBlock: null },
      'not-public',
    ],
    [
      '{"AWS": "*"} as the principal',
      {
        Policy: bucketPolicy({ ...PUBLIC_READ, Principal: { AWS: '*' } }),
        PublicAccessBlock: null,
      },
      'public',
    ],
    [
      'an Allow for one account',
      {
        Policy: bucketPolicy({
          ...PUBLIC_READ,
          Principal: { AWS: 'arn:aws:iam::111122223333:root' },
        }),
        PublicAccessBlock: null,
      },
      'not-public',
    ],
    [
      'an Allow for a service',
      {
        Policy: bucketPolicy({
          ...PUBLIC_READ,
          Principal: { Service: 'cloudfront.amazonaws.com' },
        }),
        PublicAccessBlock: null,
      },
      'not-public',
    ],
    [
      'an Allow for everyone from one IP range',
      {
        Policy: bucketPolicy(withCondition({ IpAddress: { 'aws:SourceIp': '198.51.100.0/24' } })),
        PublicAccessBlock: null,
      },
      'not-public',
    ],
    [
      'an Allow for everyone that only requires TLS',
      {
        Policy: bucketPolicy(withCondition({ Bool: { 'aws:SecureTransport': 'true' } })),
        PublicAccessBlock: null,
      },
      'public',
    ],
    ['a policy that is not JSON', { Policy: '{broken', PublicAccessBlock: null }, 'unknown'],
    [
      'a policy with a statement we cannot read',
      { Policy: bucketPolicy({ Effect: 'Maybe' }), PublicAccessBlock: null },
      'unknown',
    ],
  ])('%s → %s', (_name, attributes, expected) => {
    expect(bucketExposure(attributes).answer).toBe(expected);
  });

  it('names the statements that make the bucket public, and only those', () => {
    const exposure = bucketExposure({
      Policy: bucketPolicy(DENY_INSECURE, PUBLIC_READ),
      PublicAccessBlock: null,
    });
    expect(exposure).toEqual({
      answer: 'public',
      statements: [
        { sid: 'PublicRead', actions: ['s3:GetObject'], resources: ['arn:aws:s3:::*/*'] },
      ],
    });
  });

  it('never reads the name or tags: the same attributes give the same answer under any name', () => {
    const attributes = {
      Name: 'private-internal-do-not-share',
      Policy: bucketPolicy(PUBLIC_READ),
      PublicAccessBlock: null,
    };
    expect(bucketExposure(attributes).answer).toBe('public');
  });
});

describe('narrowsWhoCanUseIt', () => {
  const condition = (Condition: object) =>
    parsePolicy({ Statement: withCondition(Condition) })![0]!.condition;

  it.each([
    ['a source IP range', { IpAddress: { 'aws:SourceIp': ['198.51.100.0/24'] } }, true],
    ['a source VPC endpoint', { StringEquals: { 'aws:SourceVpce': 'vpce-1' } }, true],
    ['an organisation', { StringEquals: { 'aws:PrincipalOrgID': 'o-abc' } }, true],
    [
      'a source account, key in another case',
      { StringEquals: { 'AWS:SOURCEACCOUNT': '111122223333' } },
      true,
    ],
    ['every IP', { IpAddress: { 'aws:SourceIp': '0.0.0.0/0' } }, false],
    ['every IPv6 address', { IpAddress: { 'aws:SourceIp': '::/0' } }, false],
    ['any account', { StringLike: { 'aws:SourceAccount': '*' } }, false],
    [
      'a principal ARN with wildcards',
      { StringLike: { 'aws:PrincipalArn': 'arn:aws:iam::*:role/*' } },
      false,
    ],
    ['an organisation id with a wildcard', { StringLike: { 'aws:PrincipalOrgID': 'o-*' } }, false],
    [
      'a VPC endpoint, only if the key exists',
      { StringEqualsIfExists: { 'aws:SourceVpce': 'vpce-1' } },
      false,
    ],
    [
      'ForAllValues, true when the key is absent',
      { 'ForAllValues:StringEquals': { 'aws:PrincipalOrgPaths': 'o-abc/r-1/' } },
      false,
    ],
    [
      'ForAnyValue on organisation paths',
      { 'ForAnyValue:StringEquals': { 'aws:PrincipalOrgPaths': 'o-abc/r-1/' } },
      true,
    ],
    [
      'a range next to every IP',
      { IpAddress: { 'aws:SourceIp': ['198.51.100.0/24', '0.0.0.0/0'] } },
      false,
    ],
    ['everyone except a range', { NotIpAddress: { 'aws:SourceIp': '198.51.100.0/24' } }, false],
    [
      'everyone except an organisation',
      { StringNotEquals: { 'aws:PrincipalOrgID': 'o-abc' } },
      false,
    ],
    ['a referer', { StringLike: { 'aws:Referer': 'https://example.com/*' } }, false],
    ['TLS only', { Bool: { 'aws:SecureTransport': 'true' } }, false],
    ['a key only tested for presence', { Null: { 'aws:SourceVpce': 'false' } }, false],
  ])('%s → %s', (_name, input, expected) => {
    expect(narrowsWhoCanUseIt(condition(input))).toBe(expected);
  });

  it('is false without a condition', () => expect(narrowsWhoCanUseIt(null)).toBe(false));
});
