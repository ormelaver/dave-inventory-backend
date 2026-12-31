/**
 * The queues, the jobs each one carries and their payloads. Every payload
 * carries `tenantId`.
 */
export const QUEUE_NAMES = {
  /** One job per webhook delivery. */
  events: 'events',
  /** The only queue whose jobs call the simulator. Rate limited. */
  inventoryApi: 'inventory-api',
  /** `scan.start`, from the schedule and from `cli.js scan`. */
  scanControl: 'scan-control',
  /** A wake-up to run one check for one tenant. */
  evaluate: 'evaluate',
  /** `finding.opened` and `finding.resolved`, read by findings-consumer. */
  findingEvents: 'finding-events',
  /** "These resources changed": copy them to the graph. */
  graphSync: 'graph-sync',
  /** Jobs that failed on their last try, on their way to the `dead_letters` table. */
  deadLetter: 'dead-letter',
} as const;

export type QueueName = (typeof QUEUE_NAMES)[keyof typeof QUEUE_NAMES];

/**
 * The queues whose jobs are kept when they fail for good. Left out:
 * `evaluate` (the relay asks again while the request is in Postgres),
 * `scan-control` (the schedule asks again) and `dead-letter` itself.
 */
export const DEAD_LETTER_SOURCES: readonly QueueName[] = [
  QUEUE_NAMES.events,
  QUEUE_NAMES.inventoryApi,
  QUEUE_NAMES.graphSync,
  QUEUE_NAMES.findingEvents,
];

/**
 * The ids in a job's payload that log lines are searched by. The queue
 * runner adds them to its own lines about a job (`job.retrying`,
 * `job.failed`, `job.retried`), so one search finds those lines together
 * with the lines the job itself wrote.
 */
export function jobIds(data: unknown): Record<string, string | number> {
  if (typeof data !== 'object' || data === null) return {};
  const payload = data as Record<string, unknown>;
  // A webhook delivery holds its id inside the event.
  const event =
    typeof payload.event === 'object' && payload.event !== null
      ? (payload.event as Record<string, unknown>)
      : {};
  const all: Record<string, unknown> = { ...payload, eventId: payload.eventId ?? event.eventId };
  const names = ['scanId', 'eventId', 'ruleId', 'findingId', 'arn'];
  // A page job is one call for one slice: these say which call.
  if (typeof payload.scanId === 'string') names.push('type', 'region', 'page');
  const ids: Record<string, string | number> = {};
  for (const name of names) {
    const value = all[name];
    if (typeof value === 'string' || typeof value === 'number') ids[name] = value;
  }
  return ids;
}

/** A webhook delivery exactly as the receiver validated it. */
export interface EventJob {
  tenantId: string;
  /** The parsed request body. The worker classifies and applies it. */
  event: Record<string, unknown>;
  /** When the receiver took it. The worker logs how long it then waited. */
  receivedAt: string;
}

/** One list call: one page of one slice of one scan. */
export interface ListPageJob {
  tenantId: string;
  scanId: string;
  type: string;
  /** A region name, or `global` for global types. */
  region: string;
  cursor: string | null;
  /** 1 for the first page. */
  page: number;
}

/** One fetch of a single resource, asked for by an event. */
export interface FetchResourceJob {
  tenantId: string;
  arn: string;
  /** The version the event announced. */
  version: number;
  eventId: string;
  /** From the event, used only if the fetch returns 404 for an unknown ARN. */
  resourceType: string;
  region: string;
  accountId: string;
}

export interface ScanStartJob {
  tenantId: string;
  trigger: 'schedule' | 'manual';
}

export interface EvaluateJob {
  tenantId: string;
  ruleId: string;
}

export interface FindingEventJob {
  /** The outbox row id. Stable across republishing, so consumers can dedupe. */
  outboxId: string;
  tenantId: string;
  type: 'finding.opened' | 'finding.resolved';
  findingId: string;
  ruleId: string;
  arn: string;
  occurredAt: string;
  /** Why the finding resolved, as text; absent on `finding.opened`. */
  reason?: string;
  /** The same as the number stored in `findings.resolved_reason` (`resolved-reasons.ts`). */
  reasonCode?: number;
  /** The ids behind the reason, for example the instance a volume is now attached to. */
  seen?: Record<string, unknown>;
  /** What asked for the run that found this: `scan:<scanId>` or `event:<eventId>`. */
  causes?: string[];
  /** The run of the check that found this. Its `evaluation.ran` log line has the same id. */
  evaluationId?: string;
  details: Record<string, unknown>;
}

/** ARNs whose current state must be copied from Postgres to the graph. */
export interface GraphSyncJob {
  tenantId: string;
  arns: string[];
  /** The outbox row this came from; absent on jobs queued by `graph:rebuild`. */
  outboxId?: string;
}

/** A job that ran out of tries, with what is needed to look at it and to run it again. */
export interface DeadLetterJob {
  /** The failed job's tenant, or `unknown` if its payload named none. */
  tenantId: string;
  queue: string;
  jobName: string;
  jobId: string;
  /** The failed job's payload, unchanged. */
  payload: unknown;
  error: string;
  /** How many times it was tried. */
  attempts: number;
  failedAt: string;
}

/** Queue name → job name → payload. */
export interface JobPayloads {
  events: { 'event.received': EventJob };
  'inventory-api': { 'list-page': ListPageJob; 'fetch-resource': FetchResourceJob };
  'scan-control': { 'scan.start': ScanStartJob };
  evaluate: { evaluate: EvaluateJob };
  'finding-events': { 'finding.opened': FindingEventJob; 'finding.resolved': FindingEventJob };
  'graph-sync': { 'model.changed': GraphSyncJob };
  'dead-letter': { 'job.dead': DeadLetterJob };
}

export type JobName<Q extends QueueName> = keyof JobPayloads[Q] & string;
