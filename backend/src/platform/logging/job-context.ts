import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Which job the running code belongs to. The queue runner sets it around a
 * handler and the logger reads it, so every line a job writes carries the
 * job's id without each log call passing it on.
 */
const current = new AsyncLocalStorage<{ jobId: string; attempt: number }>();

export function runInJob<T>(job: { jobId: string; attempt: number }, work: () => T): T {
  return current.run(job, work);
}

/** `jobId` inside a job, and `attempt` as well from the second try on. */
export function jobFields(): { jobId?: string; attempt?: number } {
  const job = current.getStore();
  if (!job) return {};
  return job.attempt > 1 ? { ...job } : { jobId: job.jobId };
}
