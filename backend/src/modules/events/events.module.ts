import { Module } from '@nestjs/common';
import { InventoryClientModule } from '../inventory-client/inventory-client.module.ts';
import { InventoryModule } from '../inventory/inventory.module.ts';
import { EventProcessor } from './event.processor.ts';
import { RefetchService } from './refetch.service.ts';
import { WebhookController } from './webhook.controller.ts';

/** The worker's side of events: applying them and fetching what they lack. */
@Module({
  imports: [InventoryModule, InventoryClientModule],
  providers: [EventProcessor, RefetchService],
  exports: [EventProcessor, RefetchService],
})
export class EventsModule {}

/** The receiver's side: only the webhook endpoint. It needs the queue, not the database. */
@Module({ controllers: [WebhookController] })
export class WebhookModule {}
