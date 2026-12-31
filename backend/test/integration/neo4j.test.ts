import neo4j, { type Driver } from 'neo4j-driver';
import { GenericContainer, type StartedTestContainer, Wait } from 'testcontainers';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { GraphNode } from '../../src/modules/graph/graph-store.ts';
import { Neo4jGraphStore } from '../../src/modules/graph/neo4j-graph.store.ts';

/**
 * The Cypher of the graph copy, against a real Neo4j in a container (the
 * same image compose uses). Starting it takes about 20 seconds, so only
 * this file does.
 */

const PASSWORD = 'test-password';
let container: StartedTestContainer;
let store: Neo4jGraphStore;
let driver: Driver;

const arn = (name: string) => `arn:aws:ec2:eu-west-1:1:thing/${name}`;

function node(
  name: string,
  edges: [string, string][] = [],
  extra: Partial<GraphNode> = {},
): GraphNode {
  return {
    arn: arn(name),
    type: 'ec2:instance',
    region: 'eu-west-1',
    accountId: '1',
    id: name,
    version: 1,
    tags: { Name: `name-of-${name}`, team: 'orders' },
    attributes: { Nested: { Deep: [1, 2] } },
    edges: edges.map(([kind, target]) => ({ kind, dstArn: arn(target) })),
    ...extra,
  };
}

/** Runs a read query and returns plain objects. */
async function read(query: string, parameters: Record<string, unknown> = {}) {
  const result = await driver.executeQuery(query, parameters);
  return result.records.map((record) => record.toObject() as Record<string, unknown>);
}

beforeAll(async () => {
  container = await new GenericContainer('neo4j:5-community')
    .withEnvironment({ NEO4J_AUTH: `neo4j/${PASSWORD}` })
    .withExposedPorts(7687)
    .withWaitStrategy(Wait.forLogMessage('Started.'))
    .withStartupTimeout(120_000)
    .start();
  const settings = {
    uri: `bolt://${container.getHost()}:${container.getMappedPort(7687)}`,
    user: 'neo4j',
    password: PASSWORD,
  };
  store = new Neo4jGraphStore(settings);
  driver = neo4j.driver(settings.uri, neo4j.auth.basic(settings.user, settings.password), {
    disableLosslessIntegers: true,
  });
}, 180_000);

afterAll(async () => {
  await store?.close();
  await driver?.close();
  await container?.stop();
});

beforeEach(async () => {
  await store.clear();
});

