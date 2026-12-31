import { ec2Arn, objects, type ResourceTypeDef } from './resource-type.ts';

export const ec2Volume: ResourceTypeDef = {
  type: 'ec2:volume',
  scope: 'regional',
  arnOf: ec2Arn('volume'),
  edges: (a, link) =>
    objects(a.Attachments).flatMap((attachment) =>
      link.toId('attached-to', 'ec2:instance', attachment.InstanceId),
    ),
};
