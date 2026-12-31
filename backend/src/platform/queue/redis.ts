import { Redis } from 'ioredis';

/**
 * The Redis connections of one process.
 *
 * `producer` adds jobs. With `failFast` it rejects commands while Redis is
 * unreachable instead of holding them, so the webhook can answer 503 in
 * time. `worker` is for BullMQ workers, which must wait and reconnect, so it
 * never gives up on a command.
 */
export class RedisConnections {
  readonly producer: Redis;
  readonly worker: Redis;

  constructor(url: string, options: { failFast: boolean }) {
    this.producer = options.failFast
      ? new Redis(url, { enableOfflineQueue: false, maxRetriesPerRequest: 1 })
      : new Redis(url, { maxRetriesPerRequest: null });
    this.worker = new Redis(url, { maxRetriesPerRequest: null });
    // Without a listener ioredis prints every reconnect failure itself.
    this.producer.on('error', () => undefined);
    this.worker.on('error', () => undefined);
  }

  /**
   * Waits until the producer connection is usable, or until `timeoutMs` has
   * passed. A fail-fast connection rejects commands sent before it has
   * connected, so a process waits here at start-up. It still starts if Redis
   * is down: the webhook answers 503 until Redis is back (see
   * `BullJobQueue.ready` for what that takes).
   */
  async whenReady(timeoutMs: number): Promise<void> {
    if (this.producer.status === 'ready') return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(done, timeoutMs);
      const producer = this.producer;
      function done(): void {
        clearTimeout(timer);
        producer.off('ready', done);
        resolve();
      }
      producer.once('ready', done);
    });
  }

  async ping(): Promise<void> {
    await this.producer.ping();
  }

  close(): void {
    this.producer.disconnect();
    this.worker.disconnect();
  }
}

/** Injection token for `RedisConnections`. */
export const REDIS = Symbol('REDIS');
