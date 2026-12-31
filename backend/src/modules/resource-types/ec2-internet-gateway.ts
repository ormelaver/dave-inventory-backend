import { ec2Arn, objects, type ResourceTypeDef } from './resource-type.ts';

export const ec2InternetGateway: ResourceTypeDef = {
  type: 'ec2:internet-gateway',
  scope: 'regional',
  arnOf: ec2Arn('internet-gateway'),
  edges: (a, link) =>
    objects(a.Attachments).flatMap((attachment) =>
      link.toId('attached-to', 'ec2:vpc', attachment.VpcId),
    ),
};