describe('Neo4jGraphStore', () => {
  it('writes a resource as a node with a type label, scalar properties and its attributes as JSON', async () => {
    await store.apply('t1', { upsert: [node('a', [], { version: 7 })], remove: [] });
    const [found] = await read(
      `MATCH (n:Resource:Ec2Instance)
       RETURN labels(n) AS labels, properties(n) AS props, valueType(n.version) AS versionType`,
    );
    expect([...(found?.labels as string[])].sort()).toEqual(['Ec2Instance', 'Resource']);
    // An integer, not a float: 7, never 7.0.
    expect(found?.versionType).toBe('INTEGER NOT NULL');
    expect(found?.props).toMatchObject({
      tenantId: 't1',
      arn: arn('a'),
      type: 'ec2:instance',
      region: 'eu-west-1',
      id: 'a',
      version: 7,
      stub: false,
      name: 'name-of-a',
      tag_team: 'orders',
      attributes_json: '{"Nested":{"Deep":[1,2]}}',
    });
    expect(await store.counts('t1')).toMatchObject({ resources: 1, stubs: 0, relationships: 0 });
  });

  it('creates relationships by kind, and a stub for a target it was not given', async () => {
    await store.apply('t1', {
      upsert: [
        node('a', [
          ['in-subnet', 'b'],
          ['uses-security-group', 'missing'],
        ]),
        node('b'),
      ],
      remove: [],
    });
    const rels = await read(
      `MATCH (s:Resource)-[r]->(t:Resource) RETURN s.id AS src, type(r) AS type, t.arn AS dst, t.stub AS stub ORDER BY type`,
    );
    expect(rels).toEqual([
      { src: 'a', type: 'IN_SUBNET', dst: arn('b'), stub: false },
      { src: 'a', type: 'USES_SECURITY_GROUP', dst: arn('missing'), stub: true },
    ]);
    expect(await store.counts('t1')).toMatchObject({ resources: 2, stubs: 1, relationships: 2 });
  });

  it('a stub becomes a full node when its resource arrives, and keeps the relationships pointing at it', async () => {
    await store.apply('t1', { upsert: [node('a', [['in-subnet', 'b']])], remove: [] });
    const [before] = await read(`MATCH (n:Resource {arn: $arn}) RETURN labels(n) AS labels`, {
      arn: arn('b'),
    });
    expect(before?.labels).toEqual(['Resource']);

    await store.apply('t1', { upsert: [node('b')], remove: [] });
    expect(await store.counts('t1')).toMatchObject({ resources: 2, stubs: 0, relationships: 1 });
    const [after] = await read(
      `MATCH (:Resource {id: 'a'})-[:IN_SUBNET]->(n) RETURN labels(n) AS labels, n.stub AS stub, n.id AS id`,
    );
    expect([...(after?.labels as string[])].sort()).toEqual(['Ec2Instance', 'Resource']);
    expect(after).toMatchObject({ stub: false, id: 'b' });
  });

  it('a resource whose type changed keeps only the label of its new type', async () => {
    await store.apply('t1', { upsert: [node('a')], remove: [] });
    await store.apply('t1', { upsert: [node('a', [], { type: 'ec2:volume' })], remove: [] });
    const [found] = await read(`MATCH (n:Resource {arn: $arn}) RETURN labels(n) AS labels`, {
      arn: arn('a'),
    });
    expect([...(found?.labels as string[])].sort()).toEqual(['Ec2Volume', 'Resource']);
  });

  it('writing the same thing again changes nothing', async () => {
    const change = { upsert: [node('a', [['in-subnet', 'b']]), node('b')], remove: [] };
    await store.apply('t1', change);
    await store.apply('t1', change);
    expect(await store.counts('t1')).toMatchObject({ resources: 2, stubs: 0, relationships: 1 });
  });

  it('replaces the relationships and properties of a resource that changed, and drops a stub nothing points at', async () => {
    await store.apply('t1', {
      upsert: [
        node('a', [
          ['in-subnet', 'gone'],
          ['in-vpc', 'v'],
        ]),
      ],
      remove: [],
    });
    await store.apply('t1', {
      upsert: [node('a', [['in-vpc', 'v']], { version: 2, tags: {} })],
      remove: [],
    });
    expect(await store.counts('t1')).toMatchObject({ resources: 1, stubs: 1, relationships: 1 });
    const [found] = await read(`MATCH (n:Resource {arn: $arn}) RETURN properties(n) AS props`, {
      arn: arn('a'),
    });
    expect(found?.props).toMatchObject({ version: 2 });
    // Properties that are no longer there are removed, not left behind.
    expect(found?.props).not.toHaveProperty('tag_team');
    expect(found?.props).not.toHaveProperty('name');
  });

  it('removes a deleted resource; one that others still point at stays as a stub', async () => {
    await store.apply('t1', {
      upsert: [node('a', [['in-subnet', 'b']]), node('b', [['in-vpc', 'v']]), node('c')],
      remove: [],
    });
    await store.apply('t1', { upsert: [], remove: [arn('b'), arn('c'), arn('never-there')] });
    expect(await store.counts('t1')).toMatchObject({ resources: 1, stubs: 1, relationships: 1 });
    const [stub] = await read(
      `MATCH (n:Resource {arn: $arn}) RETURN properties(n) AS props, labels(n) AS labels`,
      { arn: arn('b') },
    );
    expect(stub?.props).toEqual({ tenantId: 't1', arn: arn('b'), stub: true });
    // No type label is left, so a query for instances does not count it.
    expect(stub?.labels).toEqual(['Resource']);
  });

  it('a change deletes only the stubs it orphaned', async () => {
    await store.apply('t1', {
      upsert: [node('a', [['in-subnet', 'x']]), node('b', [['in-subnet', 'y']])],
      remove: [],
    });
    // `a` stops pointing at `x`; `y` is still pointed at by `b`.
    await store.apply('t1', { upsert: [node('a')], remove: [] });
    const stubs = await read(`MATCH (n:Resource {stub: true}) RETURN n.arn AS arn`);
    expect(stubs).toEqual([{ arn: arn('y') }]);
  });

  it('keeps tenants apart', async () => {
    await store.apply('t1', { upsert: [node('a', [['in-subnet', 'b']])], remove: [] });
    await store.apply('t2', { upsert: [node('a')], remove: [] });
    expect(await store.counts('t1')).toMatchObject({ resources: 1, stubs: 1, relationships: 1 });
    expect(await store.counts('t2')).toMatchObject({ resources: 1, stubs: 0, relationships: 0 });
    await store.apply('t2', { upsert: [], remove: [arn('a')] });
    await store.clear('t2');
    expect(await store.counts('t1')).toMatchObject({ resources: 1, stubs: 1, relationships: 1 });
  });

  it('writers that create the same target at the same time end with one node for it', async () => {
    const sources = Array.from({ length: 12 }, (_, i) => node(`s${i}`, [['in-vpc', 'shared']]));
    await Promise.all(sources.map((source) => store.apply('t1', { upsert: [source], remove: [] })));
    expect(await store.counts('t1')).toMatchObject({ resources: 12, stubs: 1, relationships: 12 });
  });

  it('a type or kind with unusual characters cannot change the query', async () => {
    const odd = node('odd', [['x`]->(t) DETACH DELETE t //', 'b']], {
      type: 'weird`) DETACH DELETE n //',
    });
    await store.apply('t1', { upsert: [node('keep'), odd], remove: [] });
    expect(await store.counts('t1')).toMatchObject({ resources: 2, stubs: 1, relationships: 1 });
  });
});
