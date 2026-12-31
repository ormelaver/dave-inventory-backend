import { Module } from '@nestjs/common';
import { ConfigModule } from '../config/config.module.ts';
import { WebhookModule } from '../modules/events/events.module.ts';
import { HEALTH_CHECKS, type HealthCheck, HealthModule } from '../platform/health/health.ts';
import { LoggingModule } from '../platform/logging/logging.module.ts';
import { MetricsModule } from '../platform/metrics/metrics.module.ts';
import { QueueModule } from '../platform/queue/queue.module.ts';
import { REDIS, type RedisConnections } from '../platform/queue/redis.ts';

/**
 * The webhook receiver: HTTP in, jobs out. It talks only to Redis and holds
 * no state, so it scales by adding replicas.
 */
@Module({
  imports: [
    ConfigModule,
    LoggingModule.forService('receiver'),
    QueueModule.forRoot({ failFast: true }),
    HealthModule.with({
      provide: HEALTH_CHECKS,
      inject: [REDIS],
      useFactory: (redis: RedisConnections): HealthCheck[] => [
        { name: 'redis', check: () => redis.ping() },
      ],
    }),
    WebhookModule,
    MetricsModule.forService('receiver'),
  ],
})
export class ReceiverModule {}
