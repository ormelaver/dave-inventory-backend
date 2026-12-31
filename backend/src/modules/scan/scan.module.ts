import { Module } from '@nestjs/common';
import { InventoryClientModule } from '../inventory-client/inventory-client.module.ts';
import { InventoryModule } from '../inventory/inventory.module.ts';
import { ScanService } from './scan.service.ts';

@Module({
  imports: [InventoryModule, InventoryClientModule],
  providers: [ScanService],
  exports: [ScanService],
})
export class ScanModule {}
