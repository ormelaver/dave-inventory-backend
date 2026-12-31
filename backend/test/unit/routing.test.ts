import { describe, expect, it } from 'vitest';
import {
  defaultRouteGateways,
  isAttachedTo,
  routeTableOf,
} from '../../src/modules/findings/aws/routing.ts';
import { internetGateway, routeTable } from '../integration/support/fixtures.ts';

describe('routeTableOf', () => {
  const main = routeTable('rtb-main', 'vpc-1', { main: true });
  const explicit = routeTable('rtb-explicit', 'vpc-1', { subnets: ['subnet-a'] });
  const otherVpcMain = routeTable('rtb-other', 'vpc-2', { main: true });
  const tables = [otherVpcMain, main, explicit];

  it('takes the table explicitly associated with the subnet', () => {
    expect(routeTableOf('subnet-a', 'vpc-1', tables)).toEqual({
      table: explicit,
      via: 'explicit association',
    });
  });

  it("falls back to the main table of the subnet's own VPC", () => {
    expect(routeTableOf('subnet-b', 'vpc-1', tables)).toEqual({
      table: main,
      via: 'main route table',
    });
  });

  it('is null when the VPC has neither', () => {
    expect(routeTableOf('subnet-b', 'vpc-3', tables)).toBeNull();
    expect(routeTableOf('subnet-b', 'vpc-1', [])).toBeNull();
  });
});

describe('defaultRouteGateways', () => {
  const routes = (...Routes: object[]) => ({ Routes });

  it.each([
    [
      'an active IPv4 default route to a gateway',
      { State: 'active', GatewayId: 'igw-1', DestinationCidrBlock: '0.0.0.0/0' },
      ['igw-1'],
    ],
    [
      'an active IPv6 default route to a gateway',
      { State: 'active', GatewayId: 'igw-1', DestinationIpv6CidrBlock: '::/0' },
      ['igw-1'],
    ],
    [
      'a blackhole route',
      { State: 'blackhole', GatewayId: 'igw-1', DestinationCidrBlock: '0.0.0.0/0' },
      [],
    ],
    [
      'a default route to a NAT gateway',
      { State: 'active', NatGatewayId: 'nat-1', DestinationCidrBlock: '0.0.0.0/0' },
      [],
    ],
    [
      'a narrower route to a gateway',
      { State: 'active', GatewayId: 'igw-1', DestinationCidrBlock: '198.51.100.0/24' },
      [],
    ],
    [
      'a default route to a virtual private gateway',
      { State: 'active', GatewayId: 'vgw-1', DestinationCidrBlock: '0.0.0.0/0' },
      [],
    ],
    [
      'the local route',
      { State: 'active', GatewayId: 'local', DestinationCidrBlock: '10.0.0.0/16' },
      [],
    ],
  ])('%s → %j', (_name, route, expected) => {
    expect(defaultRouteGateways(routes(route)).map((found) => found.gatewayId)).toEqual(expected);
  });

  it('reads a table without routes as having none', () => {
    expect(defaultRouteGateways({})).toEqual([]);
  });
});

describe('isAttachedTo', () => {
  it('is true only for the VPC the gateway is attached to', () => {
    const gateway = internetGateway('igw-1', 'vpc-1').attributes;
    expect(isAttachedTo(gateway, 'vpc-1')).toBe(true);
    expect(isAttachedTo(gateway, 'vpc-2')).toBe(false);
    expect(isAttachedTo(internetGateway('igw-2', null).attributes, 'vpc-1')).toBe(false);
  });

  it('is false while the attachment is still being made or removed', () => {
    expect(isAttachedTo({ Attachments: [{ State: 'detaching', VpcId: 'vpc-1' }] }, 'vpc-1')).toBe(
      false,
    );
  });
});
