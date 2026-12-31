import { isDeepStrictEqual } from 'node:util';
import type { Json } from '../resource-types/resource-type.ts';

/**
 * The rules that keep the model correct when scans, events and refetches
 * arrive in any order, twice, or late.
 *
 * `decide` is a pure function: it gets what is stored for one ARN and one
 * input about it, and says what to do. It reads no clock and no database, so
 * every cell of the table is a unit test (`test/unit/decide.test.ts`).
 */

export type { Json };

/** What is stored for an ARN. */
export type Stored =
  | { state: 'none' }
  | { state: 'live'; version: number; attributes: Json; tags: Json }
  /** Hard tombstone: a `resource.deleted` event at this version. */
  | { state: 'deleted'; version: number }
  /**
   * Soft tombstone: a scan or a fetch saw that the resource was missing.
   * `version` is the last one known, and `absentSince` is the moment the
   * absence refers to (the scan's start, or when the fetch was sent).
   */
  | { state: 'absent'; version: number; absentSince: Date };

/** Changes attributes for a change-only event. Returns null if they do not have the expected shape. */
export type MergeFn = (attributes: Json) => Json | null;

/** One piece of news about an ARN. */
export type Input =
  /** The whole resource at `version`: a scan page, a refetch, or an event that carries `resource`. */
  | {
      kind: 'snapshot';
      origin: 'scan' | 'refetch' | 'event';
      version: number;
      attributes: Json;
      tags: Json;
      /** Events only: when the simulator says the change happened. */
      occurredAt?: Date;
      /** Scans and refetches only: when the request that read it was sent. */
      readAt?: Date;
    }
  /** An event that carries only what changed, with a function that applies it. */
  | { kind: 'change'; version: number; occurredAt: Date; merge: MergeFn }
  /** An event that only says "this resource is now at `version`". */
  | { kind: 'notify'; version: number; occurredAt: Date }
  /** A `resource.deleted` event. */
  | { kind: 'delete'; version: number }
  /**
   * A fetch answered 404. `announcedVersion` is the version of the event that
   * asked for the fetch, and `observedAt` is when the request was sent.
   */
  | { kind: 'absence'; announcedVersion: number | null; observedAt: Date };

export type IgnoreReason =
  /** Same version as stored: a repeated delivery. */
  | 'duplicate'
  /** Lower version than stored: it arrived late. */
  | 'older'
  /** An event, or a read sent, before the moment a scan or fetch saw the resource missing. */
  | 'before-absence'
  /** A scan or refetch that shows what is already stored. */
  | 'unchanged'
  /** Absence reported for something already recorded as gone. */
  | 'already-gone';

export type Decision =
  /** Store the snapshot (insert, replace, or bring back from a tombstone). */
  | { action: 'store'; corrected: boolean }
  /** Store the merged attributes at the input's version. */
  | { action: 'merge'; attributes: Json }
  /** The input cannot be applied as it is: fetch the resource. */
  | { action: 'refetch' }
  /** Write or raise a hard tombstone at this version. */
  | { action: 'delete'; version: number }
  /** Write a soft tombstone at this version. */
  | { action: 'mark-absent'; version: number }
  | { action: 'ignore'; reason: IgnoreReason };

export function decide(stored: Stored, input: Input): Decision {
  switch (input.kind) {
    case 'snapshot':
      return decideSnapshot(stored, input);
    case 'change':
    case 'notify':
      return decidePartial(stored, input);
    case 'delete':
      return decideDelete(stored, input.version);
    case 'absence':
      return decideAbsence(stored, input.announcedVersion);
  }
}

