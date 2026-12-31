import {
  BadRequestException,
  Controller,
  Headers,
  HttpCode,
  Inject,
  Post,
  Req,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import type { Request } from 'express';
import { APP_CONFIG } from '../../config/config.module.ts';
import type { AppConfig } from '../../config/config.ts';
import { LogEvent } from '../../platform/logging/log-events.ts';
import { type AppLogger, LOGGER, errorFields } from '../../platform/logging/logger.ts';
import { METRICS, type Metrics } from '../../platform/metrics/metrics.ts';
import { JOB_QUEUE, type JobQueue } from '../../platform/queue/job-queue.ts';
import { QUEUE_NAMES } from '../../platform/queue/queues.ts';
import { SpanKind, inSpan } from '../../platform/tracing/tracing.ts';
import { withTimeout } from '../../platform/with-timeout.ts';
import { eventSchema, payloadOf } from './event-types.ts';
import { verifySignature } from './signature.ts';

/**
 * How long to wait for Redis to take the job. The simulator wants an answer
 * within 2 seconds, so give up before that and say 503.
 */
const QUEUE_TIMEOUT_MS = 1500;

/**
 * The webhook. It verifies, validates and queues, and
 * does nothing else: no database, no dedupe. Every delivery that
 * passes becomes one job, and a worker logs what became of it.
 */
@Controller('webhooks')
export class WebhookController {
  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(JOB_QUEUE) private readonly queue: JobQueue,
    @Inject(LOGGER) private readonly logger: AppLogger,
    @Inject(METRICS) private readonly metrics: Metrics,
  ) {}

  @Post('inventory')
  @HttpCode(202)
  async receive(
    @Req() request: Request,
    @Headers('x-sim-signature') signature: string | undefined,
    @Headers('x-sim-timestamp') timestamp: string | undefined,
    @Headers('x-sim-event-id') eventIdHeader: string | undefined,
  ): Promise<{ status: 'queued'; eventId: string }> {
    // The first span of a trace: the event job continues from here.
    return inSpan(
      'webhook POST /webhooks/inventory',
      { ...(eventIdHeader && { 'event.id': eventIdHeader }) },
      () => this.handle(request, signature, timestamp, eventIdHeader),
      SpanKind.SERVER,
    );
  }

  private async handle(
    request: Request,
    signature: string | undefined,
    timestamp: string | undefined,
    eventIdHeader: string | undefined,
  ): Promise<{ status: 'queued'; eventId: string }> {
    const tenantId = this.config.tenantId;
    const reject = (status: number, reason: string): void => {
      this.metrics.webhookAnswered(status);
      this.logger.warn(
        { event: LogEvent.WebhookRejected, tenantId, eventId: eventIdHeader, status, reason },
        'webhook delivery rejected',
      );
    };

    // 1. Who sent it. The signature covers the bytes as received; the body
    // arrives unparsed (see `configureHttp`).
    const rawBody = Buffer.isBuffer(request.body) ? request.body : Buffer.alloc(0);
    const check = verifySignature({
      secret: this.config.webhook.secret,
      timestamp,
      signature,
      rawBody,
      nowMs: Date.now(),
      toleranceSeconds: this.config.webhook.toleranceSeconds,
    });
    if (!check.ok) {
      reject(401, check.reason);
      throw new UnauthorizedException(check.reason);
    }

    // 2. What it says. Parsed from the same bytes that were verified.
    let body: unknown;
    try {
      body = JSON.parse(rawBody.toString('utf8'));
    } catch {
      reject(400, 'body is not JSON');
      throw new BadRequestException('body is not JSON');
    }
    const parsed = eventSchema.safeParse(body);
    if (!parsed.success) {
      const reason = parsed.error.issues
        .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
        .join('; ');
      reject(400, reason);
      throw new BadRequestException(reason);
    }
    const event = parsed.data;

    // 3. Keep it. 202 only once Redis has the job; 503 makes the simulator retry.
    try {
      await withTimeout(
        this.queue.add(QUEUE_NAMES.events, 'event.received', {
          tenantId,
          event,
          receivedAt: new Date().toISOString(),
        }),
        QUEUE_TIMEOUT_MS,
        `no answer from the queue in ${QUEUE_TIMEOUT_MS} ms`,
      );
    } catch (error) {
      this.metrics.webhookAnswered(503);
      this.logger.error(
        {
          event: LogEvent.WebhookRejected,
          tenantId,
          eventId: event.eventId,
          status: 503,
          reason: 'the queue did not confirm the event',
          ...errorFields(error),
        },
        // After a timeout the job may still have been added. The sender's
        // retry is then a duplicate, which the worker ignores.
        'the queue did not confirm the delivery; asking the sender to retry',
      );
      throw new ServiceUnavailableException('could not queue the event');
    }

    this.metrics.webhookAnswered(202);
    this.logger.info(
      {
        event: LogEvent.WebhookReceived,
        tenantId,
        eventId: event.eventId,
        eventType: event.type,
        resourceType: event.resourceType,
        arn: event.arn,
        version: event.version,
        payload: payloadOf(event),
      },
      'webhook delivery queued',
    );
    return { status: 'queued', eventId: event.eventId };
  }
}
