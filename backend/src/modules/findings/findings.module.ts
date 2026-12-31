import { Module } from '@nestjs/common';
import { FindingsEngine } from './engine/findings.engine.ts';
import { PendingChecks } from './engine/pending-checks.ts';
import { FINDING_RULES, RULES } from './rules/index.ts';

/** The checks, the engine that runs them, and the way to ask for a run. */
@Module({
  providers: [{ provide: FINDING_RULES, useValue: RULES }, PendingChecks, FindingsEngine],
  exports: [PendingChecks, FindingsEngine],
})
export class FindingsModule {}
