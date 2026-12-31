import { bucketExposure } from '../aws/s3-public.ts';
import type { FindingRule, FullRuleResult } from './rule.ts';

/**
 * Buckets that anyone can use through their bucket policy. How AWS decides
 * that is in `findings/aws/s3-public.ts`; this file turns it into findings.
 */
export const s3BucketPublic: FindingRule = {
  id: 's3-bucket-public',
  subject: 's3:bucket',
  dependsOn: ['s3:bucket'],

  async evaluate(model) {
    const result: FullRuleResult = { violations: [], unknown: [], fine: [] };
    for (const bucket of (await model.list('s3:bucket')).items) {
      const exposure = bucketExposure(bucket.attributes);
      if (exposure.answer === 'public') {
        result.violations.push({
          arn: bucket.arn,
          details: {
            publicStatements: exposure.statements,
            publicAccessBlock: bucket.attributes.PublicAccessBlock ?? null,
          },
        });
      } else if (exposure.answer === 'unknown') {
        result.unknown.push({ arn: bucket.arn, reason: exposure.reason });
      } else {
        result.fine.push({ arn: bucket.arn, reason: exposure.reason });
      }
    }
    return result;
  },
};
