import { type Type } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { loadConfig } from '../config/config.ts';
import { LogEvent } from '../platform/logging/log-events.ts';
import { type AppLogger, LOGGER, NestLogger } from '../platform/logging/logger.ts';
import { startTracing, stopTracing } from '../platform/tracing/tracing.ts';

/** Passed to `NestFactory.create`: we choose the body parser ourselves, below. */
export const HTTP_OPTIONS = { bodyParser: false } as const;

/**
 * Makes every request body arrive as the bytes that were sent
 * (`request.body` is a Buffer). The webhook must check the signature over
 * those exact bytes before anything parses them, so no JSON parser runs in
 * front of the controller, and a compressed body is refused (415) instead of
 * being unpacked. A body over 1 MB gets 413. Both are answered by the parser,
 * before the controller, so they leave no `webhook.rejected` log line.
 */
export function configureHttp(app: NestExpressApplication): void {
  app.useBodyParser('raw', { type: () => true, limit: '1mb', inflate: false });
}

/**
 * Starts one process: builds the module, listens on `port` and shuts down
 * cleanly on SIGTERM. Every long-running process serves at least `/healthz`.
 */
export async function startProcess(
  service: string,
  rootModule: Type<unknown>,
  port: number,
): Promise<NestExpressApplication> {
  const config = loadConfig();
  // Before anything creates a span.
  startTracing(service, { endpoint: config.tracingEndpoint });
  const app = await NestFactory.create<NestExpressApplication>(rootModule, {
    ...HTTP_OPTIONS,
    logger: new NestLogger(service, config),
  });
  configureHttp(app);
  const logger = app.get<AppLogger>(LOGGER);
  // On SIGTERM and SIGINT: run each provider's shutdown hooks, so workers
  // finish their current jobs and then the connections close; then send the
  // spans those jobs ended with. Nest's own `enableShutdownHooks` ends the
  // process right after the hooks, which leaves no place for the second step.
  let stopping = false;
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.on(signal, () => {
      if (stopping) return;
      stopping = true;
      logger.info({ event: LogEvent.ProcessStopping, signal }, `${service} stopping`);
      void app
        .close()
        .then(stopTracing)
        .then(
          () => process.exit(0),
          () => process.exit(1),
        );
    });
  }
  await app.listen(port);
  logger.info({ event: LogEvent.ProcessStarted, port }, `${service} started`);
  return app;
}
