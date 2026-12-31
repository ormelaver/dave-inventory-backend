import { statSync, truncateSync } from 'node:fs';
import { pino } from 'pino';

/**
 * The readable copy of the logs: one text line per log line, appended to a
 * file that every process shares. Stdout keeps the JSON.
 */

/** Fields that are already at the start of the line, and `stack`, which is many lines long. */
const LEFT_OUT = new Set(['time', 'level', 'service', 'event', 'msg', 'stack']);

/**
 * Turns one JSON log line into text, for example
 * `2026-12-30 15:19:06  INFO   worker  …  scan.finished  …  status=partial`.
 */
export function toText(json: string): string {
  const line = JSON.parse(json) as Record<string, unknown>;
  const text = (name: string) => (typeof line[name] === 'string' ? line[name] : '');
  const fields = Object.entries(line)
    .filter(([name, value]) => !LEFT_OUT.has(name) && value !== null)
    .map(([name, value]) => {
      const plain = typeof value === 'string' && /^\S+$/.test(value);
      return `${name}=${plain ? value : JSON.stringify(value)}`;
    });
  const start = [
    text('time').slice(0, 19).replace('T', ' '),
    text('level').toUpperCase().padEnd(5),
    writer(text).padEnd(33),
    text('event').padEnd(20),
    // One log line stays one line of the file.
    text('msg').replace(/\s+/g, ' '),
  ];
  return [...start, ...fields].join('  ') + '\n';
}

/**
 * Who wrote the line. One worker process does three kinds of work side by
 * side, so its lines are shown by kind: `<check>-worker` for a line about a
 * check, `scan-worker` for a scan, `event-worker` for an event. The JSON on
 * stdout keeps `service: worker`, the name of the container.
 */
function writer(text: (name: string) => string): string {
  const service = text('service');
  if (service !== 'worker') return service;
  if (text('ruleId') !== '') return `${text('ruleId')}-worker`;
  if (text('scanId') !== '') return 'scan-worker';
  if (text('eventId') !== '') return 'event-worker';
  return service;
}

/**
 * Opens the file for appending. Several processes append to it at once,
 * which is safe because each line is one write. Returns null when the file
 * cannot be opened: a log copy must never stop the system.
 */
export function openLogFile(path: string): { write(json: string): void } | null {
  try {
    const file = pino.destination({ dest: path, append: true, sync: true });
    // A full disk, for example. The line is still on stdout.
    file.on('error', () => undefined);
    return { write: (json) => void file.write(toText(json)) };
  } catch {
    return null;
  }
}

/** The log file is emptied at start-up once it is larger than this: 20 MB. */
export const LOG_FILE_MAX_BYTES = 20 * 1024 * 1024;

/**
 * Empties the file when it is larger than `maxBytes`, and returns the size
 * it had. Returns null when nothing was done: the file is small enough, is
 * missing or cannot be changed.
 *
 * Processes that have the file open keep writing correctly afterwards,
 * because they append: their next line starts at the new end.
 */
export function emptyLogFileIfOver(path: string, maxBytes = LOG_FILE_MAX_BYTES): number | null {
  try {
    const { size } = statSync(path);
    if (size <= maxBytes) return null;
    truncateSync(path, 0);
    return size;
  } catch {
    return null;
  }
}
