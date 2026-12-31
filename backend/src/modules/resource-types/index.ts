import { ec2Address } from './ec2-address.ts';
import { ec2Instance } from './ec2-instance.ts';
import { ec2InternetGateway } from './ec2-internet-gateway.ts';
import { ec2RouteTable } from './ec2-route-table.ts';
import { ec2SecurityGroup } from './ec2-security-group.ts';
import { ec2Subnet } from './ec2-subnet.ts';
import { ec2Volume } from './ec2-volume.ts';
import { ec2Vpc } from './ec2-vpc.ts';
import { iamInstanceProfile } from './iam-instance-profile.ts';
import { iamPolicy } from './iam-policy.ts';
import { iamRole } from './iam-role.ts';
import { lambdaFunction } from './lambda-function.ts';
import { rdsDbInstance } from './rds-db-instance.ts';
import type { Attributes, Edge, Linker, Place, ResourceTypeDef } from './resource-type.ts';
import { s3Bucket } from './s3-bucket.ts';

/**
 * Every resource type the system scans and understands. To add one, write
 * its file and add it to this list.
 */
export const RESOURCE_TYPES: readonly ResourceTypeDef[] = [
  ec2Vpc,
  ec2Subnet,
  ec2RouteTable,
  ec2InternetGateway,
  ec2SecurityGroup,
  ec2Instance,
  ec2Volume,
  ec2Address,
  rdsDbInstance,
  lambdaFunction,
  s3Bucket,
  iamRole,
  iamPolicy,
  iamInstanceProfile,
];

const BY_TYPE = new Map(RESOURCE_TYPES.map((def) => [def.type, def]));

/** The region value of a global type's slice. */
export const GLOBAL = 'global';

/** One listing scope of a scan: a type in a region, or a global type once. */
export interface Slice {
  type: string;
  region: string;
}

export function resourceType(type: string): ResourceTypeDef | undefined {
  return BY_TYPE.get(type);
}

/** Every slice of a full scan: regional types in each region, global types once. */
export function allSlices(regions: readonly string[]): Slice[] {
  return RESOURCE_TYPES.flatMap((def) =>
    def.scope === 'global'
      ? [{ type: def.type, region: GLOBAL }]
      : regions.map((region) => ({ type: def.type, region })),
  );
}

/**
 * The region of the slice that lists a resource. A bucket in eu-west-1 is
 * listed by the global `s3:bucket` slice, so this is `global` for it.
 */
export function sliceRegionOf(type: string, region: string): string {
  return BY_TYPE.get(type)?.scope === 'global' ? GLOBAL : region;
}

/**
 * The outgoing relationships of a resource, without duplicates. A type that
 * is not registered has none.
 */
export function edgesOf(resource: { type: string; attributes: Attributes } & Place): Edge[] {
  const def = BY_TYPE.get(resource.type);
  if (!def) return [];
  const place: Place = { region: resource.region, accountId: resource.accountId };
  const link: Linker = {
    toId(kind, type, id) {
      const target = BY_TYPE.get(type);
      if (!target || typeof id !== 'string' || id === '') return [];
      return [{ kind, dstArn: target.arnOf(id, place) }];
    },
    toArn(kind, arn) {
      return typeof arn === 'string' && arn.startsWith('arn:') ? [{ kind, dstArn: arn }] : [];
    },
  };
  const seen = new Set<string>();
  return def.edges(resource.attributes, link).filter((edge) => {
    const key = `${edge.kind}\n${edge.dstArn}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export type { Attributes, Edge, EdgeKind, ResourceTypeDef } from './resource-type.ts';
