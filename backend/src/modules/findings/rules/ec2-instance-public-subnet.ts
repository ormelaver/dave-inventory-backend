import { object } from '../../resource-types/resource-type.ts';
import { defaultRouteGateways, isAttachedTo, routeTableOf } from '../aws/routing.ts';
import { findById } from '../model-reader.ts';
import { ResolvedReason } from '../resolved-reasons.ts';
import type { FindingRule, FullRuleResult } from './rule.ts';

/** Instance states that mean the instance is gone or going. */
const GONE = new Set(['terminated', 'shutting-down']);

/**
 * EC2 instances in a public subnet. A subnet
 * is public when its route table sends `0.0.0.0/0` or `::/0` to an internet
 * gateway attached to its VPC. How AWS picks a subnet's route table is in
 * `findings/aws/routing.ts`.
 *
 * AWS does not allow an instance without a subnet, or a subnet without a
 * route table. So when we hold the instance and not its subnet or route
 * table, our data is behind and the answer is unknown, never "not public".
 * A gateway is different: a route can point at a gateway that was deleted
 * (AWS marks it a blackhole), so a missing gateway in a slice we have read
 * means the route leads nowhere.
 */
export const ec2InstancePublicSubnet: FindingRule = {
  id: 'ec2-instance-public-subnet',
  subject: 'ec2:instance',
  dependsOn: ['ec2:instance', 'ec2:subnet', 'ec2:route-table', 'ec2:internet-gateway'],

  async evaluate(model) {
    const instances = await model.list('ec2:instance');
    const subnets = await model.list('ec2:subnet');
    const routeTables = await model.list('ec2:route-table');
    const gateways = await model.list('ec2:internet-gateway');

    const result: FullRuleResult = { violations: [], unknown: [], fine: [] };
    for (const instance of instances.items) {
      const unknown = (reason: string) => result.unknown.push({ arn: instance.arn, reason });
      const state = object(instance.attributes.State).Name;
      if (typeof state === 'string' && GONE.has(state)) {
        result.fine.push({
          arn: instance.arn,
          reason: ResolvedReason.InstanceGone,
          seen: { state },
        });
        continue;
      }

      const subnetId = instance.attributes.SubnetId;
      if (typeof subnetId !== 'string') {
        unknown('the instance has no SubnetId');
        continue;
      }
      const place = { region: instance.region, accountId: instance.accountId };
      const subnet = findById(subnets, subnetId, place);
      if (subnet.state !== 'found') {
        unknown(`subnet ${subnetId} is not in the model`);
        continue;
      }
      const vpcId = subnet.resource.attributes.VpcId;
      if (typeof vpcId !== 'string') {
        unknown(`subnet ${subnetId} has no VpcId`);
        continue;
      }

      if (routeTables.unread.includes(instance.region)) {
        unknown(`the route tables of ${instance.region} have never been read`);
        continue;
      }
      const tablesHere = routeTables.items.filter((table) => table.region === instance.region);
      const routing = routeTableOf(subnetId, vpcId, tablesHere);
      if (!routing) {
        unknown(`no route table found for subnet ${subnetId}`);
        continue;
      }

      let gatewayUnreadable = false;
      let publicBy: { gatewayId: string; destination: string } | null = null;
      for (const route of defaultRouteGateways(routing.table.attributes)) {
        const gateway = findById(gateways, route.gatewayId, place);
        if (gateway.state === 'unreadable') gatewayUnreadable = true;
        if (gateway.state === 'found' && isAttachedTo(gateway.resource.attributes, vpcId)) {
          publicBy = route;
          break;
        }
      }

      if (publicBy) {
        result.violations.push({
          arn: instance.arn,
          details: {
            subnetId,
            vpcId,
            routeTableId: routing.table.id,
            routeTableChosenBy: routing.via,
            internetGatewayId: publicBy.gatewayId,
            route: publicBy.destination,
            publicIp: instance.attributes.PublicIpAddress ?? null,
          },
        });
      } else if (gatewayUnreadable) {
        unknown(`the internet gateways of ${instance.region} have never been read`);
      } else {
        result.fine.push({
          arn: instance.arn,
          reason: ResolvedReason.SubnetNotPublic,
          seen: { routeTableId: routing.table.id, subnetId, vpcId },
        });
      }
    }
    return result;
  },
};
