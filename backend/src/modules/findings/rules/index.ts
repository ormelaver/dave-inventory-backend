import { ebsVolumeUnattached } from './ebs-volume-unattached.ts';
import { ec2InstancePublicSubnet } from './ec2-instance-public-subnet.ts';
import { eipUnassociated } from './eip-unassociated.ts';
import { iamRoleAdmin } from './iam-role-admin.ts';
import type { FindingRule } from './rule.ts';
import { s3BucketPublic } from './s3-bucket-public.ts';

/** Every check the system runs. To add one, write its file and add it to this list. */
export const RULES: readonly FindingRule[] = [
  s3BucketPublic,
  iamRoleAdmin,
  ec2InstancePublicSubnet,
  ebsVolumeUnattached,
  eipUnassociated,
];

/** Injection token for the list of checks. Tests replace it with scripted checks. */
export const FINDING_RULES = Symbol('FINDING_RULES');

export type { Fine, FindingRule, RuleResult, Undecided, Violation } from './rule.ts';
