import { ResolvedReason } from '../resolved-reasons.ts';
import type { FindingRule, FullRuleResult } from './rule.ts';

/**
 * What an Elastic IP in use points to. One that has none of these is
 * attached to nothing. In the order a reader wants to be told: the instance,
 * else the network interface, else only the association.
 */
const ASSOCIATION_FIELDS = ['InstanceId', 'NetworkInterfaceId', 'AssociationId'];

/** Elastic IPs associated with nothing. They cost money and do no work. */
export const eipUnassociated: FindingRule = {
  id: 'eip-unassociated',
  subject: 'ec2:address',
  dependsOn: ['ec2:address'],

  async evaluate(model) {
    const result: FullRuleResult = { violations: [], unknown: [], fine: [] };
    for (const address of (await model.list('ec2:address')).items) {
      const usedBy = ASSOCIATION_FIELDS.map((field) => address.attributes[field]).find(
        (value): value is string => typeof value === 'string' && value !== '',
      );
      if (typeof address.attributes.AllocationId !== 'string') {
        // Every address has an allocation id. Without it we do not hold its description.
        result.unknown.push({ arn: address.arn, reason: 'the address has no AllocationId' });
      } else if (usedBy === undefined) {
        result.violations.push({
          arn: address.arn,
          details: {
            publicIp: address.attributes.PublicIp ?? null,
            allocationId: address.attributes.AllocationId,
          },
        });
      } else {
        result.fine.push({
          arn: address.arn,
          reason: ResolvedReason.AddressAssociated,
          seen: { associatedWith: usedBy },
        });
      }
    }
    return result;
  },
};
