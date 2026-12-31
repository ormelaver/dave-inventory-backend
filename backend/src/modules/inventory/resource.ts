import { z } from 'zod';

/**
 * A resource as the simulator sends it, in a list page, a single fetch or
 * the `resource` field of an event. Checked on the way in, because every
 * later step trusts these fields.
 */
export const resourceSchema = z.object({
  arn: z.string().min(1),
  id: z.string().min(1),
  type: z.string().min(1),
  region: z.string().min(1),
  accountId: z.string().min(1),
  tags: z
    .record(z.string(), z.unknown())
    .nullish()
    .transform((tags) => tags ?? {}),
  version: z.number().int().min(1),
  // Checked as a date here, so a bad one fails the page with the field named.
  lastModified: z.iso
    .datetime({ offset: true })
    .nullish()
    .transform((value) => value ?? null),
  attributes: z
    .record(z.string(), z.unknown())
    .nullish()
    .transform((attributes) => attributes ?? {}),
});

export type Resource = z.infer<typeof resourceSchema>;

/** What identifies a resource and places it, without its content. */
export interface ResourceIdentity {
  arn: string;
  type: string;
  region: string;
  accountId: string;
  /** The simulator's `id`. Unknown when only an event without `resource` named the ARN. */
  id: string | null;
}

export function identityOf(resource: Resource): ResourceIdentity {
  return {
    arn: resource.arn,
    type: resource.type,
    region: resource.region,
    accountId: resource.accountId,
    id: resource.id,
  };
}
