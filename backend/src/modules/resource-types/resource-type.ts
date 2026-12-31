/**
 * What the system needs to know about one resource type. Scanning, event
 * handling and storage read everything type-specific from here, so adding a
 * type is one new file in this folder and one line in `index.ts`.
 */
export interface ResourceTypeDef {
  /** The simulator's type name, for example `ec2:instance`. */
  type: string;
  /** Regional types are listed once per region, global types once. */
  scope: 'regional' | 'global';
  /**
   * The ARN of a resource of this type, built from the id that other
   * resources use to point at it (for example a subnet id).
   */
  arnOf(id: string, place: Place): string;
  /** The relationships that start at this resource, read from its attributes. */
  edges(attributes: Attributes, link: Linker): Edge[];
}

/** A JSON object as the simulator sends it. The one definition; other modules import it. */
export type Json = Record<string, unknown>;

/** A resource's attributes, whose shape depends on its type. */
export type Attributes = Json;

/** Where a resource lives. Ids inside its attributes refer to the same place. */
export interface Place {
  region: string;
  accountId: string;
}

export interface Edge {
  kind: EdgeKind;
  dstArn: string;
}

/** Every relationship kind stored in `resource_edges.kind`. */
export type EdgeKind =
  | 'in-vpc'
  | 'in-subnet'
  | 'uses-security-group'
  | 'uses-instance-profile'
  | 'has-volume'
  | 'attached-to'
  | 'associated-with'
  | 'routes-to'
  | 'runs-as'
  | 'has-role'
  | 'has-policy';

/** Builds edges for the resource being read. Given to `edges()` by the registry. */
export interface Linker {
  /** An edge to the resource of `type` with this id, in the same region and account. */
  toId(kind: EdgeKind, type: string, id: unknown): Edge[];
  /** An edge to a resource whose ARN the attributes already hold. */
  toArn(kind: EdgeKind, arn: unknown): Edge[];
}

/** `arnOf` for EC2 types: `arn:aws:ec2:{region}:{account}:{noun}/{id}`. */
export function ec2Arn(noun: string): ResourceTypeDef['arnOf'] {
  return (id, place) => `arn:aws:ec2:${place.region}:${place.accountId}:${noun}/${id}`;
}

/** `arnOf` for IAM types: `arn:aws:iam::{account}:{noun}/{name}`. */
export function iamArn(noun: string): ResourceTypeDef['arnOf'] {
  return (name, place) => `arn:aws:iam::${place.accountId}:${noun}/${name}`;
}

/**
 * Reads a list out of attributes that came from another system. Anything
 * that is not a list of objects reads as empty, so a surprising shape costs
 * an edge, never a crash.
 */
export function objects(value: unknown): Attributes[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (item): item is Attributes => typeof item === 'object' && item !== null && !Array.isArray(item),
  );
}

/** Reads a nested object, or an empty one if it is missing. */
export function object(value: unknown): Attributes {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Attributes)
    : {};
}
