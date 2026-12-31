import { Global, Module } from '@nestjs/common';
import { APP_CONFIG } from '../../config/config.module.ts';
import type { AppConfig } from '../../config/config.ts';
import { DATABASE, Database } from './database.ts';

@Global()
@Module({
  providers: [
    {
      provide: DATABASE,
      inject: [APP_CONFIG],
      useFactory: (config: AppConfig) => new Database(config.databaseUrl),
    },
  ],
  exports: [DATABASE],
})
export class DbModule {}
