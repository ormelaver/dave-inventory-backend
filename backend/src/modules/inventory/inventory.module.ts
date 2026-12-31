import { Module } from '@nestjs/common';
import { FindingsModule } from '../findings/findings.module.ts';
import { InventoryWriter } from './inventory.writer.ts';

/** The account model and its one write path. */
@Module({ imports: [FindingsModule], providers: [InventoryWriter], exports: [InventoryWriter] })
export class InventoryModule {}
