import { describe, expect, it } from 'vitest';
import { canonical, compare } from '../../src/modules/findings/engine/compare.ts';
import { ResolvedReason } from '../../src/modules/findings/resolved-reasons.ts';

const open = (arn: string, details: Record<string, unknown> = {}) => ({
  id: `f-${arn}`,
  arn,
  details,
});
const violation = (arn: string, details: Record<string, unknown> = {}) => ({ arn, details });

describe('compare', () => {
  it('opens a violation that has no open finding', () => {
    const changes = compare([], { violations: [violation('a')], unknown: [] });
    expect(changes).toMatchObject({ toOpen: [violation('a')], toResolve: [], toRefresh: [] });
  });

  it('leaves an open finding alone while it is still a violation with the same details', () => {
    const changes = compare([open('a', { x: 1, y: [1, 2] })], {
      violations: [violation('a', { y: [1, 2], x: 1 })],
      unknown: [],
    });
    expect(changes).toEqual({ toOpen: [], toResolve: [], toRefresh: [], unchanged: 1 });
  });

  it('refreshes the details of a finding that stays open, without opening or resolving', () => {
    const changes = compare([open('a', { usedBy: [] })], {
      violations: [violation('a', { usedBy: ['i-1'] })],
      unknown: [],
    });
    expect(changes).toEqual({
      toOpen: [],
      toResolve: [],
      toRefresh: [{ id: 'f-a', details: { usedBy: ['i-1'] } }],
      unchanged: 0,
    });
  });

  it('resolves an open finding that is neither a violation nor unknown, with the reason the check gave', () => {
    const changes = compare([open('a'), open('b')], {
      violations: [],
      unknown: [],
      fine: [{ arn: 'a', reason: ResolvedReason.VolumeAttached, seen: { instanceId: 'i-1' } }],
    });
    // `b` is in no list, as a deleted resource is: resolved without a reason.
    expect(changes.toResolve).toEqual([
      { ...open('a'), why: { reason: ResolvedReason.VolumeAttached, seen: { instanceId: 'i-1' } } },
      open('b'),
    ]);
    expect(changes.toOpen).toEqual([]);
  });

  it('keeps an open finding the check could not decide', () => {
    const changes = compare([open('a')], {
      violations: [],
      unknown: [{ arn: 'a', reason: 'no data' }],
    });
    expect(changes).toEqual({ toOpen: [], toResolve: [], toRefresh: [], unchanged: 1 });
  });

  it('opens nothing for a resource the check could not decide', () => {
    const changes = compare([], { violations: [], unknown: [{ arn: 'a', reason: 'no data' }] });
    expect(changes).toEqual({ toOpen: [], toResolve: [], toRefresh: [], unchanged: 0 });
  });

  it('opens one finding when a check names the same resource twice', () => {
    const changes = compare([], {
      violations: [violation('a', { n: 1 }), violation('a', { n: 2 })],
      unknown: [],
    });
    expect(changes.toOpen).toEqual([violation('a', { n: 1 })]);
  });

  it('handles each resource on its own', () => {
    const changes = compare([open('stays'), open('goes'), open('undecided')], {
      violations: [violation('stays'), violation('new')],
      unknown: [{ arn: 'undecided', reason: 'no data' }],
    });
    expect(changes.toOpen.map((item) => item.arn)).toEqual(['new']);
    expect(changes.toResolve.map((item) => item.arn)).toEqual(['goes']);
    expect(changes.unchanged).toBe(2);
  });
});

describe('canonical', () => {
  it('ignores key order at every depth and keeps list order', () => {
    expect(canonical({ b: 1, a: { d: [2, 1], c: null } })).toBe(
      canonical({ a: { c: null, d: [2, 1] }, b: 1 }),
    );
    expect(canonical({ a: [1, 2] })).not.toBe(canonical({ a: [2, 1] }));
  });
});
