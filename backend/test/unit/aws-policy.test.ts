import { describe, expect, it } from 'vitest';
import { adminAccess, whoCanAssume } from '../../src/modules/findings/aws/iam-admin.ts';
import {
  appliesToAnyone,
  asStrings,
  parsePolicy,
  readPolicy,
} from '../../src/modules/findings/aws/policy.ts';

const doc = (...Statement: unknown[]) => ({ Version: '2012-10-17', Statement });

describe('parsePolicy', () => {
  it('reads a document given as a JSON string or as an object', () => {
    const statement = { Effect: 'Allow', Action: 's3:GetObject', Resource: '*' };
    expect(parsePolicy(JSON.stringify(doc(statement)))).toEqual(parsePolicy(doc(statement)));
    expect(parsePolicy(doc(statement))).toHaveLength(1);
  });

  it('turns single values into lists', () => {
    const [statement] = parsePolicy({
      Statement: {
        Sid: 'One',
        Effect: 'Allow',
        Principal: { AWS: '*' },
        Action: 'a',
        Resource: 'r',
      },
    })!;
    expect(statement).toMatchObject({
      sid: 'One',
      effect: 'Allow',
      principals: { AWS: ['*'] },
      actions: ['a'],
      resources: ['r'],
      condition: null,
    });
  });

  it('keeps NotAction, NotResource and NotPrincipal apart from their positive forms', () => {
    const [statement] = parsePolicy(
      doc({ Effect: 'Allow', NotPrincipal: { AWS: 'x' }, NotAction: 'iam:*', NotResource: 'r' }),
    )!;
    expect(statement).toMatchObject({ notAction: true, notResource: true, notPrincipal: true });
  });

  it.each([
    ['text that is not JSON', '{not json'],
    ['a number', 7],
    ['null', null],
    ['a statement that is not an object', doc('Allow')],
    ['a statement without an effect', doc({ Action: '*', Resource: '*' })],
    ['an action that is not a string', doc({ Effect: 'Allow', Action: [1], Resource: '*' })],
    [
      'a principal that is a number',
      doc({ Effect: 'Allow', Principal: 1, Action: '*', Resource: '*' }),
    ],
    [
      'a condition that is not an object',
      doc({ Effect: 'Allow', Action: '*', Resource: '*', Condition: 'x' }),
    ],
  ])('answers null, meaning "cannot tell", for %s', (_name, input) => {
    expect(parsePolicy(input)).toBeNull();
  });

  it('reads a document with no statements as an empty list, which allows nothing', () => {
    expect(parsePolicy({ Version: '2012-10-17' })).toEqual([]);
  });
});

describe('readPolicy', () => {
  it('keeps the statements it can read and counts those it cannot', () => {
    const policy = readPolicy(
      doc({ Effect: 'Allow', Action: '*', Resource: '*' }, { Effect: 'Perhaps' }, 'nonsense'),
    );
    expect(policy?.statements).toHaveLength(1);
    expect(policy?.unreadable).toBe(2);
    // The strict form gives up on the whole document.
    expect(
      parsePolicy(doc({ Effect: 'Allow', Action: '*', Resource: '*' }, { Effect: 'Perhaps' })),
    ).toBeNull();
  });
});

describe('asStrings', () => {
  it.each([
    ['a', ['a']],
    [
      ['a', 'b'],
      ['a', 'b'],
    ],
    [undefined, []],
    [null, []],
  ])('%j → %j', (input, expected) => expect(asStrings(input)).toEqual(expected));

  it('is null when a value is not a string', () => expect(asStrings(['a', 1])).toBeNull());
});

describe('appliesToAnyone', () => {
  const statement = (extra: object) =>
    parsePolicy(doc({ Effect: 'Allow', Action: '*', Resource: '*', ...extra }))![0]!;

  it.each([
    ['"*"', { Principal: '*' }, true],
    ['{"AWS": "*"}', { Principal: { AWS: '*' } }, true],
    ['{"AWS": ["arn", "*"]}', { Principal: { AWS: ['arn:aws:iam::1:root', '*'] } }, true],
    ['one account', { Principal: { AWS: 'arn:aws:iam::111122223333:root' } }, false],
    ['a service', { Principal: { Service: 'cloudfront.amazonaws.com' } }, false],
    ['no principal', {}, false],
    // Everyone except one account: anonymous callers included.
    ['NotPrincipal', { NotPrincipal: { AWS: 'arn:aws:iam::111122223333:root' } }, true],
  ])('%s → %s', (_name, extra, expected) => {
    expect(appliesToAnyone(statement(extra))).toBe(expected);
  });
});

