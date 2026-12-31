import { describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config/config.ts';

describe('loadConfig', () => {
  it('fills every setting from defaults when the environment is empty', () => {
    const config = loadConfig({});
    expect(config.tenantId).toBe('default');
    expect(config.inventory.regions).toEqual(['us-east-1', 'eu-west-1', 'ap-southeast-2']);
    expect(config.inventory.ratePerSecond).toBe(8);
    expect(config.scan.rescanIntervalSeconds).toBe(120);
    expect(config.scan.deleteMode).toBe('full');
    expect(config.workerQueues).toBe('all');
  });

  it('reads numbers, lists and the delete mode from the environment', () => {
    const config = loadConfig({
      RESCAN_INTERVAL_SECONDS: '30',
      REGIONS: 'us-east-1, eu-west-1',
      SCAN_DELETE_MODE: 'slice',
      WORKER_QUEUES: 'events,inventory-api',
      INVENTORY_API_URL: 'http://sim:4000/',
    });
    expect(config.scan.rescanIntervalSeconds).toBe(30);
    expect(config.inventory.regions).toEqual(['us-east-1', 'eu-west-1']);
    expect(config.scan.deleteMode).toBe('slice');
    expect(config.workerQueues).toEqual(['events', 'inventory-api']);
    expect(config.inventory.apiUrl).toBe('http://sim:4000');
  });

  it('rejects a bad value and names the setting', () => {
    expect(() => loadConfig({ SCAN_DELETE_MODE: 'sometimes' })).toThrow(/SCAN_DELETE_MODE/);
    expect(() => loadConfig({ WORKER_QUEUES: 'events,nope' })).toThrow(/unknown queue "nope"/);
    expect(() => loadConfig({ SCAN_PAGE_LIMIT: '500' })).toThrow(/SCAN_PAGE_LIMIT/);
  });
});
