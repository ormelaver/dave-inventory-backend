import {
  type DynamicModule,
  Inject,
  Injectable,
  Module,
  type OnApplicationShutdown,
  type OnModuleInit,
} from '@nestjs/common';
import { APP_CONFIG } from '../../config/config.module.ts';
import type { AppConfig } from '../../config/config.ts';
import { BullJobQueue } from './bullmq.job-queue.ts';
import { BullWorkerRunner } from './bullmq.worker-runner.ts';
import { JOB_QUEUE } from './job-queue.ts';
import { REDIS, RedisConnections } from './redis.ts';

/** How long start-up waits for the first Redis connection before going on without it. */
const REDIS_READY_TIMEOUT_MS = 2000;

/**
 * Waits for Redis at start-up and closes it at shutdown. The workers have
 * stopped by then: they stop in `beforeApplicationShutdown`.
 */
@Injectable()
class RedisLifecycle implements OnModuleInit, OnApplicationShutdown {
  constructor(@Inject(REDIS) private readonly redis: RedisConnections) {}

  async onModuleInit(): Promise<void> {
    await this.redis.whenReady(REDIS_READY_TIMEOUT_MS);
  }

  onApplicationShutdown(): void {
    this.redis.close();
  }
}

@Module({})
export class QueueModule {
  /**
   * `failFast` is for the webhook receiver: adding a job fails at once when
   * Redis is unreachable, instead of waiting for it to come back.
   */
  static forRoot(options: { failFast: boolean }): DynamicModule {
    return {
      module: QueueModule,
      global: true,
      providers: [
        RedisLifecycle,
        {
          provide: REDIS,
          inject: [APP_CONFIG],
          useFactory: (config: AppConfig) => new RedisConnections(config.redisUrl, options),
        },
        BullJobQueue,
        { provide: JOB_QUEUE, useExisting: BullJobQueue },
        BullWorkerRunner,
      ],
      exports: [REDIS, BullJobQueue, JOB_QUEUE, BullWorkerRunner],
    };
  }
}
