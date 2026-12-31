/**
 * Every value the `event` field of a log line can take. The reviewers grep
 * the logs by these names, so they are listed in one place and never built
 * from strings elsewhere.
 */
export const LogEvent = {
  // Process lifecycle
  ProcessStarted: 'process.started',
  ProcessStopping: 'process.stopping',
  MigrationsApplied: 'migrations.applied',
  MigrationsFailed: 'migrations.failed',
  LogFileUnavailable: 'log-file.unavailable',
  LogFileEmptied: 'log-file.emptied',
  SystemReset: 'system.reset',

  // Queue plumbing
  JobFailed: 'job.failed',
  JobRetrying: 'job.retrying',
  /** A job that had failed before ran to its end. */
  JobRetried: 'job.retried',
  JobDead: 'job.dead',
  JobRequeued: 'job.requeued',
  DeadLetterLost: 'dead-letter.lost',
  /** BullMQ reported trouble it handles itself: a lost lock, Redis unreachable. */
  WorkerError: 'worker.error',
  RateLimitWait: 'inventory.rate-limited',
  /** One call to the inventory API. Debug level: there is one per page. */
  InventoryCall: 'inventory.call',

  // Scans
  ScanStarted: 'scan.started',
  ScanSkipped: 'scan.skipped',
  ScanAbandoned: 'scan.abandoned',
  /** Debug level: `scan.finished` has the totals. */
  ScanSliceSucceeded: 'scan.slice.succeeded',
  ScanSliceDenied: 'scan.slice.denied',
  ScanSliceFailed: 'scan.slice.failed',
  /** A resource differs from what we held. Debug level when we held nothing. */
  ScanFoundChange: 'scan.found-change',
  ScanFinished: 'scan.finished',

  // The model
  ResourceDeleted: 'resource.deleted',
  ResourceCorrected: 'resource.corrected',
  ResourceTypeUnknown: 'resource.type-unknown',

  // Webhook and events
  WebhookReceived: 'webhook.received',
  WebhookRejected: 'webhook.rejected',
  EventApplied: 'event.applied',
  EventMerged: 'event.merged',
  EventRefetch: 'event.refetch',
  EventIgnored: 'event.ignored',
  RefetchResult: 'refetch.result',

  // Findings
  EvaluationRan: 'evaluation.ran',
  EvaluationSkipped: 'evaluation.skipped',
  FindingOpened: 'finding.opened',
  FindingResolved: 'finding.resolved',
  OutboxPublished: 'outbox.published',
  RelayError: 'relay.error',

  // The graph copy
  GraphSynced: 'graph.synced',
  GraphRebuildQueued: 'graph.rebuild.queued',
} as const;

export type LogEventName = (typeof LogEvent)[keyof typeof LogEvent];
