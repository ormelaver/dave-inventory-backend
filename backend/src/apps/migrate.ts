import path from 'node:path';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { loadConfig } from '../config/config.ts';
import { Database } from '../platform/db/database.ts';
import { emptyLogFileIfOver, LOG_FILE_MAX_BYTES } from '../platform/logging/log-file.ts';
import { LogEvent } from '../platform/logging/log-events.ts';
import { createLogger, errorFields } from '../platform/logging/logger.ts';

/**
 * Applies the SQL migrations in `backend/drizzle/`, then exits. Compose runs
 * this once before the other services start. Running it again is harmless:
 * applied migrations are recorded in the database and skipped.
 *
 * It also keeps the log file from growing without end: this runs alone on
 * every `docker compose up`, so it is the one place that can empty the file
 * without two processes doing it at once.
 */
const config = loadConfig();
const emptiedBytes = config.logFile === null ? null : emptyLogFileIfOver(config.logFile);
const logger = createLogger('migrate', config);
if (emptiedBytes !== null) {
  logger.warn(
    { event: LogEvent.LogFileEmptied, bytes: emptiedBytes, maxBytes: LOG_FILE_MAX_BYTES },
    'the log file was over its size limit and was emptied',
  );
}
const database = new Database(config.databaseUrl);
// `dist/apps/migrate.js` → `drizzle/` sits two levels up, beside `dist/`.
const migrationsFolder = path.resolve(import.meta.dirname, '../../drizzle');
/** How long to wait for Postgres to take connections. */
const WAIT_MS = 30_000;
/** Not there yet: refused, reset, name not known yet, or "the database system is starting up". */
const NOT_UP_YET = new Set(['ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND', 'EAI_AGAIN', '57P03']);

try {
  await waitForPostgres();
  await migrate(database.db, { migrationsFolder });
  logger.info({ event: LogEvent.MigrationsApplied, migrationsFolder }, 'migrations applied');
} catch (error) {
  logger.error({ event: LogEvent.MigrationsFailed, ...errorFields(error) }, 'migration failed');
  process.exitCode = 1;
} finally {
  await database.onApplicationShutdown();
}

/**
 * Compose starts this as soon as Postgres reports healthy. On an empty
 * volume that can be a moment too early: the image first runs a temporary
 * server that answers the health check on its socket and takes no network
 * connections. So a refused connection is tried again for a while. Any
 * other error, a wrong password for one, fails at once.
 */
async function waitForPostgres(): Promise<void> {
  const deadline = Date.now() + WAIT_MS;
  for (;;) {
    try {
      await database.ping();
      return;
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      if (typeof code !== 'string' || !NOT_UP_YET.has(code) || Date.now() >= deadline) throw error;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
}
