import { Controller, type DynamicModule, Get, Header, Inject, Module } from '@nestjs/common';
import { METRICS, Metrics } from './metrics.ts';

@Controller()
export class MetricsController {
  constructor(@Inject(METRICS) private readonly metrics: Metrics) {}

  /** What Prometheus scrapes. Served on the same port as `/healthz`. */
  @Get('metrics')
  @Header('Content-Type', 'text/plain; version=0.0.4; charset=utf-8')
  metricsText(): Promise<string> {
    return this.metrics.text();
  }
}

@Module({})
export class MetricsModule {
  /**
   * Gives every module of the process its one `Metrics` and adds
   * `GET /metrics`. `service` is the process name, a label on every sample.
   */
  static forService(service: string): DynamicModule {
    return {
      module: MetricsModule,
      global: true,
      controllers: [MetricsController],
      providers: [{ provide: METRICS, useFactory: () => new Metrics(service) }],
      exports: [METRICS],
    };
  }
}