describe('adminAccess', () => {
  it.each([
    ['Allow * on *', { Effect: 'Allow', Action: '*', Resource: '*' }, 'admin'],
    [
      '* inside lists',
      { Effect: 'Allow', Action: ['s3:Get*', '*'], Resource: ['arn:x', '*'] },
      'admin',
    ],
    ['*:*', { Effect: 'Allow', Action: '*:*', Resource: '*' }, 'admin'],
    [
      '* on one resource',
      { Effect: 'Allow', Action: '*', Resource: 'arn:aws:s3:::one-bucket' },
      'not-admin',
    ],
    ['a service wildcard', { Effect: 'Allow', Action: 'iam:*', Resource: '*' }, 'not-admin'],
    ['NotAction', { Effect: 'Allow', NotAction: 'iam:*', Resource: '*' }, 'not-admin'],
    ['NotResource', { Effect: 'Allow', Action: '*', NotResource: 'arn:x' }, 'not-admin'],
    ['Deny * on *', { Effect: 'Deny', Action: '*', Resource: '*' }, 'not-admin'],
    [
      'a condition',
      {
        Effect: 'Allow',
        Action: '*',
        Resource: '*',
        Condition: { Bool: { 'aws:MultiFactorAuthPresent': 'true' } },
      },
      'not-admin',
    ],
  ])('%s → %s', (_name, statement, expected) => {
    expect(adminAccess(doc(statement)).answer).toBe(expected);
  });

  it('finds the admin statement among others and names it', () => {
    const access = adminAccess(
      doc(
        { Effect: 'Allow', Action: 's3:GetObject', Resource: '*' },
        { Sid: 'Everything', Effect: 'Allow', Action: '*', Resource: '*' },
      ),
    );
    expect(access).toEqual({ answer: 'admin', sid: 'Everything' });
  });

  it('one unreadable statement does not hide an admin statement, and without one the answer is unknown', () => {
    const unreadable = { Effect: 'Perhaps' };
    expect(
      adminAccess(doc(unreadable, { Effect: 'Allow', Action: '*', Resource: '*' })).answer,
    ).toBe('admin');
    expect(
      adminAccess(doc(unreadable, { Effect: 'Allow', Action: 's3:Get*', Resource: '*' })).answer,
    ).toBe('unknown');
  });

  it('answers unknown for a document it cannot read', () => {
    expect(adminAccess(undefined).answer).toBe('unknown');
    expect(adminAccess('{broken').answer).toBe('unknown');
  });
});

describe('whoCanAssume', () => {
  it('lists the principals of the Allow statements', () => {
    expect(
      whoCanAssume(
        doc(
          {
            Effect: 'Allow',
            Principal: { Service: ['lambda.amazonaws.com', 'ec2.amazonaws.com'] },
            Action: 'sts:AssumeRole',
          },
          {
            Effect: 'Allow',
            Principal: { AWS: 'arn:aws:iam::111122223333:root' },
            Action: 'sts:AssumeRole',
          },
          {
            Effect: 'Deny',
            Principal: { AWS: 'arn:aws:iam::999999999999:root' },
            Action: 'sts:AssumeRole',
          },
        ),
      ),
    ).toEqual([
      'AWS: arn:aws:iam::111122223333:root',
      'Service: ec2.amazonaws.com',
      'Service: lambda.amazonaws.com',
    ]);
  });

  it('says "anyone" for a bare star, and null when the trust policy cannot be read', () => {
    expect(
      whoCanAssume(doc({ Effect: 'Allow', Principal: '*', Action: 'sts:AssumeRole' })),
    ).toEqual(['anyone']);
    expect(whoCanAssume(null)).toBeNull();
  });
});
