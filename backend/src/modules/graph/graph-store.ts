/**
 * The graph copy of the model. Postgres is the
 * source of truth; this copy exists for browsing and for path questions.
 * Nothing reads it to make a decision, so it may lag and may be rebuilt.
 */

/** A live resource and the relationships that start at it. */
export interface GraphNode {
  arn: string;
  type: string;
  region: string;
  accountId: string;
  id: string;
  version: number;
  tags: Record<string, unknown>;
  attributes: Record<string, unknown>;
  edges: { kind: string; dstArn: string }[];
}

export interface GraphCounts {
  /** Nodes of resources we hold. */
  resources: number;
  /** Nodes that only stand for the far end of a relationship: a resource we do not hold. */
  stubs: number;
  relationships: number;
  /** The versions of all resources added up. Equal sums mean no node is behind. */
  versions: number;
}

export interface GraphStore {
  /**
   * Makes the graph show exactly this for the ARNs named: `upsert` are
   * written with their relationships replaced, `remove` are taken out.
   * Safe to repeat.
   */
  apply(tenantId: string, change: { upsert: GraphNode[]; remove: string[] }): Promise<void>;
  /** Removes everything of one tenant, or of all tenants. */
  clear(tenantId?: string): Promise<void>;
  counts(tenantId: string): Promise<GraphCounts>;
  close(): Promise<void>;
}

/** Injection token for `GraphStore`. */
export const GRAPH_STORE = Symbol('GRAPH_STORE');

/** `ec2:internet-gateway` becomes the node label `Ec2InternetGateway`. */
export function labelOf(type: string): string {
  const label = type
    .split(/[^A-Za-z0-9]+/)
    .filter((part) => part !== '')
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join('');
  // Only letters and digits are let through, and a letter comes first.
  return /^[A-Za-z]/.test(label) ? label : `T${label}`;
}

/** `uses-security-group` becomes the relationship type `USES_SECURITY_GROUP`. */
export function relationshipOf(kind: string): string {
  const name = kind.replace(/[^A-Za-z0-9]+/g, '_').toUpperCase();
  return /^[A-Z]/.test(name) ? name : `R_${name}`;
}
