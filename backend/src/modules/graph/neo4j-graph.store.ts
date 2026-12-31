import neo4j, { type Driver, type ManagedTransaction } from 'neo4j-driver';
import {
  type GraphCounts,
  type GraphNode,
  type GraphStore,
  labelOf,
  relationshipOf,
} from './graph-store.ts';

export interface Neo4jSettings {
  uri: string;
  user: string;
  password: string;
}

/**
 * The only code that talks to Neo4j.
 *
 * One node per resource, labelled `Resource` and with a label for its type.
 * A node is identified by `tenantId` and `arn`. Scalars are properties;
 * the nested attributes are one JSON string, because a Neo4j property
 * cannot hold a nested object. A relationship to a resource we do not hold
 * ends at a node with `stub: true`.
 *
 * Labels and relationship types are passed as values (`n:$(row.label)`,
 * `[:$(edge.type)]`), which needs Neo4j 5.26 or later.
 */
export class Neo4jGraphStore implements GraphStore {
  private readonly driver: Driver;
  private prepared: Promise<void> | null = null;

  constructor(settings: Neo4jSettings) {
    // Creating the driver does not connect; the first query does.
    this.driver = neo4j.driver(settings.uri, neo4j.auth.basic(settings.user, settings.password), {
      // Counts come back as JavaScript numbers.
      disableLosslessIntegers: true,
      connectionAcquisitionTimeout: 5000,
      connectionTimeout: 3000,
      // A write that hits a deadlock or a lost connection is retried by the
      // driver for this long. Kept short: while Neo4j is down a job holds a
      // Postgres connection for as long as its try lasts, and the queue
      // retries the job anyway.
      maxTransactionRetryTime: 5000,
    });
  }

  /**
   * Creates the uniqueness constraint once per process. It is what makes
   * MERGE safe when two writers create the same node at once, and it gives
   * the lookups by ARN their index.
   */
  private prepare(): Promise<void> {
    return (this.prepared ??= this.driver
      .executeQuery(
        `CREATE CONSTRAINT resource_identity IF NOT EXISTS
         FOR (n:Resource) REQUIRE (n.tenantId, n.arn) IS UNIQUE`,
      )
      .then(
        () => undefined,
        (error: unknown) => {
          this.prepared = null; // try again on the next call
          throw error;
        },
      ));
  }

  async apply(tenantId: string, change: { upsert: GraphNode[]; remove: string[] }): Promise<void> {
    if (change.upsert.length === 0 && change.remove.length === 0) return;
    await this.prepare();
    const session = this.driver.session();
    try {
      // One transaction: the nodes and their relationships change together.
      // Neo4j ends it after 15 seconds, so a write that hangs lets go.
      await session.executeWrite((tx) => this.write(tx, tenantId, change), { timeout: 15_000 });
    } finally {
      await session.close();
    }
  }

