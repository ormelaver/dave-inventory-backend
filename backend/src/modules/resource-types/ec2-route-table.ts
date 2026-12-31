import { ec2Arn, objects, type ResourceTypeDef } from './resource-type.ts';

export const ec2RouteTable: ResourceTypeDef = {
  type: 'ec2:route-table',
  scope: 'regional',
  arnOf: ec2Arn('route-table'),
  edges: (a, link) => [
    ...link.toId('in-vpc', 'ec2:vpc', a.VpcId),
    // An association without a SubnetId is the VPC's main-table marker.
    ...objects(a.Associations).flatMap((association) =>
      link.toId('associated-with', 'ec2:subnet', association.SubnetId),
    ),
    // GatewayId is `local` for the VPC's own range; only `igw-` ids are gateways we store.
    ...objects(a.Routes)
      .filter((route) => typeof route.GatewayId === 'string' && route.GatewayId.startsWith('igw-'))
      .flatMap((route) => link.toId('routes-to', 'ec2:internet-gateway', route.GatewayId)),
  ],
};
