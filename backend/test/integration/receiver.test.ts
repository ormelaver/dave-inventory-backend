import 'reflect-metadata';
import type { Server } from 'node:http';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { afterEach, describe, expect, inject, it } from 'vitest';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { HTTP_OPTIONS, configureHttp } from '../../src/apps/bootstrap.ts';
import { ReceiverModule } from '../../src/apps/receiver.module.ts';
import { APP_CONFIG } from '../../src/config/config.module.ts';
import { type AppConfig, loadConfig } from '../../src/config/config.ts';
import { sign } from '../../src/modules/events/signature.ts';
import { LogEvent } from '../../src/platform/logging/log-events.ts';
import { LOGGER } from '../../src/platform/logging/logger.ts';
import { METRICS, type Metrics } from '../../src/platform/metrics/metrics.ts';
import { sample } from '../support/sample.ts';
import { BullJobQueue } from '../../src/platform/queue/bullmq.job-queue.ts';
import { QUEUE_NAMES } from '../../src/platform/queue/queues.ts';
import { resourceRow } from './support/db.ts';
import { updated } from './support/events.ts';
import { bump, volume } from './support/fixtures.ts';
import { RecordingLogger, createSystem } from './support/harness.ts';
import { TcpProxy, freePort } from './support/tcp-proxy.ts';
import { until } from './support/until.ts';

/**
 * The receiver as NestJS builds it (the real `ReceiverModule`), over HTTP.
 */

const SECRET = 'test-secret';
/** The app's HTTP server, typed for supertest. */
const http = (target: INestApplication): Server => target.getHttpServer() as Server;
const PATH = '/webhooks/inventory';

