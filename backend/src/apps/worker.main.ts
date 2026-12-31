import 'reflect-metadata';
import { loadConfig } from '../config/config.ts';
import { startProcess } from './bootstrap.ts';
import { WorkerModule } from './worker.module.ts';

await startProcess('worker', WorkerModule, loadConfig().healthPort);
