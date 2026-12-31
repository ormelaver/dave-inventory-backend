import { z } from 'zod';
import type { Input, Json, MergeFn } from '../inventory/decide.ts';
import type { Change } from '../inventory/inventory.writer.ts';
import { snapshotChange } from '../inventory/inventory.writer.ts';
import { type Resource, resourceSchema } from '../inventory/resource.ts';

/**
 * Everything the system knows about event types, in one file.
 *
 * SUPPORTED_EVENTS lists every type the simulator documents and what each
 * one carries. `toChange` turns an event into one of four inputs for `decide()`:
 *
 *   carries      input
 *   resource     snapshot: the whole resource after the change
 *   change       change: only what changed, with a function that applies it
 *   nothing      notify: "this ARN is now at this version"; it is fetched
 *   deletion     delete
 *
 * A type that is not listed still works: if it carries the whole resource
 * that is used, otherwise the resource is fetched. List a new type when it
 * says what changed, to save that fetch.
 */

/** The fields every event has. Other fields are kept as they are. */
export const eventSchema = z.looseObject({
  eventId: z.string().min(1),
  type: z.string().min(1),
  occurredAt: z.iso.datetime({ offset: true }),
  arn: z.string().min(1),
  resourceType: z.string().min(1),
  region: z.string().min(1),
  accountId: z.string().min(1),
  // The upper bound is what the `version` column (a Postgres integer) can hold.
  version: z.number().int().min(1).max(2_147_483_647),
});

export type InventoryEvent = z.infer<typeof eventSchema>;

/** What an event carries besides the fields every event has: `resource`, `policyArn`, or nothing. */
export function payloadOf(event: InventoryEvent): Json {
  return Object.fromEntries(
    Object.entries(event).filter(([name]) => !Object.hasOwn(eventSchema.shape, name)),
  );
}

/**
 * Builds, from an event, the function that applies its change to the stored
 * attributes. It returns null when the event lacks what it needs; the merge
 * function returns null when the stored attributes do not have the expected
 * shape. Either way the resource is fetched instead.
 */
type MergeBuilder = (event: InventoryEvent) => MergeFn | null;

type EventTypeDef =
  { carries: 'resource' | 'nothing' | 'deletion' } | { carries: 'change'; merge: MergeBuilder };

const attachPolicy: MergeBuilder = (event) => {
  const policyArn = event.policyArn;
  if (typeof policyArn !== 'string' || policyArn === '') return null;
  return (attributes) => {
    const attached = policyList(attributes);
    if (!attached) return null;
    if (attached.some((policy) => policy.PolicyArn === policyArn)) return attributes;
    // The event has only the ARN. The name is its last segment, as in
    // `arn:aws:iam::aws:policy/AdministratorAccess`.
    const policy = { PolicyName: policyArn.split('/').pop() ?? policyArn, PolicyArn: policyArn };
    return { ...attributes, AttachedPolicies: [...attached, policy] };
  };
};

const detachPolicy: MergeBuilder = (event) => {
  const policyArn = event.policyArn;
  if (typeof policyArn !== 'string' || policyArn === '') return null;
  return (attributes) => {
    const attached = policyList(attributes);
    if (!attached) return null;
    return {
      ...attributes,
      AttachedPolicies: attached.filter((policy) => policy.PolicyArn !== policyArn),
    };
  };
};

/** Every event type the simulator documents. To support another, add a line. */
export const SUPPORTED_EVENTS: Record<string, EventTypeDef> = {
  'resource.created': { carries: 'resource' },
  'resource.updated': { carries: 'resource' },
  'resource.deleted': { carries: 'deletion' },
  'iam.policy.attached': { carries: 'change', merge: attachPolicy },
  'iam.policy.detached': { carries: 'change', merge: detachPolicy },
  's3.bucket.policy.changed': { carries: 'nothing' },
};

/** A type that is not listed: use the whole resource if it is there, else fetch it. */
const UNLISTED_EVENT: EventTypeDef = { carries: 'resource' };

/** `AttachedPolicies` as a list of objects, or null if it is anything else. */
function policyList(attributes: Json): Json[] | null {
  const value = attributes.AttachedPolicies;
  if (!Array.isArray(value)) return null;
  const isObject = (item: unknown): item is Json => typeof item === 'object' && item !== null;
  return value.every(isObject) ? value : null;
}

/** Turns an event into the change the write path applies. */
export function toChange(event: InventoryEvent): Change {
  const occurredAt = new Date(event.occurredAt);
  const identity = {
    arn: event.arn,
    type: event.resourceType,
    region: event.region,
    accountId: event.accountId,
    id: null,
  };
  const withInput = (input: Input): Change => ({ identity, input, lastModified: occurredAt });

  // `Object.hasOwn`, because the type is the sender's text: a type named
  // `constructor` must not find `Object.prototype.constructor`.
  const def =
    (Object.hasOwn(SUPPORTED_EVENTS, event.type) && SUPPORTED_EVENTS[event.type]) || UNLISTED_EVENT;

  switch (def.carries) {
    case 'deletion':
      return withInput({ kind: 'delete', version: event.version });
    case 'resource': {
      const resource = wholeResource(event);
      if (resource) return snapshotChange(resource, 'event', occurredAt);
      break;
    }
    case 'change': {
      const merge = def.merge(event);
      if (merge) return withInput({ kind: 'change', version: event.version, occurredAt, merge });
      break;
    }
    case 'nothing':
      break;
  }
  // It carries nothing we can use, so the resource is fetched.
  return withInput({ kind: 'notify', version: event.version, occurredAt });
}

/** The event's `resource`, if it is well formed and about the ARN and version the event names. */
function wholeResource(event: InventoryEvent): Resource | null {
  const { success, data } = resourceSchema.safeParse(event.resource);
  return success && data.arn === event.arn && data.version === event.version ? data : null;
}