describe('webhook receiver', () => {
  let app: INestApplication | undefined;
  let config: AppConfig;
  let logger: RecordingLogger;
  let metrics: Metrics;
  const answered = async (status: number) =>
    sample(await metrics.text(), 'dave_webhook_deliveries_total', { status: String(status) });

  async function start(env: Record<string, string> = {}): Promise<INestApplication> {
    config = loadConfig({
      REDIS_URL: inject('redisUrl'),
      QUEUE_PREFIX: `test-${Math.random().toString(36).slice(2)}`,
      TENANT_ID: 'test-tenant',
      SIM_WEBHOOK_SECRET: SECRET,
      ...env,
    });
    logger = new RecordingLogger();
    const moduleRef = await Test.createTestingModule({ imports: [ReceiverModule] })
      .overrideProvider(APP_CONFIG)
      .useValue(config)
      .overrideProvider(LOGGER)
      .useValue(logger)
      .compile();
    // The same HTTP set-up as the real process (`startProcess`).
    const created = moduleRef.createNestApplication<NestExpressApplication>({
      ...HTTP_OPTIONS,
      logger: false,
    });
    configureHttp(created);
    await created.init();
    metrics = created.get<Metrics>(METRICS);
    app = created;
    return created;
  }

  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  const event = (overrides: Record<string, unknown> = {}) => ({
    eventId: 'evt_1',
    type: 's3.bucket.policy.changed',
    occurredAt: new Date().toISOString(),
    arn: 'arn:aws:s3:::orders-backups',
    resourceType: 's3:bucket',
    region: 'eu-west-1',
    accountId: '111122223333',
    version: 2,
    ...overrides,
  });

  /** Posts `body` signed like the simulator does, unless told otherwise. */
  function post(
    target: INestApplication,
    body: string,
    options: { timestamp?: string; signature?: string; secret?: string } = {},
  ) {
    const timestamp = options.timestamp ?? String(Math.floor(Date.now() / 1000));
    return request(http(target))
      .post(PATH)
      .set('content-type', 'application/json')
      .set('x-sim-event-id', 'evt_1')
      .set('x-sim-timestamp', timestamp)
      .set('x-sim-signature', options.signature ?? sign(options.secret ?? SECRET, timestamp, body))
      .send(body);
  }

  const queued = (target: INestApplication) =>
    target.get(BullJobQueue).queue(QUEUE_NAMES.events).getJobs(['waiting']);

  it('accepts a signed event with 202 and queues it as received', async () => {
    const target = await start();
    const body = JSON.stringify(event({ somethingNew: { nested: true } }));

    const response = await post(target, body);

    expect(response.status).toBe(202);
    expect(response.body).toEqual({ status: 'queued', eventId: 'evt_1' });
    const jobs = await queued(target);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]?.data).toMatchObject({
      tenantId: 'test-tenant',
      event: JSON.parse(body) as Record<string, unknown>,
    });
    expect(await answered(202)).toBe(1);
    expect(logger.of(LogEvent.WebhookReceived)[0]).toMatchObject({
      eventId: 'evt_1',
      eventType: 's3.bucket.policy.changed',
      resourceType: 's3:bucket',
      version: 2,
      payload: { somethingNew: { nested: true } },
    });
  });

  it('does not dedupe: the same delivery twice is two jobs', async () => {
    const target = await start();
    const body = JSON.stringify(event());
    await post(target, body);
    await post(target, body);
    expect(await queued(target)).toHaveLength(2);
  });

  it('verifies the bytes as sent, whatever their spacing', async () => {
    const target = await start();
    const body = JSON.stringify(event(), null, 2) + '\n';
    expect((await post(target, body)).status).toBe(202);
  });

  it('a bad signature gets 401 and nothing is queued', async () => {
    const target = await start();
    const body = JSON.stringify(event());

    const wrongSecret = await post(target, body, { secret: 'not-the-secret' });
    const timestamp = String(Math.floor(Date.now() / 1000));
    const tampered = await post(target, body.replace('"version":2', '"version":9'), {
      timestamp,
      signature: sign(SECRET, timestamp, body),
    });
    const garbage = await post(target, body, { signature: 'v1=nope' });
    const missing = await request(http(target))
      .post(PATH)
      .set('content-type', 'application/json')
      .send(body);

    expect([wrongSecret.status, tampered.status, garbage.status, missing.status]).toEqual([
      401, 401, 401, 401,
    ]);
    expect(await queued(target)).toHaveLength(0);
    expect(logger.of(LogEvent.WebhookRejected).map((line) => line.reason)).toEqual([
      'bad-signature',
      'bad-signature',
      'bad-signature',
      'missing-headers',
    ]);
  });

  it('a correctly signed request with an old timestamp gets 401', async () => {
    const target = await start({ WEBHOOK_TOLERANCE_SECONDS: '300' });
    const body = JSON.stringify(event());
    const old = String(Math.floor(Date.now() / 1000) - 301);
    const recent = String(Math.floor(Date.now() / 1000) - 31);

    expect((await post(target, body, { timestamp: old })).status).toBe(401);
    expect(await queued(target)).toHaveLength(0);
    // A retry 31 seconds later, the simulator's last, is still inside the window.
    expect((await post(target, body, { timestamp: recent })).status).toBe(202);
  });

  it('a signed body that is not a valid event gets 400 and nothing is queued', async () => {
    const target = await start();
    const withoutVersion: Record<string, unknown> = event();
    delete withoutVersion.version;

    const notJson = await post(target, '{"eventId": ');
    const empty = await post(target, '');
    const missingField = await post(target, JSON.stringify(withoutVersion));
    const badVersion = await post(target, JSON.stringify(event({ version: 'two' })));

    expect([notJson.status, empty.status, missingField.status, badVersion.status]).toEqual([
      400, 400, 400, 400,
    ]);
    expect(await queued(target)).toHaveLength(0);
    expect(logger.of(LogEvent.WebhookRejected).map((line) => line.status)).toEqual([
      400, 400, 400, 400,
    ]);
    expect(await answered(400)).toBe(4);
  });

  it('a body sent without a JSON content type is still verified and accepted', async () => {
    const target = await start();
    const body = JSON.stringify(event());
    const timestamp = String(Math.floor(Date.now() / 1000));
    const response = await request(http(target))
      .post(PATH)
      .set('content-type', 'text/plain')
      .set('x-sim-timestamp', timestamp)
      .set('x-sim-signature', sign(SECRET, timestamp, body))
      .send(body);
    expect(response.status).toBe(202);
  });

  it('with Redis down it answers 503 in time for the sender to retry', async () => {
    // Nothing listens on port 1.
    const target = await start({ REDIS_URL: 'redis://127.0.0.1:1' });
    const startedAt = Date.now();

    const response = await post(target, JSON.stringify(event()));

    expect(response.status).toBe(503);
    expect(Date.now() - startedAt).toBeLessThan(2000);
    expect(logger.of(LogEvent.WebhookRejected)[0]).toMatchObject({ status: 503, level: 'error' });
    expect(await answered(503)).toBe(1);
    const health = await request(http(target)).get('/healthz');
    expect(health.status).toBe(503);
  });

  it('after Redis comes back, the same process accepts deliveries again', async () => {
    // Redis is "down": nothing listens on the port the receiver is given.
    const port = await freePort();
    const target = await start({ REDIS_URL: `redis://127.0.0.1:${port}` });
    const body = JSON.stringify(event());
    expect((await post(target, body)).status).toBe(503);

    // Redis is "back": the port now leads to the real one.
    const proxy = await TcpProxy.listen(port, inject('redisUrl'));
    try {
      await until(async () => (await request(http(target)).get('/healthz')).status === 200);
      expect((await post(target, body)).status).toBe(202);
      expect(await queued(target)).toHaveLength(1);
    } finally {
      await proxy.close();
    }
  });

  it('a Redis that stops answering gets 503 before the sender gives up', async () => {
    const port = await freePort();
    const proxy = await TcpProxy.listen(port, inject('redisUrl'));
    try {
      const target = await start({ REDIS_URL: `redis://127.0.0.1:${port}` });
      const body = JSON.stringify(event());
      expect((await post(target, body)).status).toBe(202);

      // The connection stays open and nothing comes back: only our own
      // timeout can answer in time.
      proxy.freeze();
      const startedAt = Date.now();
      const response = await post(target, body);
      const took = Date.now() - startedAt;

      expect(response.status).toBe(503);
      expect(took).toBeGreaterThanOrEqual(1400);
      expect(took).toBeLessThan(2000);
    } finally {
      await proxy.close();
    }
  });

  it('200 events in a burst are each answered well inside 2 seconds', async () => {
    const target = await start();
    await target.listen(0);
    const url = (await target.getUrl()).replace('[::1]', '127.0.0.1') + PATH;
    const timestamp = String(Math.floor(Date.now() / 1000));

    const durations = await Promise.all(
      Array.from({ length: 200 }, async (_, n) => {
        const body = JSON.stringify(event({ eventId: `evt_${n}`, version: n + 1 }));
        const startedAt = performance.now();
        const response = await fetch(url, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-sim-timestamp': timestamp,
            'x-sim-signature': sign(SECRET, timestamp, body),
          },
          body,
        });
        await response.arrayBuffer();
        expect(response.status).toBe(202);
        return performance.now() - startedAt;
      }),
    );

    expect(Math.max(...durations)).toBeLessThan(1000);
    expect(
      await target.get(BullJobQueue).queue(QUEUE_NAMES.events).getJobCountByTypes('waiting'),
    ).toBe(200);
  });

  it('healthz answers 200 while Redis is reachable', async () => {
    const target = await start();
    const response = await request(http(target)).get('/healthz');
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ status: 'ok', checks: { redis: 'ok' } });
  });

  it("end to end: a signed delivery to the receiver ends up in the worker's database", async () => {
    const system = await createSystem();
    try {
      // The receiver and the worker share only Redis and the queue prefix.
      const target = await start({
        QUEUE_PREFIX: system.config.queuePrefix,
        TENANT_ID: system.tenantId,
      });
      system.startWorkers();
      const v2 = bump(volume('vol-1'));
      const delivery = updated(v2, { eventId: 'evt_e2e' });

      expect((await post(target, JSON.stringify(delivery))).status).toBe(202);

      await until(async () => (await resourceRow(system, v2.arn))?.version === 2);
      expect(system.logger.of(LogEvent.EventApplied)[0]).toMatchObject({
        eventId: 'evt_e2e',
        outcome: 'applied',
      });
    } finally {
      await system.close();
    }
  });
});
