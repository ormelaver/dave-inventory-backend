import { isDeepStrictEqual } from 'node:util';
import type { Json } from './decide.ts';

export interface Content {
  attributes: Json;
  tags: Json;
}

/**
 * What differs between two versions of a resource, one entry for each
 * attribute and tag: `{ IpPermissions: { before, after }, 'tags.Name': … }`.
 * A side that does not have the field is null.
 */
export function diffContent(
  before: Content,
  after: Content,
): Record<string, { before: unknown; after: unknown }> {
  return {
    ...diff('', before.attributes, after.attributes),
    ...diff('tags.', before.tags, after.tags),
  };
}

function diff(prefix: string, before: Json, after: Json) {
  const names = new Set([...Object.keys(before), ...Object.keys(after)]);
  return Object.fromEntries(
    [...names]
      .filter((name) => !isDeepStrictEqual(before[name], after[name]))
      .map((name) => [prefix + name, { before: before[name] ?? null, after: after[name] ?? null }]),
  );
}
