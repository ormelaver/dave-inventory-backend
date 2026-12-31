import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { emptyLogFileIfOver, openLogFile, toText } from '../../src/platform/logging/log-file.ts';

const line = {
  level: 'info',
  time: '2026-12-30T15:19:06.116Z',
  service: 'worker',
  event: 'scan.finished',
  tenantId: 'default',
  status: 'partial',
  slicesDenied: 1,
  deletionsNote: null,
  unreadable: [{ type: 'ec2:address', region: 'us-east-1' }],
  msg: 'scan finished',
};

describe('toText', () => {
  it('puts time, level, service, event and message first, then the other fields', () => {
    expect(toText(JSON.stringify(line))).toBe(
      '2026-12-30 15:19:06  INFO   worker                             scan.finished         scan finished  ' +
        'tenantId=default  status=partial  slicesDenied=1  unreadable=[{"type":"ec2:address","region":"us-east-1"}]\n',
    );
  });

  it("shows the kind of work for a worker's line, and only for a worker", () => {
    const writer = (fields: object) =>
      toText(JSON.stringify({ ...line, ...fields })).split(/ {2,}/)[2];
    expect(writer({ ruleId: 's3-bucket-public' })).toBe('s3-bucket-public-worker');
    expect(writer({ scanId: 's1' })).toBe('scan-worker');
    expect(writer({ eventId: 'e1' })).toBe('event-worker');
    expect(writer({})).toBe('worker');
    expect(writer({ service: 'findings-consumer', ruleId: 's3-bucket-public' })).toBe(
      'findings-consumer',
    );
  });

  it('stays one line when a message or a value holds line breaks', () => {
    const text = toText(JSON.stringify({ ...line, msg: 'a\nb', error: 'c\nd', stack: 'e\nf' }));
    expect(text.split('\n')).toHaveLength(2);
    expect(text).toContain('  a b  ');
    expect(text).toContain('error="c\\nd"');
  });
});

describe('openLogFile', () => {
  let folder: string;
  beforeEach(() => {
    folder = mkdtempSync(path.join(tmpdir(), 'log-file-'));
  });
  afterEach(() => rmSync(folder, { recursive: true }));

  it('appends, also when two writers have the file open', () => {
    const file = path.join(folder, 'backend.log');
    const one = openLogFile(file);
    const two = openLogFile(file);
    one?.write(JSON.stringify({ ...line, msg: 'first' }));
    two?.write(JSON.stringify({ ...line, msg: 'second' }));
    one?.write(JSON.stringify({ ...line, msg: 'third' }));
    const lines = readFileSync(file, 'utf8').trimEnd().split('\n');
    expect(lines).toHaveLength(3);
    expect(lines.map((text) => /first|second|third/.exec(text)?.[0])).toEqual([
      'first',
      'second',
      'third',
    ]);
  });

  it('returns null when the file cannot be opened', () => {
    expect(openLogFile(path.join(folder, 'missing', 'backend.log'))).toBeNull();
  });
});

describe('emptyLogFileIfOver', () => {
  let folder: string;
  let file: string;
  beforeEach(() => {
    folder = mkdtempSync(path.join(tmpdir(), 'log-file-'));
    file = path.join(folder, 'backend.log');
  });
  afterEach(() => rmSync(folder, { recursive: true }));

  it('leaves a file at or under the limit alone', () => {
    writeFileSync(file, 'x'.repeat(100));
    expect(emptyLogFileIfOver(file, 100)).toBeNull();
    expect(readFileSync(file, 'utf8')).toHaveLength(100);
  });

  it('empties a file over the limit and says how large it was', () => {
    writeFileSync(file, 'x'.repeat(101));
    expect(emptyLogFileIfOver(file, 100)).toBe(101);
    expect(readFileSync(file, 'utf8')).toBe('');
  });

  it('lets a writer that had the file open carry on at the new start', () => {
    const writer = openLogFile(file);
    writer?.write(JSON.stringify({ ...line, msg: 'before' }));
    expect(emptyLogFileIfOver(file, 10)).toBeGreaterThan(10);
    writer?.write(JSON.stringify({ ...line, msg: 'after' }));
    const text = readFileSync(file, 'utf8');
    expect(text.startsWith('2026-12-30 15:19:06')).toBe(true);
    expect(text.trimEnd().split('\n')).toHaveLength(1);
    expect(text).toContain('after');
  });

  it('does nothing when there is no file', () => {
    expect(emptyLogFileIfOver(file, 100)).toBeNull();
  });
});
