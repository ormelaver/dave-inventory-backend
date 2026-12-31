import { describe, expect, it } from 'vitest';
import {
  type InventoryEvent,
  eventSchema,
  toChange,
} from '../../src/modules/events/event-types.ts';

const ROLE = 'arn:aws:iam::784985674521:role/auth2-ci-deploy';
const ADMIN = 'arn:aws:iam::aws:policy/AdministratorAccess';

const base: InventoryEvent = {
  eventId: 'evt_1',
  type: 'iam.policy.attached',
  occurredAt: '2026-12-29T12:02:09.145Z',
  arn: ROLE,
  resourceType: 'iam:role',
  region: 'global',
  accountId: '784985674521',
  version: 2,
};

const resource = {
  arn: ROLE,
  id: 'AROA1',
  type: 'iam:role',
  region: 'global',
  accountId: '784985674521',
  tags: { app: 'auth2' },
  version: 2,
  lastModified: '2026-12-29T12:02:09.145Z',
  attributes: { RoleName: 'auth2-ci-deploy', AttachedPolicies: [] },
};

describe('eventSchema', () => {
  it('accepts the simulator example and keeps fields it does not know', () => {
    const parsed = eventSchema.parse({ ...base, policyArn: ADMIN, somethingNew: 1 });
    expect(parsed.policyArn).toBe(ADMIN);
    expect(parsed.somethingNew).toBe(1);
  });

  it('rejects an event that lacks any one of its eight fields', () => {
    for (const field of [
      'eventId',
      'type',
      'occurredAt',
      'arn',
      'resourceType',
      'region',
      'accountId',
      'version',
    ]) {
      const event: Record<string, unknown> = { ...base };
      delete event[field];
      expect(eventSchema.safeParse(event).success, field).toBe(false);
    }
  });

  it('rejects a version that is not a positive whole number, and a date that is not a date', () => {
    expect(eventSchema.safeParse({ ...base, version: '2' }).success).toBe(false);
    expect(eventSchema.safeParse({ ...base, version: 0 }).success).toBe(false);
    expect(eventSchema.safeParse({ ...base, version: 1.5 }).success).toBe(false);
    expect(eventSchema.safeParse({ ...base, occurredAt: 'yesterday' }).success).toBe(false);
    // More than the version column can hold.
    expect(eventSchema.safeParse({ ...base, version: 2 ** 31 }).success).toBe(false);
  });
});

describe('toChange', () => {
  it('resource.deleted becomes a delete', () => {
    const change = toChange({ ...base, type: 'resource.deleted', version: 4 });
    expect(change.input).toEqual({ kind: 'delete', version: 4 });
    expect(change.identity).toEqual({
      arn: ROLE,
      type: 'iam:role',
      region: 'global',
      accountId: '784985674521',
      id: null,
    });
  });

  it('an event with the whole resource becomes a snapshot from an event', () => {
    const change = toChange({ ...base, type: 'resource.updated', resource });
    expect(change.input).toMatchObject({
      kind: 'snapshot',
      origin: 'event',
      version: 2,
      attributes: resource.attributes,
      tags: resource.tags,
      occurredAt: new Date(base.occurredAt),
    });
    expect(change.identity.id).toBe('AROA1');
  });

  it('a resource that is malformed, or about another ARN or version, is not trusted: notify', () => {
    const bad = [
      { ...resource, version: 'two' },
      { ...resource, arn: 'arn:aws:iam::784985674521:role/other' },
      { ...resource, version: 3 },
    ];
    for (const broken of bad) {
      const change = toChange({ ...base, type: 'resource.updated', resource: broken });
      expect(change.input.kind).toBe('notify');
    }
  });

  it('a change-only event becomes a change with its merge function', () => {
    const change = toChange({ ...base, policyArn: ADMIN });
    expect(change.input).toMatchObject({ kind: 'change', version: 2 });
  });

  it('a change-only event without the field it needs becomes a notify', () => {
    expect(toChange({ ...base }).input.kind).toBe('notify');
  });

  it('s3.bucket.policy.changed and types never seen before become a notify', () => {
    // The last four are names every JavaScript object inherits.
    const inherited = ['__proto__', 'constructor', 'toString', 'valueOf'];
    for (const type of ['s3.bucket.policy.changed', 'ec2.something.new', ...inherited]) {
      expect(toChange({ ...base, type }).input).toEqual({
        kind: 'notify',
        version: 2,
        occurredAt: new Date(base.occurredAt),
      });
    }
  });
});

describe('SUPPORTED_EVENTS', () => {
  it('a type that is not listed uses the whole resource when it carries one', () => {
    expect(toChange({ ...base, type: 'iam.role.renamed', resource }).input.kind).toBe('snapshot');
  });
});

describe('merge functions', () => {
  const mergeOf = (type: string) => {
    const { input } = toChange({ ...base, type, policyArn: ADMIN });
    if (input.kind !== 'change') throw new Error(`${type} did not become a change`);
    return input.merge;
  };
  const attach = mergeOf('iam.policy.attached');
  const detach = mergeOf('iam.policy.detached');
  const other = { PolicyName: 'deploy', PolicyArn: 'arn:aws:iam::784985674521:policy/deploy' };
  const admin = { PolicyName: 'AdministratorAccess', PolicyArn: ADMIN };

  it('attached adds the policy, with its name taken from the ARN', () => {
    expect(attach({ RoleName: 'r', AttachedPolicies: [other] })).toEqual({
      RoleName: 'r',
      AttachedPolicies: [other, admin],
    });
  });

  it('attached does not add a policy that is already there', () => {
    expect(attach({ AttachedPolicies: [admin] })).toEqual({ AttachedPolicies: [admin] });
  });

  it('detached removes the policy and leaves the others', () => {
    expect(detach({ RoleName: 'r', AttachedPolicies: [other, admin] })).toEqual({
      RoleName: 'r',
      AttachedPolicies: [other],
    });
    expect(detach({ AttachedPolicies: [other] })).toEqual({ AttachedPolicies: [other] });
  });

  it('neither changes the attributes it was given', () => {
    const attributes = { AttachedPolicies: [other] };
    attach(attributes);
    detach(attributes);
    expect(attributes).toEqual({ AttachedPolicies: [other] });
  });

  it('both return null when AttachedPolicies is missing or not a list of objects', () => {
    for (const attributes of [
      {},
      { AttachedPolicies: null },
      { AttachedPolicies: 'x' },
      { AttachedPolicies: ['x'] },
    ]) {
      expect(attach(attributes)).toBeNull();
      expect(detach(attributes)).toBeNull();
    }
  });
});
