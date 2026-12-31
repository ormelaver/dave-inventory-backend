import 'reflect-metadata';
import { loadConfig } from '../config/config.ts';
import { startProcess } from './bootstrap.ts';
import { ReceiverModule } from './receiver.module.ts';

await startProcess('receiver', ReceiverModule, loadConfig().receiverPort);
