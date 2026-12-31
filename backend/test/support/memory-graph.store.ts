import type { GraphCounts, GraphNode, GraphStore } from '../../src/modules/graph/graph-store.ts';

/** A graph kept in memory, for tests of the code that feeds the graph. */
export class MemoryGraphStore implements GraphStore {
  readonly nodes = new Map<string, GraphNode>();
  /** Set to make every call fail, like a Neo4j that is down. */
  failing = false;
  /** Runs before each write. A test uses it to hold one write back. */
  beforeApply: () => Promise<void> = () => Promise.resolve();

  get(tenantId: string, arn: string): GraphNode | undefined {
    return this.nodes.get(this.key(tenantId, arn));
  }

  private key = (tenantId: string, arn: string) => `${tenantId}\n${arn}`;

  async apply(tenantId: string, change: { upsert: GraphNode[]; remove: string[] }): Promise<void> {
    if (this.failing) throw new Error('the graph database is down');
    await this.beforeApply();
    for (const node of change.upsert) this.nodes.set(this.key(tenantId, node.arn), node);
    for (const arn of change.remove) this.nodes.delete(this.key(tenantId, arn));
  }

  clear(tenantId?: string): Promise<void> {
    for (const key of [...this.nodes.keys()]) {
      if (tenantId === undefined || key.startsWith(`${tenantId}\n`)) this.nodes.delete(key);
    }
    return Promise.resolve();
  }

  counts(tenantId: string): Promise<GraphCounts> {
    const mine = [...this.nodes].filter(([key]) => key.startsWith(`${tenantId}\n`));
    const held = new Set(mine.map(([, node]) => node.arn));
    const targets = new Set(mine.flatMap(([, node]) => node.edges.map((edge) => edge.dstArn)));
    return Promise.resolve({
      resources: mine.length,
      stubs: [...targets].filter((arn) => !held.has(arn)).length,
      relationships: mine.reduce((sum, [, node]) => sum + node.edges.length, 0),
      versions: mine.reduce((sum, [, node]) => sum + node.version, 0),
    });
  }

  close(): Promise<void> {
    return Promise.resolve();
  }
}