function decideSnapshot(stored: Stored, input: Extract<Input, { kind: 'snapshot' }>): Decision {
  const n = input.version;
  const direct = input.origin !== 'event'; // a scan or refetch read the simulator itself
  switch (stored.state) {
    case 'none':
      return { action: 'store', corrected: false };

    case 'live':
      // A snapshot does not care about gaps: version 5 replaces version 3.
      if (n > stored.version) return { action: 'store', corrected: false };
      if (n < stored.version) return ignore('older');
      // Same version. A direct read that differs from what we hold means our
      // copy is wrong (a bad merge, for example): take the simulator's.
      if (direct && !sameContent(stored, input)) return { action: 'store', corrected: true };
      return ignore(direct ? 'unchanged' : 'duplicate');

    case 'deleted':
      // Only a higher version means the resource was created again. A scan
      // page read before the delete carries a lower version and is ignored.
      if (n > stored.version) return { action: 'store', corrected: false };
      return ignore(n === stored.version ? 'duplicate' : 'older');

    case 'absent':
      // A direct read that shows the resource proves it exists, even at the
      // version we last knew. Unless the read was sent before the resource
      // was seen missing: then it is old news that arrived late (two fetches
      // of one ARN can be applied in either order).
      if (direct) {
        if (n < stored.version) return ignore('older');
        if (input.readAt && input.readAt.getTime() <= stored.absentSince.getTime()) {
          return ignore('before-absence');
        }
        return { action: 'store', corrected: false };
      }
      return afterAbsence(stored, n, input.occurredAt) ?? { action: 'store', corrected: false };
  }
}

function decidePartial(
  stored: Stored,
  input: Extract<Input, { kind: 'change' | 'notify' }>,
): Decision {
  const n = input.version;
  switch (stored.state) {
    case 'none':
      return { action: 'refetch' };

    case 'live': {
      if (n <= stored.version) return ignore(n === stored.version ? 'duplicate' : 'older');
      // A change can only be applied on top of the version just before it.
      // After a gap, merging would silently lose the missing version.
      if (input.kind === 'change' && n === stored.version + 1) {
        const merged = input.merge(stored.attributes);
        if (merged) return { action: 'merge', attributes: merged };
      }
      return { action: 'refetch' };
    }

    case 'deleted':
      if (n > stored.version) return { action: 'refetch' };
      return ignore(n === stored.version ? 'duplicate' : 'older');

    case 'absent':
      return afterAbsence(stored, n, input.occurredAt) ?? { action: 'refetch' };
  }
}

function decideDelete(stored: Stored, n: number): Decision {
  // With nothing stored the tombstone is still written, so that an older
  // `resource.created` arriving afterwards is ignored.
  if (stored.state === 'none') return { action: 'delete', version: n };
  if (n > stored.version) return { action: 'delete', version: n };
  return ignore(n === stored.version ? 'duplicate' : 'older');
}

function decideAbsence(stored: Stored, announcedVersion: number | null): Decision {
  switch (stored.state) {
    case 'none':
      // Nothing to mark unless an event told us a version existed.
      if (announcedVersion === null) return ignore('already-gone');
      return { action: 'mark-absent', version: announcedVersion };
    case 'live':
      return { action: 'mark-absent', version: Math.max(stored.version, announcedVersion ?? 0) };
    case 'deleted':
    case 'absent':
      return ignore('already-gone');
  }
}

/**
 * An event about a resource that a scan or fetch saw missing. The tombstone's
 * version is only the last one we knew, so the event must be both newer by
 * version and later in time than the observation. Returns the reason to
 * ignore it, or null if it stands.
 */
function afterAbsence(
  stored: Extract<Stored, { state: 'absent' }>,
  n: number,
  occurredAt: Date | undefined,
): Decision | null {
  if (n < stored.version) return ignore('older');
  if (n === stored.version) return ignore('duplicate');
  if (!occurredAt || occurredAt.getTime() <= stored.absentSince.getTime()) {
    return ignore('before-absence');
  }
  return null;
}

function ignore(reason: IgnoreReason): Decision {
  return { action: 'ignore', reason };
}

/** Compares content regardless of key order (Postgres reorders JSONB keys). */
function sameContent(
  stored: { attributes: Json; tags: Json },
  input: { attributes: Json; tags: Json },
): boolean {
  return (
    isDeepStrictEqual(stored.attributes, input.attributes) &&
    isDeepStrictEqual(stored.tags, input.tags)
  );
}
