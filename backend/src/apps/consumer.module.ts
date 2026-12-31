import { Module } from '@nestjs/common';
import { ConfigModule } from '../config/config.module.ts';
import { FindingsConsumer } from '../modules/findings/consumer/findings.consumer.ts';
import { HEALTH_CHECKS, type HealthCheck, HealthModule } from '../platform/health/health.ts';
import { LoggingModule } from '../platform/logging/logging.module.ts';
import { MetricsModule } from '../platform/metrics/metrics.module.ts';
import { QueueModule } from '../platform/queue/queue.module.ts';
import { REDIS, type RedisConnections } from '../platform/queue/redis.ts';

/**
 * The findings consumer: reads `finding-events` and logs each one. It stands
 * in for whatever would consume findings in production. Talks only to Redis.
 */
@Module({
  imports: [
    ConfigModule,
    LoggingModule.forService('findings-consumer'),
    QueueModule.forRoot({ failFast: false }),
    HealthModule.with({
      provide: HEALTH_CHECKS,
      inject: [REDIS],
      useFactory: (redis: RedisConnections): HealthCheck[] => [
        { name: 'redis', check: () => redis.ping() },
      ],
    }),
    MetricsModule.forService('findings-consumer'),
  ],
  providers: [FindingsConsumer],
})
export class ConsumerModule {}
