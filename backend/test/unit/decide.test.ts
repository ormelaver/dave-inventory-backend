import { describe, expect, it } from 'vitest';
import {
  type Decision,
  type Input,
  type Json,
  type Stored,
  decide,
} from '../../src/modules/inventory/decide.ts';

/**
 * Every cell of the decision table. Stored states are the rows, inputs the
 * columns. Versions are written v (stored) and n (input).
 */

const ATTRS: Json = { Policy: null, Names: ['a'] };
const TAGS: Json = { env: 'prod' };
const T0 = new Date('2026-12-29T12:00:00Z'); // the moment an absence refers to
const BEFORE = new Date('2026-12-29T11:59:59Z');
const AFTER = new Date('2026-12-29T12:00:01Z');

const none: Stored = { state: 'none' };
const live = (version: number, attributes: Json = ATTRS): Stored => ({
  state: 'live',
  version,
  attributes,
  tags: TAGS,
});
const deleted = (version: number): Stored => ({ state: 'deleted', version });
const absent = (version: number): Stored => ({ state: 'absent', version, absentSince: T0 });

const snapshot = (
  origin: 'scan' | 'refetch' | 'event',
  version: number,
  extra: { attributes?: Json; tags?: Json; occurredAt?: Date; readAt?: Date } = {},
): Input => ({
  kind: 'snapshot',
  origin,
  version,
  attributes: extra.attributes ?? ATTRS,
  tags: extra.tags ?? TAGS,
  occurredAt: extra.occurredAt,
  readAt: extra.readAt,
});
const addName: (attributes: Json) => Json | null = (attributes) =>
  Array.isArray(attributes.Names)
    ? { ...attributes, Names: [...(attributes.Names as unknown[]), 'b'] }
    : null;
const change = (version: number, occurredAt = AFTER): Input => ({
  kind: 'change',
  version,
  occurredAt,
  merge: addName,
});
const notify = (version: number, occurredAt = AFTER): Input => ({
  kind: 'notify',
  version,
  occurredAt,
});
const del = (version: number): Input => ({ kind: 'delete', version });
const absence = (announcedVersion: number | null): Input => ({
  kind: 'absence',
  announcedVersion,
  observedAt: T0,
});

const store: Decision = { action: 'store', corrected: false };
const corrected: Decision = { action: 'store', corrected: true };
const refetch: Decision = { action: 'refetch' };
const ignore = (reason: string): Decision => ({ action: 'ignore', reason }) as Decision;
const hard = (version: number): Decision => ({ action: 'delete', version });
const soft = (version: number): Decision => ({ action: 'mark-absent', version });

type Case = [name: string, stored: Stored, input: Input, expected: Decision];

function run(cases: Case[]): void {
  it.each(cases)('%s', (_name, stored, input, expected) => {
    expect(decide(stored, input)).toEqual(expected);
  });
}

describe('nothing stored', () => {
  run([
    ['a scan snapshot is inserted', none, snapshot('scan', 1), store],
    ['an event snapshot is inserted, whatever its version', none, snapshot('event', 7), store],
    ['a change-only event is refetched', none, change(2), refetch],
    ['a notify event is refetched', none, notify(2), refetch],
    ['a delete writes a hard tombstone at its version', none, del(4), hard(4)],
    ['a 404 for an announced version writes a soft tombstone', none, absence(3), soft(3)],
    ['a 404 with no announced version does nothing', none, absence(null), ignore('already-gone')],
  ]);
});

describe('live at version v', () => {
  run([
    ['snapshot n > v replaces', live(3), snapshot('event', 4), store],
    ['snapshot n > v+1 replaces: a snapshot ignores gaps', live(3), snapshot('scan', 9), store],
    ['event snapshot n = v is a duplicate', live(3), snapshot('event', 3), ignore('duplicate')],
    [
      'event snapshot n = v with other content is still a duplicate',
      live(3),
      snapshot('event', 3, { attributes: { Policy: 'x' } }),
      ignore('duplicate'),
    ],
    [
      'scan snapshot n = v with the same content changes nothing',
      live(3),
      snapshot('scan', 3),
      ignore('unchanged'),
    ],
    [
      'scan snapshot n = v ignores key order when comparing',
      live(3, { Names: ['a'], Policy: null }),
      snapshot('scan', 3, { attributes: { Policy: null, Names: ['a'] } }),
      ignore('unchanged'),
    ],
    [
      'scan snapshot n = v with different attributes corrects the row',
      live(3),
      snapshot('scan', 3, { attributes: { Policy: 'x' } }),
      corrected,
    ],
    [
      'refetch snapshot n = v with different tags corrects the row',
      live(3),
      snapshot('refetch', 3, { tags: { env: 'dev' } }),
      corrected,
    ],
    ['snapshot n < v is older', live(3), snapshot('scan', 2), ignore('older')],

    [
      'change n = v+1 is merged',
      live(3),
      change(4),
      { action: 'merge', attributes: { Policy: null, Names: ['a', 'b'] } },
    ],
    [
      'change n = v+1 on an unexpected shape is refetched',
      live(3, { Names: 'oops' }),
      change(4),
      refetch,
    ],
    ['change n > v+1 is refetched: a version is missing', live(3), change(5), refetch],
    ['change n = v is a duplicate', live(3), change(3), ignore('duplicate')],
    ['change n < v is older', live(3), change(2), ignore('older')],

    ['notify n > v is refetched', live(3), notify(4), refetch],
    ['notify n = v is a duplicate', live(3), notify(3), ignore('duplicate')],
    ['notify n < v is older', live(3), notify(1), ignore('older')],

    ['delete n > v writes a hard tombstone', live(3), del(4), hard(4)],
    ['delete n = v is a duplicate', live(3), del(3), ignore('duplicate')],
    ['delete n < v is older', live(3), del(2), ignore('older')],

    ['a 404 writes a soft tombstone at the stored version', live(3), absence(null), soft(3)],
    ['a 404 for a newer announced version keeps that version', live(3), absence(5), soft(5)],
    ['a 404 for an older announced version keeps the stored version', live(3), absence(2), soft(3)],
  ]);
});

