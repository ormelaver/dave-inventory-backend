import { Module } from '@nestjs/common';
import { HttpInventoryClient } from './http-inventory.client.ts';
import { INVENTORY_CLIENT } from './inventory-client.ts';

/** Provides the simulator client. Tests replace `INVENTORY_CLIENT` with the fake. */
@Module({
  providers: [{ provide: INVENTORY_CLIENT, useClass: HttpInventoryClient }],
  exports: [INVENTORY_CLIENT],
})
export class InventoryClientModule {}
