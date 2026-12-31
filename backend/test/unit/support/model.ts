import type { Resource } from '../../../src/modules/inventory/resource.ts';
import type {
  Listing,
  ModelReader,
  ModelResource,
} from '../../../src/modules/findings/model-reader.ts';

/** A resource in the simulator's shape, as a check sees it once stored. */
export function asModel(resource: Resource): ModelResource {
  return {
    arn: resource.arn,
    type: resource.type,
    region: resource.region,
    accountId: resource.accountId,
    id: resource.id,
    version: resource.version,
    attributes: resource.attributes,
  };
}

/** An in-memory model holding these resources, with every slice read. */
export function modelOf(...resources: Resource[]): MemoryModel {
  return new MemoryModel().add(...resources.map(asModel));
}

/** A model held in memory, for unit tests of the checks. */
export class MemoryModel implements ModelReader {
  private readonly items: ModelResource[] = [];
  private readonly unreadSlices = new Set<string>();

  add(...items: ModelResource[]): this {
    this.items.push(...items);
    return this;
  }

  /** Marks a slice as never read. */
  unread(type: string, region: string): this {
    this.unreadSlices.add(`${type}|${region}`);
    return this;
  }

  list(type: string): Promise<Listing> {
    const prefix = `${type}|`;
    return Promise.resolve({
      type,
      items: this.items.filter((item) => item.type === type),
      unread: [...this.unreadSlices]
        .filter((key) => key.startsWith(prefix))
        .map((key) => key.slice(prefix.length)),
    });
  }
}
