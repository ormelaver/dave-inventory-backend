import { object } from '../../resource-types/resource-type.ts';
import { ResolvedReason } from '../resolved-reasons.ts';
import type { FindingRule, FullRuleResult } from './rule.ts';

/** Volumes attached to nothing: an empty `Attachments` list. */
export const ebsVolumeUnattached: FindingRule = {
  id: 'ebs-volume-unattached',
  subject: 'ec2:volume',
  dependsOn: ['ec2:volume'],

  async evaluate(model) {
    const result: FullRuleResult = { violations: [], unknown: [], fine: [] };
    for (const volume of (await model.list('ec2:volume')).items) {
      const attachments = volume.attributes.Attachments;
      if (!Array.isArray(attachments)) {
        result.unknown.push({ arn: volume.arn, reason: 'the volume has no Attachments list' });
      } else if (attachments.length === 0) {
        result.violations.push({
          arn: volume.arn,
          details: { state: volume.attributes.State ?? null, size: volume.attributes.Size ?? null },
        });
      } else {
        const instanceId = object(attachments[0]).InstanceId;
        result.fine.push({
          arn: volume.arn,
          reason: ResolvedReason.VolumeAttached,
          seen: { instanceId: typeof instanceId === 'string' ? instanceId : null },
        });
      }
    }
    return result;
  },
};
