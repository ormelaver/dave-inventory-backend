import type { Resource } from '../../../src/modules/inventory/resource.ts';
import { LogEvent } from '../../../src/platform/logging/log-events.ts';
import { QUEUE_NAMES } from '../../../src/platform/queue/queues.ts';
import { type TestSystem, queueIdle } from './harness.ts';
import { until } from './until.ts';

/** Builders for events shaped like the simulator's, and ways to deliver them. */

let counter = 0;

export interface TestEvent extends Record<string, unknown> {
  eventId: string;
  type: string;
  occurredAt: string;
  arn: string;
  resourceType: string;
  region: string;
  accountId: string;
  version: number;
}

interface Options {
  eventId?: string;
  occurredAt?: Date;
}

function envelope(type: string, resource: Resource, version: number, options: Options): TestEvent {
  return {
    eventId: options.eventId ?? `evt_${++counter}`,
    type,
    occurredAt: (options.occurredAt ?? new Date()).toISOString(),
    arn: resource.arn,
    resourceType: resource.type,
    region: resource.region,
    accountId: resource.accountId,
    version,
  };
}

/** `resource.updated` carrying the whole resource. */
export const updated = (resource: Resource, options: Options = {}): TestEvent => ({
  ...envelope('resource.updated', resource, resource.version, options),
  resource,
});

/** `resource.created` carrying the whole resource. */
export const created = (resource: Resource, options: Options = {}): TestEvent => ({
  ...envelope('resource.created', resource, resource.version, options),
  resource,
});

/** `resource.deleted` at `version`. */
export const deleted = (resource: Resource, version: number, options: Options = {}): TestEvent =>
  envelope('resource.deleted', resource, version, options);

/** An event that carries nothing but the new version, like `s3.bucket.policy.changed`. */
export const changed = (
  resource: Resource,
  version: number,
  options: Options & { type?: string } = {},
): TestEvent => envelope(options.type ?? 's3.bucket.policy.changed', resource, version, options);

export const policyAttached = (
  role: Resource,
  policyArn: string,
  version: number,
  options: Options = {},
): TestEvent => ({ ...envelope('iam.policy.attached', role, version, options), policyArn });

export const policyDetached = (
  role: Resource,
  policyArn: string,
  version: number,
  options: Options = {},
): TestEvent => ({ ...envelope('iam.policy.detached', role, version, options), policyArn });

/** Puts an event on the queue, as the receiver does after verifying it. */
export async function deliver(system: TestSystem, ...events: TestEvent[]): Promise<void> {
  for (const event of events) {
    await system.queues.add(QUEUE_NAMES.events, 'event.received', {
      tenantId: system.tenantId,
      event,
      receivedAt: new Date().toISOString(),
    });
  }
}

const OUTCOME_EVENTS: string[] = [
  LogEvent.EventApplied,
  LogEvent.EventMerged,
  LogEvent.EventRefetch,
  LogEvent.EventIgnored,
];

/** The logged outcome of every processed event, in order: `evt_1 applied`. */
export function outcomes(system: TestSystem): string[] {
  return system.logger.lines
    .filter((line) => OUTCOME_EVENTS.includes(line.event))
    .map((line) => `${line.eventId} ${String(line.outcome)}`);
}

/** Delivers events one at a time, waiting for each outcome, so their order is fixed. */
export async function deliverInOrder(system: TestSystem, ...events: TestEvent[]): Promise<void> {
  for (const event of events) {
    const before = outcomes(system).length;
    await deliver(system, event);
    await until(() => outcomes(system).length > before, 10_000, `the outcome of ${event.eventId}`);
  }
}

/** Waits until no fetch job is waiting or running. */
export async function fetchesSettled(system: TestSystem): Promise<void> {
  await until(() => queueIdle(system, QUEUE_NAMES.inventoryApi), 10_000, 'fetch jobs to finish');
}

/** The `refetch.result` outcomes logged so far. */
export function refetchResults(system: TestSystem): string[] {
  return system.logger.of(LogEvent.RefetchResult).map((line) => String(line.outcome));
}
