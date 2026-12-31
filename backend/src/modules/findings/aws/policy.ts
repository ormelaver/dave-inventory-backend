/**
 * Reading AWS policy documents. Pure functions: no database, no clock.
 *
 * A policy document appears in three places in the simulator's data: a
 * bucket's `Policy` (a JSON string), an IAM policy's `Document` and a role's
 * inline `PolicyDocument` and trust policy (objects). In all of them
 * `Statement`, `Action`, `Resource` and the principal values may be one
 * value or a list; everything here is normalised to lists.
 */

import type { Json } from '../../resource-types/resource-type.ts';

export type { Json };

export interface Statement {
  sid: string | null;
  effect: 'Allow' | 'Deny';
  /** Principal types to their values, for example `{ AWS: ['*'] }`. Empty when the statement has none. */
  principals: Record<string, string[]>;
  /** True for the bare `"Principal": "*"`. */
  anyPrincipal: boolean;
  /** True when the statement uses `NotPrincipal`. */
  notPrincipal: boolean;
  actions: string[];
  /** True when the statement uses `NotAction` instead of `Action`. */
  notAction: boolean;
  resources: string[];
  /** True when the statement uses `NotResource` instead of `Resource`. */
  notResource: boolean;
  /** Operator to key to values, as written. Null when there is no condition. */
  condition: Record<string, Record<string, unknown>> | null;
}

/** One value or a list of values, as a list of strings. Null if anything in it is not a string. */
export function asStrings(value: unknown): string[] | null {
  if (value === undefined || value === null) return [];
  const list: unknown[] = Array.isArray(value) ? value : [value];
  return list.every((item): item is string => typeof item === 'string') ? list : null;
}

const isObject = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export interface ParsedPolicy {
  /** The statements that could be read. */
  statements: Statement[];
  /** How many statements could not be read. What they allow is not known. */
  unreadable: number;
}

/**
 * Reads a policy document given as a JSON string or as an object. Null when
 * the document as a whole cannot be understood. A statement that cannot be
 * read is counted, not dropped silently: a caller that finds what it looks
 * for in the readable statements has its answer, and one that does not must
 * answer "cannot tell" while `unreadable` is above zero.
 */
export function readPolicy(document: unknown): ParsedPolicy | null {
  let parsed: unknown = document;
  if (typeof document === 'string') {
    try {
      parsed = JSON.parse(document);
    } catch {
      return null;
    }
  }
  if (!isObject(parsed)) return null;
  const raw = parsed.Statement;
  const list: unknown[] = Array.isArray(raw) ? raw : raw === undefined ? [] : [raw];
  const statements: Statement[] = [];
  let unreadable = 0;
  for (const item of list) {
    const statement = parseStatement(item);
    if (statement) statements.push(statement);
    else unreadable += 1;
  }
  return { statements, unreadable };
}

/**
 * The statements of a document, or null when the document or any statement
 * in it cannot be read. Null means "we cannot tell", never "nothing is
 * allowed".
 */
export function parsePolicy(document: unknown): Statement[] | null {
  const policy = readPolicy(document);
  return policy && policy.unreadable === 0 ? policy.statements : null;
}

function parseStatement(raw: unknown): Statement | null {
  if (!isObject(raw)) return null;
  if (raw.Effect !== 'Allow' && raw.Effect !== 'Deny') return null;

  const notAction = raw.NotAction !== undefined;
  const notResource = raw.NotResource !== undefined;
  const actions = asStrings(notAction ? raw.NotAction : raw.Action);
  const resources = asStrings(notResource ? raw.NotResource : raw.Resource);
  if (!actions || !resources) return null;

  const notPrincipal = raw.NotPrincipal !== undefined;
  const principal = notPrincipal ? raw.NotPrincipal : raw.Principal;
  const principals: Record<string, string[]> = {};
  let anyPrincipal = false;
  if (principal === '*') {
    anyPrincipal = true;
  } else if (isObject(principal)) {
    for (const [kind, value] of Object.entries(principal)) {
      const values = asStrings(value);
      if (!values) return null;
      principals[kind] = values;
    }
  } else if (principal !== undefined) {
    return null;
  }

  let condition: Statement['condition'] = null;
  if (raw.Condition !== undefined) {
    if (!isObject(raw.Condition)) return null;
    condition = {};
    for (const [operator, keys] of Object.entries(raw.Condition)) {
      if (!isObject(keys)) return null;
      condition[operator] = keys;
    }
    if (Object.keys(condition).length === 0) condition = null;
  }

  return {
    sid: typeof raw.Sid === 'string' ? raw.Sid : null,
    effect: raw.Effect,
    principals,
    anyPrincipal,
    notPrincipal,
    actions,
    notAction,
    resources,
    notResource,
    condition,
  };
}

/**
 * True when the statement applies to anyone at all: `"*"`, `{"AWS": "*"}`,
 * or `NotPrincipal`, which means everyone except those it names, anonymous
 * callers included.
 */
export function appliesToAnyone(statement: Statement): boolean {
  if (statement.notPrincipal) return true;
  return statement.anyPrincipal || (statement.principals.AWS ?? []).includes('*');
}
