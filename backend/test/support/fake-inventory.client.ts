import type { Resource } from '../../src/modules/inventory/resource.ts';
import { resourceType } from '../../src/modules/resource-types/index.ts';
import type {
  InventoryClient,
  InventoryResult,
  ListQuery,
  Page,
} from '../../src/modules/inventory-client/inventory-client.ts';

/** The answer of a simulator that is failing: a 500, worth retrying. */
export const serverError = {
  kind: 'failed',
  retryable: true,
  status: 500,
  message: 'InternalError',
} as const;

/** A scripted answer. An `ok` one must fit the call it answers (a page for a list, a resource for a fetch). */
type Scripted = InventoryResult<Page> | InventoryResult<Resource> | 'pass';

/**
 * An in-memory stand-in for the simulator, for tests. It holds a set of
 * resources and answers like the real API. A test can script the next
 * answers for a slice or an ARN (a 429, a 500, a 403) and can hold calls
 * back to control timing.
 */
export class FakeInventoryClient implements InventoryClient {
  private readonly resources = new Map<string, Resource>();
  private readonly scripts = new Map<string, Scripted[]>();
  private readonly denied = new Set<string>();
  private readonly gates = new Map<string, Promise<void>>();
  private readonly releases = new Set<() => void>();

  /** Every call made, in order: `list ec2:vpc us-east-1 <cursor>` or `fetch <arn>`. */
  readonly calls: string[] = [];

  /** Adds or replaces resources. */
  put(...resources: Resource[]): void {
    for (const resource of resources) this.resources.set(resource.arn, resource);
  }

  remove(arn: string): void {
    this.resources.delete(arn);
  }

  get(arn: string): Resource | undefined {
    return this.resources.get(arn);
  }

  /**
   * Queues answers for the next calls to a slice (`ec2:vpc|us-east-1`,
   * `s3:bucket|global`) or to a fetch (`fetch|<arn>`). `'pass'` lets one
   * call through to the normal answer.
   */
  script(key: string, ...answers: Scripted[]): void {
    this.scripts.set(key, [...(this.scripts.get(key) ?? []), ...answers]);
  }

  /** Makes a slice answer 403 until `allow` is called, as the simulator's denied slice does. */
  deny(type: string, region: string): void {
    this.denied.add(`${type}|${region}`);
  }

  allow(type: string, region: string): void {
    this.denied.delete(`${type}|${region}`);
  }

  /** Makes calls for `key` wait until the returned function is called. */
  hold(key: string): () => void {
    let open!: () => void;
    const gate = new Promise<void>((resolve) => (open = resolve));
    this.gates.set(key, gate);
    const release = () => {
      if (this.gates.get(key) === gate) this.gates.delete(key);
      this.releases.delete(release);
      open();
    };
    this.releases.add(release);
    return release;
  }

  /** Lets every held call go. A test's teardown calls this so that nothing waits for ever. */
  releaseAll(): void {
    for (const release of [...this.releases]) release();
  }

  async listPage(query: ListQuery): Promise<InventoryResult<Page>> {
    const region = query.region ?? 'global';
    const key = `${query.type}|${region}`;
    this.calls.push(`list ${query.type} ${region} ${query.cursor ?? '-'}`);
    // The answer is fixed when the call arrives; a held call is a response
    // still on its way, which may be stale by the time it is applied.
    const answer = this.listAnswer(query, key, region);
    await this.gates.get(key);
    return answer;
  }

  private listAnswer(query: ListQuery, key: string, region: string): InventoryResult<Page> {
    const scripted = this.scripts.get(key)?.shift();
    if (scripted && scripted !== 'pass') return scripted as InventoryResult<Page>;
    if (this.denied.has(key)) {
      return { kind: 'denied', message: `not authorized to read ${query.type} in ${region}` };
    }

    const isGlobal = resourceType(query.type)?.scope === 'global';
    const all = [...this.resources.values()]
      .filter((r) => r.type === query.type && (isGlobal || r.region === region))
      .sort((a, b) => a.arn.localeCompare(b.arn));
    const start = query.cursor === null ? 0 : Number(query.cursor);
    const end = start + query.limit;
    return {
      kind: 'ok',
      value: {
        resources: all.slice(start, end).map((r) => structuredClone(r)),
        nextCursor: end < all.length ? String(end) : null,
      },
    };
  }

  async fetchResource(arn: string): Promise<InventoryResult<Resource>> {
    const key = `fetch|${arn}`;
    this.calls.push(`fetch ${arn}`);
    const answer = this.fetchAnswer(arn, key);
    await this.gates.get(key);
    return answer;
  }

  private fetchAnswer(arn: string, key: string): InventoryResult<Resource> {
    const scripted = this.scripts.get(key)?.shift();
    if (scripted && scripted !== 'pass') return scripted as InventoryResult<Resource>;

    const resource = this.resources.get(arn);
    if (!resource) return { kind: 'not-found' };
    if (this.denied.has(`${resource.type}|${sliceKeyRegion(resource)}`)) {
      return { kind: 'denied', message: `not authorized to read ${resource.type}` };
    }
    return { kind: 'ok', value: structuredClone(resource) };
  }
}

function sliceKeyRegion(resource: Resource): string {
  return resourceType(resource.type)?.scope === 'global' ? 'global' : resource.region;
}
