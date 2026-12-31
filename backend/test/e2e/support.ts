import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import pg from 'pg';
import { sign } from '../../src/modules/events/signature.ts';

/** Helpers of the end-to-end test: compose, the database, the webhook and the simulator's API. */

const run = promisify(execFile);
export const REPO = path.resolve(import.meta.dirname, '../../..');

/** The repo's `.env`, with the defaults compose uses. */
function env(name: string, fallback: string): string {
  try {
    const line = readFileSync(path.join(REPO, '.env'), 'utf8')
      .split('\n')
      .findLast((text) => text.startsWith(`${name}=`));
    return line ? line.slice(name.length + 1).trim() || fallback : fallback;
  } catch {
    return fallback;
  }
}

export const settings = {
  secret: env('SIM_WEBHOOK_SECRET', 'change-me-webhook-secret'),
  receiverUrl: `http://localhost:${env('BACKEND_PORT', '3000')}`,
  simulatorUrl: 'http://localhost:4000',
  databaseUrl: `postgres://${env('POSTGRES_USER', 'dave')}:${env('POSTGRES_PASSWORD', 'dave')}@localhost:${env('POSTGRES_PORT', '5432')}/${env('POSTGRES_DB', 'dave')}`,
};

/** Runs a command in the repo root. `extraEnv` is added to this process's environment. */
export async function sh(
  command: string,
  args: string[],
  extraEnv: Record<string, string> = {},
): Promise<string> {
  const { stdout } = await run(command, args, {
    cwd: REPO,
    env: { ...process.env, ...extraEnv },
    maxBuffer: 256 * 1024 * 1024,
  });
  return stdout;
}

export const compose = (args: string[], extraEnv: Record<string, string> = {}) =>
  sh('docker', ['compose', ...args], extraEnv);

/**
 * The JSON log lines a service wrote since `since`, with the container each
 * came from (`worker-2`). A container that was not recreated still holds
 * the lines of earlier runs, which is why there is a `since`.
 */
export async function logs(
  service: string,
  since: Date,
): Promise<(Record<string, unknown> & { container: string })[]> {
  const out = await compose(['logs', '--no-color', '--since', since.toISOString(), service]);
  const lines = [];
  for (const text of out.split('\n')) {
    const bar = text.indexOf('|');
    const brace = text.indexOf('{');
    if (bar < 0 || brace < bar) continue;
    try {
      lines.push({
        ...(JSON.parse(text.slice(brace)) as Record<string, unknown>),
        container: text.slice(0, bar).trim(),
      });
    } catch {
      // not one of our lines
    }
  }
  return lines;
}

export const pool = new pg.Pool({ connectionString: settings.databaseUrl, max: 4 });

export async function query<T extends Record<string, unknown>>(
  text: string,
  values: unknown[] = [],
): Promise<T[]> {
  return (await pool.query(text, values)).rows as T[];
}

/** Polls until `probe` returns something other than false, null or undefined. */
export async function until<T>(
  what: string,
  timeoutMs: number,
  probe: () => Promise<T | false | null | undefined>,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastError = '';
  for (;;) {
    const value = await probe().catch((error: unknown) => {
      lastError = `; the last try failed with: ${error instanceof Error ? error.message : String(error)}`;
      return null;
    });
    if (value !== false && value !== null && value !== undefined) return value;
    if (Date.now() > deadline)
      throw new Error(`timed out after ${timeoutMs} ms waiting for: ${what}${lastError}`);
    await sleep(500);
  }
}

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Sends one signed delivery to the receiver, as the simulator does. */
export async function deliver(
  event: Record<string, unknown>,
): Promise<{ status: number; ms: number }> {
  const body = JSON.stringify(event);
  const timestamp = String(Math.floor(Date.now() / 1000));
  const started = performance.now();
  const response = await fetch(`${settings.receiverUrl}/webhooks/inventory`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-sim-event-id': String(event.eventId),
      'x-sim-timestamp': timestamp,
      'x-sim-signature': sign(settings.secret, timestamp, body),
    },
    body,
  });
  await response.arrayBuffer();
  return { status: response.status, ms: performance.now() - started };
}

/** Runs `work` over `items`, at most `limit` at a time. */
export async function inParallel<T, R>(
  items: T[],
  limit: number,
  work: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = [];
  let next = 0;
  await Promise.all(
    Array.from({ length: limit }, async () => {
      while (next < items.length) {
        const index = next++;
        results[index] = await work(items[index] as T);
      }
    }),
  );
  return results;
}

/** A shuffle that gives the same order for the same seed, so a failure can be repeated. */
export function shuffled<T>(items: T[], seed: number): T[] {
  const copy = [...items];
  let state = seed;
  const random = () => {
    state = (state * 1664525 + 1013904223) % 2 ** 32;
    return state / 2 ** 32;
  };
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [copy[i], copy[j]] = [copy[j] as T, copy[i] as T];
  }
  return copy;
}

/**
 * Lists one slice straight from the simulator: ARN to version. Null when
 * the slice is denied. Waits out 429 and retries 5xx.
 */
export async function listFromSimulator(
  type: string,
  region: string,
): Promise<Map<string, number> | null> {
  const found = new Map<string, number>();
  let cursor: string | null = null;
  do {
    const url = new URL(`${settings.simulatorUrl}/v1/resources`);
    url.searchParams.set('type', type);
    if (region !== 'global') url.searchParams.set('region', region);
    if (cursor) url.searchParams.set('cursor', cursor);
    url.searchParams.set('limit', '100');
    let page:
      { resources: { arn: string; version: number }[]; nextCursor: string | null } | undefined;
    for (let attempt = 1; !page; attempt++) {
      const response = await fetch(url);
      if (response.status === 403) return null;
      if (response.status === 200) {
        page = (await response.json()) as typeof page;
        break;
      }
      await response.arrayBuffer();
      if (attempt >= 20)
        throw new Error(`simulator answered ${response.status} twenty times for ${url.href}`);
      await sleep(response.status === 429 ? 1100 : 300);
    }
    for (const resource of page?.resources ?? []) found.set(resource.arn, resource.version);
    cursor = page?.nextCursor ?? null;
    await sleep(250); // stay well under the simulator's limit, which the workers share
  } while (cursor);
  return found;
}
