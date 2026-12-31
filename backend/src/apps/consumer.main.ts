import 'reflect-metadata';
import { loadConfig } from '../config/config.ts';
import { startProcess } from './bootstrap.ts';
import { ConsumerModule } from './consumer.module.ts';

await startProcess('findings-consumer', ConsumerModule, loadConfig().healthPort);
