import type { Resource } from '../inventory/resource.ts';

/**
 * The only way the backend talks to the simulator. One method call is one
 * HTTP request. The client never retries and never sleeps: it reports what
 * happened and the queue decides what to do.
 */
export interface InventoryClient {
  /** One page of one slice. `region` is null for global types. */
  listPage(query: ListQuery): Promise<InventoryResult<Page>>;
  /** One resource by ARN. */
  fetchResource(arn: string): Promise<InventoryResult<Resource>>;
}

export interface ListQuery {
  type: string;
  region: string | null;
  cursor: string | null;
  limit: number;
}

export interface Page {
  resources: Resource[];
  /** Null on the last page. */
  nextCursor: string | null;
}

/** Every way a call can end. Callers must handle each one. */
export type InventoryResult<T> =
  | { kind: 'ok'; value: T }
  /** 429. Wait this long before any further call. */
  | { kind: 'rate-limited'; retryAfterMs: number }
  /** 403. This type and region cannot be read right now; other calls still work. */
  | { kind: 'denied'; message: string }
  /** 404. For a single fetch: the resource does not exist. */
  | { kind: 'not-found' }
  /**
   * Anything else. `retryable` is true for 5xx, timeouts, network errors and
   * bodies that do not parse; false for a 4xx that would fail again.
   */
  | { kind: 'failed'; retryable: boolean; status: number | null; message: string };

/** Injection token for `InventoryClient`. */
export const INVENTORY_CLIENT = Symbol('INVENTORY_CLIENT');
