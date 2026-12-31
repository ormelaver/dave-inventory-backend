import { type DynamicModule, Module } from '@nestjs/common';
import { APP_CONFIG } from '../../config/config.module.ts';
import type { AppConfig } from '../../config/config.ts';
import { LOGGER, createLogger } from './logger.ts';

@Module({})
export class LoggingModule {
  /** `service` is the process name; it is added to every log line. */
  static forService(service: string): DynamicModule {
    return {
      module: LoggingModule,
      global: true,
      providers: [
        {
          provide: LOGGER,
          inject: [APP_CONFIG],
          useFactory: (config: AppConfig) => createLogger(service, config),
        },
      ],
      exports: [LOGGER],
    };
  }
}
