import type { LoggerService } from '@nestjs/common';
import { pino } from 'pino';
import { LogEvent, type LogEventName } from './log-events.ts';
import { traceFields } from '../tracing/tracing.ts';
import { callerFields } from './caller.ts';
import { jobFields } from './job-context.ts';
import { openLogFile } from './log-file.ts';

/**
 * What the code passes to a log call. `event` is required so every line can
 * be grepped; the named fields are the ids lines are searched by; anything
 * else that describes the event is allowed.
 *
 * A written line has more. The logger adds `time`, `level`, `service` and
 * `msg`, inside a job `jobId` (`job-context.ts`), with tracing on `traceId`,
 * and `file` (with the line) and `function`: where in the code the line
 * was logged (`caller.ts`). Stdout has all of it as JSON. `logs/backend.log` is a readable
 * copy that puts the common fields first, without their names, and leaves
 * out `stack` (`log-file.ts`).
 */
export interface LogFields {
  event: LogEventName;
  tenantId?: string;
  scanId?: string;
  eventId?: string;
  arn?: string;
  ruleId?: string;
  /** What went wrong, and where in the code. Both come from `errorFields`. */
  error?: string;
  stack?: string;
  [key: string]: unknown;
}

/** The logger the application code uses: one JSON object per line on stdout, and a readable copy in `LOG_FILE`. */
export interface AppLogger {
  debug(fields: LogFields, message?: string): void;
  info(fields: LogFields, message?: string): void;
  warn(fields: LogFields, message?: string): void;
  error(fields: LogFields, message?: string): void;
}

/** Injection token for `AppLogger`. */
export const LOGGER = Symbol('LOGGER');

/** The settings a logger needs. `AppConfig` has them. */
export interface LogConfig {
  logLevel: pino.Level;
  /** Where to append the readable copy. Null: stdout only. */
  logFile: string | null;
}

export function createLogger(service: string, config: LogConfig): AppLogger {
  const file = config.logFile === null ? null : openLogFile(config.logFile);
  const logger = createPino({ service }, config.logLevel, file, true);
  if (config.logFile !== null && !file) {
    logger.warn(
      // Named here: frames of this folder are never taken as the caller.
      {
        event: LogEvent.LogFileUnavailable,
        logFile: config.logFile,
        file: 'platform/logging/logger.ts',
        function: 'createLogger',
      },
      'cannot write the log file; logging to stdout only',
    );
  }
  return logger;
}

function createPino(
  base: Record<string, string>,
  level: pino.Level,
  file: ReturnType<typeof openLogFile>,
  /** Add `file` and `function`. Off for NestJS's own messages, which our code does not write. */
  nameCaller: boolean,
) {
  const stdout = pino.destination({ dest: 1, sync: true });
  return pino(
    {
      level,
      base,
      timestamp: pino.stdTimeFunctions.isoTime,
      // A line written while a job runs says which job, and with tracing on
      // a line written inside a span says which trace. Every line says where
      // in the code it was logged. The line's own fields come first and win
      // over these. pino calls this only for a line it is going to write.
      mixin: () => ({ ...jobFields(), ...traceFields(), ...(nameCaller && callerFields()) }),
      mixinMergeStrategy: (own, added) => ({ ...own, ...added, ...own }),
      formatters: { level: (label) => ({ level: label }) },
    },
    // Without a level of its own, a stream drops debug lines.
    file
      ? pino.multistream([
          { level, stream: stdout },
          { level, stream: file },
        ])
      : stdout,
  );
}

/** A logger that drops everything, for tests. */
export const silentLogger: AppLogger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

/** Turns an unknown thrown value into fields that survive JSON. */
export function errorFields(error: unknown): { error: string; stack?: string } {
  if (error instanceof Error) return { error: error.message, stack: error.stack };
  return { error: String(error) };
}

/**
 * Sends NestJS's own messages (start-up, unhandled errors) through the same
 * JSON logger, so the container log has one format.
 */
export class NestLogger implements LoggerService {
  private readonly out;

  constructor(service: string, config: LogConfig) {
    this.out = createPino(
      { service, event: 'framework' },
      config.logLevel === 'debug' ? 'debug' : 'warn',
      config.logFile === null ? null : openLogFile(config.logFile),
      false,
    );
  }

  log(message: unknown, context?: string): void {
    this.out.info({ context }, String(message));
  }
  warn(message: unknown, context?: string): void {
    this.out.warn({ context }, String(message));
  }
  error(message: unknown, stack?: string, context?: string): void {
    this.out.error({ context, stack }, String(message));
  }
  debug(message: unknown, context?: string): void {
    this.out.debug({ context }, String(message));
  }
}