describe('hard tombstone at version v (deleted by event)', () => {
  run([
    [
      'snapshot n > v brings it back: it was created again',
      deleted(4),
      snapshot('event', 5),
      store,
    ],
    [
      'a scan page read before the delete (n < v) is ignored',
      deleted(4),
      snapshot('scan', 3),
      ignore('older'),
    ],
    ['a late update (n < v) is ignored', deleted(4), snapshot('event', 3), ignore('older')],
    ['snapshot n = v is ignored', deleted(4), snapshot('scan', 4), ignore('duplicate')],
    ['change n > v is refetched', deleted(4), change(5), refetch],
    ['change n <= v is ignored', deleted(4), change(4), ignore('duplicate')],
    ['notify n > v is refetched', deleted(4), notify(6), refetch],
    ['notify n < v is ignored', deleted(4), notify(2), ignore('older')],
    ['delete n > v raises the tombstone', deleted(4), del(6), hard(6)],
    ['delete n = v is a duplicate', deleted(4), del(4), ignore('duplicate')],
    ['delete n < v is older', deleted(4), del(1), ignore('older')],
    ['a 404 changes nothing', deleted(4), absence(5), ignore('already-gone')],
  ]);
});

describe('soft tombstone at version v, absent since t (scan or 404)', () => {
  run([
    ['a scan that lists it again at n = v brings it back', absent(3), snapshot('scan', 3), store],
    ['a refetch that finds it at n > v brings it back', absent(3), snapshot('refetch', 4), store],
    ['a scan snapshot n < v is older', absent(3), snapshot('scan', 2), ignore('older')],
    [
      'a refetch sent after t brings it back',
      absent(3),
      snapshot('refetch', 3, { readAt: AFTER }),
      store,
    ],
    [
      'a refetch sent before t and applied late does not bring it back',
      absent(3),
      snapshot('refetch', 4, { readAt: BEFORE }),
      ignore('before-absence'),
    ],
    [
      'a scan page read before t and applied late does not bring it back',
      absent(3),
      snapshot('scan', 3, { readAt: BEFORE }),
      ignore('before-absence'),
    ],
    [
      'a read sent exactly at t does not bring it back',
      absent(3),
      snapshot('refetch', 3, { readAt: T0 }),
      ignore('before-absence'),
    ],
    [
      'a read sent before t at n < v is older',
      absent(3),
      snapshot('refetch', 2, { readAt: BEFORE }),
      ignore('older'),
    ],
    [
      'an event snapshot n > v from after t brings it back',
      absent(3),
      snapshot('event', 4, { occurredAt: AFTER }),
      store,
    ],
    [
      'an event snapshot n > v from before t is ignored',
      absent(3),
      snapshot('event', 4, { occurredAt: BEFORE }),
      ignore('before-absence'),
    ],
    [
      'an event snapshot n > v exactly at t is ignored',
      absent(3),
      snapshot('event', 4, { occurredAt: T0 }),
      ignore('before-absence'),
    ],
    [
      'an event snapshot n = v is a duplicate even after t',
      absent(3),
      snapshot('event', 3, { occurredAt: AFTER }),
      ignore('duplicate'),
    ],
    [
      'an event snapshot n < v is older',
      absent(3),
      snapshot('event', 2, { occurredAt: AFTER }),
      ignore('older'),
    ],
    ['change n > v from after t is refetched', absent(3), change(4, AFTER), refetch],
    [
      'change n > v from before t is ignored',
      absent(3),
      change(4, BEFORE),
      ignore('before-absence'),
    ],
    ['notify n > v from after t is refetched', absent(3), notify(5, AFTER), refetch],
    [
      'notify n > v from before t is ignored',
      absent(3),
      notify(5, BEFORE),
      ignore('before-absence'),
    ],
    ['notify n = v is a duplicate', absent(3), notify(3, AFTER), ignore('duplicate')],
    ['delete n > v turns it into a hard tombstone', absent(3), del(4), hard(4)],
    ['delete n = v is a duplicate', absent(3), del(3), ignore('duplicate')],
    ['delete n < v is older', absent(3), del(2), ignore('older')],
    ['a second 404 changes nothing', absent(3), absence(4), ignore('already-gone')],
  ]);
});
