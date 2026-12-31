/**
 * Waits for `work`, but no longer than `ms`: after that it rejects with
 * `message`. The work itself is not stopped; its result is dropped.
 */
export function withTimeout<T>(
  work: Promise<T>,
  ms: number,
  message = `no answer in ${ms} ms`,
): Promise<T> {
  let timer: NodeJS.Timeout;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}
