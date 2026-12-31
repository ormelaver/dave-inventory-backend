import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { callerOf } from '../../src/platform/logging/caller.ts';
import { runInJob } from '../../src/platform/logging/job-context.ts';
import { LogEvent } from '../../src/platform/logging/log-events.ts';
import { createLogger } from '../../src/platform/logging/logger.ts';

describe('what the logger adds to a line', () => {
  let folder: string;
  let file: string;
  beforeEach(() => {
    folder = mkdtempSync(path.join(tmpdir(), 'logger-'));
    file = path.join(folder, 'backend.log');
  });
  afterEach(() => rmSync(folder, { recursive: true }));

  it('a line ends with where it was logged; in a job, the job id and the try from the second on come first', () => {
    const logger = createLogger('worker', { logLevel: 'info', logFile: file });
    const write = () => logger.info({ event: LogEvent.ScanSliceSucceeded, scanId: 's1' }, 'read');
    write();
    runInJob({ jobId: 'page-1', attempt: 1 }, write);
    runInJob({ jobId: 'page-1', attempt: 2 }, write);

    const ends = readFileSync(file, 'utf8')
      .trimEnd()
      .split('\n')
      .map((line) => line.slice(line.indexOf('scanId=')));
    // The line number is this file's, so it is not spelled out.
    const where = String.raw`  file=test/unit/logger\.test\.ts:\d+  function=write$`;
    expect(ends[0]).toMatch(new RegExp('^scanId=s1' + where));
    expect(ends[1]).toMatch(new RegExp('^scanId=s1  jobId=page-1' + where));
    expect(ends[2]).toMatch(new RegExp('^scanId=s1  jobId=page-1  attempt=2' + where));
  });

  it("a line's own job id wins, as in a dead letter about another job", () => {
    const logger = createLogger('worker', { logLevel: 'info', logFile: file });
    runInJob({ jobId: 'dead-1', attempt: 1 }, () =>
      logger.info({ event: LogEvent.JobDead, jobId: 'page-1' }, 'kept'),
    );
    const text = readFileSync(file, 'utf8');
    expect(text).toContain('jobId=page-1');
    expect(text).not.toContain('dead-1');
  });

  it('names the first frame outside logging, as a source file with its line', () => {
    const logging = [
      'Error',
      '    at callerFields (/app/src/platform/logging/caller.ts:23:19)',
      '    at mixin (/app/src/platform/logging/logger.ts:82:49)',
      '    at Pino.LOG (/app/node_modules/pino/lib/tools.js:60:21)',
    ];
    // In a container, where source maps turn compiled frames into these.
    const method =
      '    at async ScanService.start [as handler] (/app/src/modules/scan/scan.service.ts:96:17)';
    const callback = '    at /app/src/apps/bootstrap.ts:51:14';
    // Without source maps: the line would be the compiled file's, so it is left out.
    const compiled =
      '    at ScanService.start (file:///app/dist/modules/scan/scan.service.js:80:17)';
    const from = (...frames: string[]) => callerOf([...logging, ...frames].join('\n'), '/app/');

    expect(from(method, callback)).toEqual({
      file: 'modules/scan/scan.service.ts:96',
      function: 'ScanService.start',
    });
    expect(from(callback, method)).toEqual({ file: 'apps/bootstrap.ts:51' });
    expect(from(compiled)).toEqual({
      file: 'modules/scan/scan.service.ts',
      function: 'ScanService.start',
    });
    expect(from()).toEqual({});
  });
});
