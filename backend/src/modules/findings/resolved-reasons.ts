/**
 * Why a finding was resolved, as a number. `findings.resolved_reason` stores
 * the number, so findings can be counted and filtered by it; the log shows
 * the number and its text.
 *
 * Never change or reuse a number once findings exist. Add a new one.
 * 1 to 9 belong to the engine. Each check has its own ten: 10 volumes,
 * 20 Elastic IPs, 30 buckets, 40 roles, 50 instances.
 */
export const ResolvedReason = {
  /** The resource is gone: an event, a scan or a fetch said so. */
  ResourceDeleted: 1,
  /** The check listed the resource nowhere. None of the five checks does that. */
  NoLongerAViolation: 2,

  VolumeAttached: 10,
  AddressAssociated: 20,
  BucketHasNoPolicy: 30,
  BucketPolicyNotOpen: 31,
  BucketPublicAccessRestricted: 32,
  RoleHasNoPolicies: 40,
  RolePoliciesNotAdmin: 41,
  InstanceGone: 50,
  SubnetNotPublic: 51,
} as const;

export type ResolvedReasonCode = (typeof ResolvedReason)[keyof typeof ResolvedReason];

/** The text shown next to each number in the log. */
export const RESOLVED_REASON_TEXT: Record<ResolvedReasonCode, string> = {
  [ResolvedReason.ResourceDeleted]: 'resource deleted',
  [ResolvedReason.NoLongerAViolation]: 'no longer a violation',
  [ResolvedReason.VolumeAttached]: 'the volume is attached',
  [ResolvedReason.AddressAssociated]: 'the address is associated',
  [ResolvedReason.BucketHasNoPolicy]: 'the bucket has no policy',
  [ResolvedReason.BucketPolicyNotOpen]: 'no statement of the bucket policy allows everyone',
  [ResolvedReason.BucketPublicAccessRestricted]:
    'the policy allows everyone, but RestrictPublicBuckets is on',
  [ResolvedReason.RoleHasNoPolicies]: 'the role has no policies',
  [ResolvedReason.RolePoliciesNotAdmin]: "none of the role's policies grants admin access",
  [ResolvedReason.InstanceGone]: 'the instance is terminated or shutting down',
  [ResolvedReason.SubnetNotPublic]:
    "the subnet's route table has no default route to an internet gateway attached to its VPC",
};
