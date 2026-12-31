import { Module } from '@nestjs/common';
import { ConfigModule } from '../config/config.module.ts';
import { EventsModule } from '../modules/events/events.module.ts';
import { FindingsModule } from '../modules/findings/findings.module.ts';
import { GraphModule } from '../modules/graph/graph.module.ts';
import { ScanModule } from '../modules/scan/scan.module.ts';
import { DATABASE, type Database } from '../platform/db/database.ts';
import { DbModule } from '../platform/db/db.module.ts';
import { DeadLetters } from '../platform/dead-letters/dead-letters.ts';
import { HEALTH_CHECKS, type HealthCheck, HealthModule } from '../platform/health/health.ts';
import { LoggingModule } from '../platform/logging/logging.module.ts';
import { Relay } from '../platform/outbox/relay.ts';
import { DatabaseGauges, QueueGauges } from '../platform/metrics/gauges.ts';
import { MetricsModule } from '../platform/metrics/metrics.module.ts';
import { QueueModule } from '../platform/queue/queue.module.ts';
import { REDIS, type RedisConnections } from '../platform/queue/redis.ts';
import { WorkerProcessors } from './worker.processors.ts';

/**
 * The worker: every queue processor, the relay and the rescan schedule.
 * Several replicas can run at once.
 */
@Module({
  imports: [
    ConfigModule,
    LoggingModule.forService('worker'),
    DbModule,
    QueueModule.forRoot({ failFast: false }),
    HealthModule.with({
      provide: HEALTH_CHECKS,
      inject: [REDIS, DATABASE],
      useFactory: (redis: RedisConnections, database: Database): HealthCheck[] => [
        { name: 'redis', check: () => redis.ping() },
        { name: 'postgres', check: () => database.ping() },
      ],
    }),
    ScanModule,
    EventsModule,
    FindingsModule,
    GraphModule,
    MetricsModule.forService('worker'),
  ],
  providers: [WorkerProcessors, Relay, DeadLetters, QueueGauges, DatabaseGauges],
})
export class WorkerModule {}
