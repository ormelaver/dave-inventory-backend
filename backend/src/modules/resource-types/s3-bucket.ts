import type { ResourceTypeDef } from './resource-type.ts';

/** Listed once for the account, although each bucket has its own region. */
export const s3Bucket: ResourceTypeDef = {
  type: 's3:bucket',
  scope: 'global',
  arnOf: (name) => `arn:aws:s3:::${name}`,
  edges: () => [],
};
