import { Module } from '@nestjs/common';
import { APP_CONFIG } from '../../config/config.module.ts';
import type { AppConfig } from '../../config/config.ts';
import { GRAPH_STORE } from './graph-store.ts';
import { GraphSyncService } from './graph-sync.service.ts';
import { Neo4jGraphStore } from './neo4j-graph.store.ts';

/** The one-way copy of the model into Neo4j. */
@Module({
  providers: [
    {
      provide: GRAPH_STORE,
      inject: [APP_CONFIG],
      useFactory: (config: AppConfig) => new Neo4jGraphStore(config.neo4j),
    },
    GraphSyncService,
  ],
  exports: [GraphSyncService],
})
export class GraphModule {}