  private async write(
    tx: ManagedTransaction,
    tenantId: string,
    change: { upsert: GraphNode[]; remove: string[] },
  ): Promise<void> {
    // 1. The nodes. `SET n = ...` replaces every property. The label for
    //    the type travels with each row (`n:$(...)` takes a label from a
    //    value); a label from an earlier type, if any, is taken off.
    if (change.upsert.length > 0) {
      await tx.run(
        `UNWIND $rows AS row
         MERGE (n:Resource {tenantId: $tenantId, arn: row.arn})
         SET n = row.props
         SET n:$(row.label)
         WITH n, [l IN labels(n) WHERE NOT l IN ['Resource', row.label]] AS old
         REMOVE n:$(old)`,
        {
          tenantId,
          rows: change.upsert.map((node) => ({
            arn: node.arn,
            label: labelOf(node.type),
            props: properties(tenantId, node),
          })),
        },
      );
    }

    // 2. Their relationships are replaced: drop the old ones, then create
    //    the current ones. The old targets are kept for step 4.
    const touched = [...change.upsert.map((node) => node.arn), ...change.remove];
    const dropped = await tx.run(
      `MATCH (n:Resource {tenantId: $tenantId})-[r]->(t) WHERE n.arn IN $arns
       WITH r, t.arn AS target
       DELETE r
       RETURN collect(DISTINCT target) AS targets`,
      { tenantId, arns: touched },
    );
    const oldTargets = (dropped.records[0]?.get('targets') ?? []) as string[];
    const edges = change.upsert.flatMap((node) =>
      node.edges.map((edge) => ({
        src: node.arn,
        dst: edge.dstArn,
        type: relationshipOf(edge.kind),
      })),
    );
    if (edges.length > 0) {
      await tx.run(
        `UNWIND $edges AS edge
         MATCH (s:Resource {tenantId: $tenantId, arn: edge.src})
         MERGE (t:Resource {tenantId: $tenantId, arn: edge.dst})
           ON CREATE SET t.stub = true
         CREATE (s)-[:$(edge.type)]->(t)`,
        { tenantId, edges },
      );
    }

    // 3. Resources that are gone become stubs: no properties, no type label.
    if (change.remove.length > 0) {
      await tx.run(
        `MATCH (n:Resource {tenantId: $tenantId}) WHERE n.arn IN $arns
         SET n = {tenantId: $tenantId, arn: n.arn, stub: true}
         WITH n, [l IN labels(n) WHERE l <> 'Resource'] AS old
         REMOVE n:$(old)`,
        { tenantId, arns: change.remove },
      );
    }

    // 4. Stubs nothing points at are deleted. Only the nodes this change
    //    could have orphaned are looked at, found through the index.
    const candidates = [...new Set([...oldTargets, ...change.remove])];
    if (candidates.length > 0) {
      await tx.run(
        `MATCH (s:Resource {tenantId: $tenantId}) WHERE s.arn IN $arns AND s.stub AND NOT ()-->(s)
         DELETE s`,
        { tenantId, arns: candidates },
      );
    }
  }

  async clear(tenantId?: string): Promise<void> {
    await this.driver.executeQuery(
      tenantId === undefined
        ? `MATCH (n:Resource) DETACH DELETE n`
        : `MATCH (n:Resource {tenantId: $tenantId}) DETACH DELETE n`,
      { tenantId },
    );
  }

  async counts(tenantId: string): Promise<GraphCounts> {
    const nodes = await this.driver.executeQuery(
      `MATCH (n:Resource {tenantId: $tenantId})
       RETURN count(CASE WHEN n.stub THEN null ELSE 1 END) AS resources,
              count(CASE WHEN n.stub THEN 1 END) AS stubs,
              sum(CASE WHEN n.stub THEN 0 ELSE n.version END) AS versions`,
      { tenantId },
    );
    const relationships = await this.driver.executeQuery(
      `MATCH (:Resource {tenantId: $tenantId})-[r]->() RETURN count(r) AS relationships`,
      { tenantId },
    );
    return {
      resources: Number(nodes.records[0]?.get('resources') ?? 0),
      stubs: Number(nodes.records[0]?.get('stubs') ?? 0),
      relationships: Number(relationships.records[0]?.get('relationships') ?? 0),
      versions: Number(nodes.records[0]?.get('versions') ?? 0),
    };
  }

  async close(): Promise<void> {
    await this.driver.close();
  }

  /** Nest calls this when the process stops. */
  onApplicationShutdown(): Promise<void> {
    return this.close();
  }
}

/** The properties of a resource's node. */
function properties(tenantId: string, node: GraphNode): Record<string, unknown> {
  const props: Record<string, unknown> = {
    tenantId,
    arn: node.arn,
    type: node.type,
    region: node.region,
    accountId: node.accountId,
    id: node.id,
    // A plain JavaScript number would be stored as a float.
    version: neo4j.int(node.version),
    stub: false,
    attributes_json: JSON.stringify(node.attributes),
  };
  if (typeof node.tags.Name === 'string') props.name = node.tags.Name;
  // Tags are written by people; they are shown, and no check reads them.
  for (const [key, value] of Object.entries(node.tags)) {
    if (typeof value === 'string') props[`tag_${key}`] = value;
  }
  return props;
}
