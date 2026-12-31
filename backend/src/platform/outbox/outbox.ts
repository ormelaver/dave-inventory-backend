import type { Tx } from '../db/database.ts';
import { outbox } from '../db/schema.ts';
import { QUEUE_NAMES } from '../queue/queues.ts';
import { currentTraceparent } from '../tracing/tracing.ts';

/**
 * The outbox. A message is written here in the same
 * transaction as the change it announces, so either both exist or neither.
 * The relay publishes the rows to the queue afterwards.
 */

/** Which queue each topic goes to. The job's name is the topic. */
export const TOPIC_ROUTES = {
  'finding.opened': QUEUE_NAMES.findingEvents,
  'finding.resolved': QUEUE_NAMES.findingEvents,
  /** Payload: `{ arns }`. Written by whatever changes the model. */
  'model.changed': QUEUE_NAMES.graphSync,
} as const;

export type Topic = keyof typeof TOPIC_ROUTES;

export const TOPICS = Object.keys(TOPIC_ROUTES) as Topic[];

export async function writeOutbox(
  tx: Tx,
  tenantId: string,
  topic: Topic,
  payload: Record<string, unknown>,
): Promise<void> {
  await tx.insert(outbox).values({ tenantId, topic, payload, traceparent: currentTraceparent() });
}

/** At most this many ARNs in one `model.changed` row, so one graph job stays small. */
const ARNS_PER_ROW = 200;

/** Says "these resources changed", in the transaction that changed them. */
export async function writeModelChanged(tx: Tx, tenantId: string, arns: string[]): Promise<void> {
  for (let start = 0; start < arns.length; start += ARNS_PER_ROW) {
    await writeOutbox(tx, tenantId, 'model.changed', {
      arns: arns.slice(start, start + ARNS_PER_ROW),
    });
  }
}

/** The job id of an outbox row. The same row published twice is one job (while BullMQ keeps it). */
export const outboxJobId = (id: number): string => `outbox-${id}`;
