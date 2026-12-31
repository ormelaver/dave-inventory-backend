import { type OnApplicationShutdown } from '@nestjs/common';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import * as schema from './schema.ts';

/** Injection token for `Database`. */
export const DATABASE = Symbol('DATABASE');

export type Db = NodePgDatabase<typeof schema>;
/** An open transaction. Everything done through it commits or rolls back together. */
export type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];
/** Either: for code that only reads and does not care. */
export type Queryable = Db | Tx;

/** Owns the Postgres connection pool of one process. */
export class Database implements OnApplicationShutdown {
  readonly pool: pg.Pool;
  readonly db: Db;

  constructor(url: string) {
    this.pool = new pg.Pool({ connectionString: url, max: 10 });
    // A connection that breaks must not crash the process. The pool reports
    // idle ones here. One that is checked out (inside a transaction, or
    // holding an evaluation's lock) reports on the client itself, and an
    // `error` event nobody listens to ends a Node process. With a listener,
    // the next query on that client fails and the caller handles it.
    this.pool.on('error', () => undefined);
    this.pool.on('connect', (client) => client.on('error', () => undefined));
    this.db = drizzle(this.pool, { schema });
  }

  /**
   * Runs `work` in one transaction (READ COMMITTED, the Postgres default).
   * It commits when `work` returns and rolls back when it throws.
   */
  transaction<T>(work: (tx: Tx) => Promise<T>): Promise<T> {
    return this.db.transaction(work);
  }

  /**
   * The database's clock. Every time the model compares (a scan's start,
   * when a resource was seen missing, when a read was sent) is taken from
   * here, so workers on hosts whose clocks disagree still agree with each other.
   */
  async now(): Promise<Date> {
    const result = await this.pool.query<{ now: Date }>('select clock_timestamp() as now');
    const row = result.rows[0];
    if (!row) throw new Error('the database returned no time');
    return row.now;
  }

  async ping(): Promise<void> {
    await this.pool.query('select 1');
  }

  async onApplicationShutdown(): Promise<void> {
    await this.pool.end();
  }
}
