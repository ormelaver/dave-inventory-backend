import {
  Controller,
  Get,
  HttpStatus,
  Inject,
  Module,
  Res,
  type DynamicModule,
  type Provider,
} from '@nestjs/common';
import type { Response } from 'express';
import { withTimeout } from '../with-timeout.ts';

/** A dependency this process cannot work without, and how to test it. */
export interface HealthCheck {
  name: string;
  check(): Promise<void>;
}

/** Injection token for the list of `HealthCheck`s of this process. */
export const HEALTH_CHECKS = Symbol('HEALTH_CHECKS');

const CHECK_TIMEOUT_MS = 2000;

@Controller()
export class HealthController {
  constructor(@Inject(HEALTH_CHECKS) private readonly checks: HealthCheck[]) {}

  /** 200 when every dependency answers, 503 with the failing ones otherwise. */
  @Get('healthz')
  async healthz(@Res() response: Response): Promise<void> {
    const results: Record<string, string> = {};
    await Promise.all(
      this.checks.map(async (item) => {
        try {
          await withTimeout(item.check(), CHECK_TIMEOUT_MS);
          results[item.name] = 'ok';
        } catch (error) {
          results[item.name] = error instanceof Error ? error.message : String(error);
        }
      }),
    );
    const ok = Object.values(results).every((value) => value === 'ok');
    response
      .status(ok ? HttpStatus.OK : HttpStatus.SERVICE_UNAVAILABLE)
      .json({ status: ok ? 'ok' : 'unhealthy', checks: results });
  }
}

@Module({})
export class HealthModule {
  /** `checksProvider` must provide `HEALTH_CHECKS`. */
  static with(checksProvider: Provider): DynamicModule {
    return { module: HealthModule, controllers: [HealthController], providers: [checksProvider] };
  }
}
