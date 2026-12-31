import { z } from 'zod';
import { QUEUE_NAMES } from '../platform/queue/queues.ts';

/**
 * Every setting the backend reads, with its default. One schema for all four
 * processes: each process uses the part it needs.
 */
const schema = z.object({
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
  /** A file to append a readable copy of the logs to. Compose sets it. */
  LOG_FILE: z.string().default(''),

  /** One connected customer account. First column of every key. */
  TENANT_ID: z.string().min(1).default('default'),

  DATABASE_URL: z.string().min(1).default('postgres://dave:dave@localhost:5432/dave'),
  REDIS_URL: z.string().min(1).default('redis://localhost:6379'),
  /** Prefix of every BullMQ key in Redis. Tests set their own to stay apart. */
  QUEUE_PREFIX: z.string().min(1).default('dave'),

  INVENTORY_API_URL: z.string().min(1).default('http://localhost:4000'),
  /** Regions to scan. The simulator's README names these three. */
  REGIONS: z
    .string()
    .default('us-east-1,eu-west-1,ap-southeast-2')
    .transform((value) => splitList(value)),
  /** Resources per list call. The simulator accepts 1 to 100. */
  SCAN_PAGE_LIMIT: z.coerce.number().int().min(1).max(100).default(100),
  /** Simulator calls per second across all workers. */
  INVENTORY_RATE_PER_SECOND: z.coerce.number().int().min(1).default(8),
  INVENTORY_TIMEOUT_MS: z.coerce.number().int().min(100).default(10_000),
  /** Tries for one simulator call before the slice or fetch is given up. */
  INVENTORY_MAX_ATTEMPTS: z.coerce.number().int().min(1).default(5),
  /** First retry delay; it doubles on each further try. */
  INVENTORY_BACKOFF_MS: z.coerce.number().int().min(1).default(500),

  RESCAN_INTERVAL_SECONDS: z.coerce.number().int().min(1).default(120),
  /** A scan still running after this long is marked abandoned. */
  SCAN_TIMEOUT_SECONDS: z.coerce.number().int().min(1).default(300),
  /** `full`: the brief's rule. `slice`: delete per fully read slice. */
  SCAN_DELETE_MODE: z.enum(['full', 'slice']).default('full'),

  SIM_WEBHOOK_SECRET: z.string().min(1).default('change-me-webhook-secret'),
  WEBHOOK_TOLERANCE_SECONDS: z.coerce.number().int().min(1).default(300),

  /** The graph copy. Nothing but `graph-sync` jobs uses it. */
  NEO4J_URI: z.string().min(1).default('bolt://localhost:7687'),
  NEO4J_USER: z.string().min(1).default('neo4j'),
  NEO4J_PASSWORD: z.string().min(1).default('neo4jneo4j'),

  /** Where to send traces (OTLP over HTTP), for example `http://jaeger:4318`. Empty: tracing is off. */
  OTEL_EXPORTER_OTLP_ENDPOINT: z.string().default(''),

  /** The receiver's HTTP port. */
  BACKEND_PORT: z.coerce.number().int().default(3000),
  /** Health endpoint of the worker and the findings consumer. */
  HEALTH_PORT: z.coerce.number().int().default(3001),

  /** Which queues this worker serves: `all`, or a comma-separated list. */
  WORKER_QUEUES: z
    .string()
    .default('all')
    .transform((value, ctx) => {
      if (value.trim() === 'all') return 'all' as const;
      const names = splitList(value);
      const known: readonly string[] = Object.values(QUEUE_NAMES);
      for (const name of names) {
        if (!known.includes(name)) {
          ctx.addIssue({ code: 'custom', message: `unknown queue "${name}"` });
        }
      }
      return names;
    }),
  /** How often the relay looks for outbox rows and pending checks. */
  RELAY_POLL_MS: z.coerce.number().int().min(10).default(500),
});

function splitList(value: string): string[] {
  return value
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

type Env = z.infer<typeof schema>;

export interface AppConfig {
  logLevel: Env['LOG_LEVEL'];
  /** Null: no file, only stdout. */
  logFile: string | null;
  tenantId: string;
  databaseUrl: string;
  redisUrl: string;
  queuePrefix: string;
  inventory: {
    apiUrl: string;
    regions: string[];
    pageLimit: number;
    ratePerSecond: number;
    timeoutMs: number;
    maxAttempts: number;
    backoffMs: number;
  };
  scan: {
    rescanIntervalSeconds: number;
    timeoutSeconds: number;
    deleteMode: Env['SCAN_DELETE_MODE'];
  };
  webhook: { secret: string; toleranceSeconds: number };
  neo4j: { uri: string; user: string; password: string };
  /** The trace collector's base URL, or null when tracing is off. */
  tracingEndpoint: string | null;
  receiverPort: number;
  healthPort: number;
  workerQueues: 'all' | string[];
  relayPollMs: number;
}

/** Reads and validates the environment. Throws with every problem listed. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const problems = parsed.error.issues
      .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid configuration: ${problems}`);
  }
  const e = parsed.data;
  return {
    logLevel: e.LOG_LEVEL,
    logFile: e.LOG_FILE === '' ? null : e.LOG_FILE,
    tenantId: e.TENANT_ID,
    databaseUrl: e.DATABASE_URL,
    redisUrl: e.REDIS_URL,
    queuePrefix: e.QUEUE_PREFIX,
    inventory: {
      apiUrl: e.INVENTORY_API_URL.replace(/\/+$/, ''),
      regions: e.REGIONS,
      pageLimit: e.SCAN_PAGE_LIMIT,
      ratePerSecond: e.INVENTORY_RATE_PER_SECOND,
      timeoutMs: e.INVENTORY_TIMEOUT_MS,
      maxAttempts: e.INVENTORY_MAX_ATTEMPTS,
      backoffMs: e.INVENTORY_BACKOFF_MS,
    },
    scan: {
      rescanIntervalSeconds: e.RESCAN_INTERVAL_SECONDS,
      timeoutSeconds: e.SCAN_TIMEOUT_SECONDS,
      deleteMode: e.SCAN_DELETE_MODE,
    },
    webhook: { secret: e.SIM_WEBHOOK_SECRET, toleranceSeconds: e.WEBHOOK_TOLERANCE_SECONDS },
    neo4j: { uri: e.NEO4J_URI, user: e.NEO4J_USER, password: e.NEO4J_PASSWORD },
    tracingEndpoint: e.OTEL_EXPORTER_OTLP_ENDPOINT.trim() || null,
    receiverPort: e.BACKEND_PORT,
    healthPort: e.HEALTH_PORT,
    workerQueues: e.WORKER_QUEUES,
    relayPollMs: e.RELAY_POLL_MS,
  };
}
