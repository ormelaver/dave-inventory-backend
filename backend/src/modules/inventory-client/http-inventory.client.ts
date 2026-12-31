import { Inject, Injectable } from '@nestjs/common';
import { z } from 'zod';
import { APP_CONFIG } from '../../config/config.module.ts';
import type { AppConfig } from '../../config/config.ts';
import { LogEvent } from '../../platform/logging/log-events.ts';
import { type AppLogger, LOGGER } from '../../platform/logging/logger.ts';
import { METRICS, type Metrics } from '../../platform/metrics/metrics.ts';
import { SpanKind, inSpan } from '../../platform/tracing/tracing.ts';
import { type Resource, resourceSchema } from '../inventory/resource.ts';
import type { InventoryClient, InventoryResult, ListQuery, Page } from './inventory-client.ts';

const pageSchema = z.object({
  resources: z.array(resourceSchema),
  nextCursor: z.string().nullable(),
});

/** Used when a 429 has no usable `Retry-After` header. */
const DEFAULT_RETRY_AFTER_MS = 1000;
/** A longer wait than this is treated as this. */
const MAX_RETRY_AFTER_MS = 60_000;

/** `InventoryClient` over HTTP, against the simulator's API. */
@Injectable()
export class HttpInventoryClient implements InventoryClient {
  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(LOGGER) private readonly logger: AppLogger,
    @Inject(METRICS) private readonly metrics: Metrics,
  ) {}

  listPage(query: ListQuery): Promise<InventoryResult<Page>> {
    const url = new URL(`${this.config.inventory.apiUrl}/v1/resources`);
    url.searchParams.set('type', query.type);
    if (query.region !== null) url.searchParams.set('region', query.region);
    if (query.cursor !== null) url.searchParams.set('cursor', query.cursor);
    url.searchParams.set('limit', String(query.limit));
    return this.timed('list', () => this.get(url, pageSchema));
  }

  fetchResource(arn: string): Promise<InventoryResult<Resource>> {
    // The simulator takes the ARN in the path with its `:` and `/` as they
    // are. encodeURI leaves those alone and escapes spaces and non-ASCII;
    // it also leaves `?` and `#`, which no ARN contains.
    const url = new URL(`${this.config.inventory.apiUrl}/v1/resources/${encodeURI(arn)}`);
    return this.timed('fetch', () => this.get(url, resourceSchema));
  }

  /** Times each call, counts it, and logs it at debug level. */
  private async timed<T>(
    operation: 'list' | 'fetch',
    call: () => Promise<InventoryResult<T>>,
  ): Promise<InventoryResult<T>> {
    const started = performance.now();
    const result = await inSpan(`inventory ${operation}`, {}, call, SpanKind.CLIENT);
    const durationMs = Math.round(performance.now() - started);
    this.metrics.inventoryCall(operation, result.kind, durationMs);
    this.logger.debug(
      { event: LogEvent.InventoryCall, operation, result: result.kind, durationMs },
      'inventory API call',
    );
    return result;
  }

  private async get<T>(url: URL, schema: z.ZodType<T>): Promise<InventoryResult<T>> {
    let response: Response;
    let text: string;
    try {
      response = await fetch(url, {
        signal: AbortSignal.timeout(this.config.inventory.timeoutMs),
        headers: { accept: 'application/json' },
      });
      text = await response.text();
    } catch (error) {
      // No answer: timeout, refused connection, broken connection.
      const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
      return { kind: 'failed', retryable: true, status: null, message };
    }

    const { status } = response;
    if (status === 429) {
      return { kind: 'rate-limited', retryAfterMs: retryAfterMs(response.headers) };
    }
    if (status === 403) return { kind: 'denied', message: errorMessage(text) };
    if (status === 404) return { kind: 'not-found' };
    if (status >= 500) {
      return { kind: 'failed', retryable: true, status, message: errorMessage(text) };
    }
    if (status !== 200) {
      // A 400 means our request is wrong; sending it again gives the same answer.
      return { kind: 'failed', retryable: false, status, message: errorMessage(text) };
    }

    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      return { kind: 'failed', retryable: true, status, message: 'response is not JSON' };
    }
    const parsed = schema.safeParse(json);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      const where = issue ? `${issue.path.join('.')}: ${issue.message}` : 'unknown';
      return {
        kind: 'failed',
        retryable: true,
        status,
        message: `response has an unexpected shape (${where})`,
      };
    }
    return { kind: 'ok', value: parsed.data };
  }
}

/** `Retry-After` is in seconds. */
function retryAfterMs(headers: Headers): number {
  const seconds = Number(headers.get('retry-after'));
  if (!Number.isFinite(seconds) || seconds <= 0) return DEFAULT_RETRY_AFTER_MS;
  return Math.min(seconds * 1000, MAX_RETRY_AFTER_MS);
}

/** The simulator's error bodies are JSON with a `message`; fall back to the text. */
function errorMessage(body: string): string {
  try {
    const parsed = JSON.parse(body) as { message?: unknown; error?: unknown };
    if (typeof parsed.message === 'string') return parsed.message;
    if (typeof parsed.error === 'string') return parsed.error;
  } catch {
    // not JSON
  }
  return body.slice(0, 300);
}
