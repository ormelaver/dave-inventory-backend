import { type Server, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config/config.ts';
import { HttpInventoryClient } from '../../src/modules/inventory-client/http-inventory.client.ts';
import { silentLogger } from '../../src/platform/logging/logger.ts';
import { Metrics } from '../../src/platform/metrics/metrics.ts';
import { sample } from '../support/sample.ts';

/** The client against a local HTTP server that answers like the simulator. */

const resource = {
  arn: 'arn:aws:s3:::b1',
  id: 'b1',
  type: 's3:bucket',
  region: 'eu-west-1',
  accountId: '1',
  tags: { env: 'prod' },
  version: 2,
  lastModified: '2026-12-01T00:00:00.000Z',
  attributes: { Policy: null },
};

let server: Server;
let client: HttpInventoryClient;
const metrics = new Metrics('test');
const seen: string[] = [];

beforeAll(async () => {
  server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://x');
    seen.push(url.pathname + url.search);
    const send = (status: number, body: unknown, headers: Record<string, string> = {}) => {
      response.writeHead(status, { 'content-type': 'application/json', ...headers });
      response.end(typeof body === 'string' ? body : JSON.stringify(body));
    };
    switch (url.searchParams.get('type') ?? url.pathname) {
      case 'ok':
        return send(200, { resources: [resource], nextCursor: 'c2' });
      case 'last':
        return send(200, { resources: [], nextCursor: null });
      case 'limited':
        return send(429, { error: 'TooManyRequests' }, { 'retry-after': '2' });
      case 'limited-no-header':
        return send(429, {});
      case 'denied':
        return send(403, { error: 'AccessDenied', message: 'not authorized to read x' });
      case 'broken':
        return send(503, { error: 'ServiceUnavailable', message: 'try again' });
      case 'bad-request':
        return send(400, { error: 'ValidationError', message: 'unknown type' });
      case 'not-json':
        return send(200, '<html>');
      case 'wrong-shape':
        return send(200, { resources: [{ ...resource, version: 'two' }], nextCursor: null });
      case 'slow':
        return void setTimeout(() => send(200, { resources: [], nextCursor: null }), 500);
      case '/v1/resources/arn:aws:s3:::b1':
        return send(200, resource);
      default:
        return send(404, { error: 'NotFound' });
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  client = new HttpInventoryClient(
    loadConfig({ INVENTORY_API_URL: `http://127.0.0.1:${port}`, INVENTORY_TIMEOUT_MS: '200' }),
    silentLogger,
    metrics,
  );
});

afterAll(() => new Promise<void>((resolve) => void server.close(() => resolve())));

const list = (type: string, region: string | null = 'us-east-1', cursor: string | null = null) =>
  client.listPage({ type, region, cursor, limit: 100 });

describe('HttpInventoryClient', () => {
  it('returns a page and its cursor', async () => {
    const result = await list('ok');
    expect(result).toEqual({ kind: 'ok', value: { resources: [resource], nextCursor: 'c2' } });
    // The call is counted where it is made. At least 1: the counter is shared by this file's tests.
    expect(
      sample(await metrics.text(), 'dave_inventory_calls_total', {
        operation: 'list',
        result: 'ok',
      }),
    ).toBeGreaterThanOrEqual(1);
  });

  it('sends type, region, cursor and limit, and leaves region out for global types', async () => {
    seen.length = 0;
    await list('last', 'eu-west-1', 'abc');
    await list('last', null);
    expect(seen).toEqual([
      '/v1/resources?type=last&region=eu-west-1&cursor=abc&limit=100',
      '/v1/resources?type=last&limit=100',
    ]);
  });

  it('reports a 429 with the wait from Retry-After, in milliseconds', async () => {
    expect(await list('limited')).toEqual({ kind: 'rate-limited', retryAfterMs: 2000 });
    expect(await list('limited-no-header')).toEqual({ kind: 'rate-limited', retryAfterMs: 1000 });
  });

  it('reports a 403 as denied, with the message', async () => {
    expect(await list('denied')).toEqual({ kind: 'denied', message: 'not authorized to read x' });
  });

  it('reports a 5xx as a failure worth retrying', async () => {
    expect(await list('broken')).toEqual({
      kind: 'failed',
      retryable: true,
      status: 503,
      message: 'try again',
    });
  });

  it('reports a 400 as a failure not worth retrying', async () => {
    expect(await list('bad-request')).toMatchObject({
      kind: 'failed',
      retryable: false,
      status: 400,
    });
  });

  it('reports a body that is not JSON, or has the wrong shape, as retryable', async () => {
    expect(await list('not-json')).toMatchObject({ kind: 'failed', retryable: true });
    const wrong = await list('wrong-shape');
    expect(wrong).toMatchObject({ kind: 'failed', retryable: true });
    expect(wrong.kind === 'failed' && wrong.message).toContain('resources.0.version');
  });

  it('reports a timeout as retryable, without throwing', async () => {
    expect(await list('slow')).toMatchObject({ kind: 'failed', retryable: true, status: null });
  });

  it('fetches one resource by ARN, and reports 404 as not found', async () => {
    expect(await client.fetchResource('arn:aws:s3:::b1')).toEqual({ kind: 'ok', value: resource });
    expect(await client.fetchResource('arn:aws:s3:::gone')).toEqual({ kind: 'not-found' });
  });

  it('reports a refused connection as retryable', async () => {
    const dead = new HttpInventoryClient(
      loadConfig({ INVENTORY_API_URL: 'http://127.0.0.1:1' }),
      silentLogger,
      metrics,
    );
    expect(await dead.fetchResource('arn:aws:s3:::b1')).toMatchObject({
      kind: 'failed',
      retryable: true,
      status: null,
    });
  });
});
