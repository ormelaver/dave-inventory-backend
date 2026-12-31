import { objects } from '../../resource-types/resource-type.ts';
import type { Json } from './policy.ts';

/**
 * VPC routing, as far as "is this subnet public?" needs it. Pure functions
 * over the attributes the simulator returns.
 *
 * A subnet is public when its route table has an active default route
 * (`0.0.0.0/0` or `::/0`) to an internet gateway. Its route table is the
 * one explicitly associated with it, or else its VPC's main route table.
 * The `Tier` tag, `MapPublicIpOnLaunch` and public IPs are not evidence.
 */

const DEFAULT_DESTINATIONS = new Set(['0.0.0.0/0', '::/0']);

/**
 * The route table that applies to a subnet, out of the route tables of its
 * region: the one associated with the subnet, else the main one of its VPC.
 * Null when neither exists among `routeTables`.
 */
export function routeTableOf<T extends { attributes: Json }>(
  subnetId: string,
  vpcId: string,
  routeTables: T[],
): { table: T; via: 'explicit association' | 'main route table' } | null {
  const explicit = routeTables.find((table) =>
    objects(table.attributes.Associations).some((association) => association.SubnetId === subnetId),
  );
  if (explicit) return { table: explicit, via: 'explicit association' };
  const main = routeTables.find(
    (table) =>
      table.attributes.VpcId === vpcId &&
      objects(table.attributes.Associations).some((association) => association.Main === true),
  );
  return main ? { table: main, via: 'main route table' } : null;
}

/** The internet gateway ids that a route table's active default routes point to. */
export function defaultRouteGateways(
  routeTable: Json,
): { gatewayId: string; destination: string }[] {
  const result: { gatewayId: string; destination: string }[] = [];
  for (const route of objects(routeTable.Routes)) {
    const destination = route.DestinationCidrBlock ?? route.DestinationIpv6CidrBlock;
    const gatewayId = route.GatewayId;
    if (
      typeof destination === 'string' &&
      DEFAULT_DESTINATIONS.has(destination) &&
      route.State === 'active' &&
      typeof gatewayId === 'string' &&
      gatewayId.startsWith('igw-')
    ) {
      result.push({ gatewayId, destination });
    }
  }
  return result;
}

/** True when the internet gateway is attached to the VPC. */
export function isAttachedTo(gateway: Json, vpcId: string): boolean {
  return objects(gateway.Attachments).some(
    (attachment) =>
      attachment.VpcId === vpcId &&
      (attachment.State === 'available' || attachment.State === 'attached'),
  );
}
