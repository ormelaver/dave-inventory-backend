import { describe, expect, it } from 'vitest';
import { sign, verifySignature } from '../../src/modules/events/signature.ts';

const secret = 'change-me-webhook-secret';
const NOW = 1_798_545_609_000; // ms
const timestamp = String(NOW / 1000);
const rawBody = Buffer.from('{"eventId":"evt_1","version":2}');

const check = (overrides: Partial<Parameters<typeof verifySignature>[0]> = {}) =>
  verifySignature({
    secret,
    timestamp,
    signature: sign(secret, timestamp, rawBody),
    rawBody,
    nowMs: NOW,
    toleranceSeconds: 300,
    ...overrides,
  });

describe('verifySignature', () => {
  it('accepts a body signed as the simulator signs it', () => {
    expect(check()).toEqual({ ok: true });
  });

  it('computes the documented formula: hex HMAC-SHA256 of "{timestamp}.{raw body}"', () => {
    // Expected value from: printf '1798545609.{"a":1}' | openssl dgst -sha256 -hmac k
    expect(sign('k', '1798545609', '{"a":1}')).toBe(
      'v1=feb5ba074282f772931311efa6b160b429217c5d6c0af80344a423de17415be0',
    );
  });

  it('rejects a body that was changed after signing, even by one byte', () => {
    const changed = Buffer.from('{"eventId":"evt_1","version":3}');
    expect(check({ rawBody: changed })).toEqual({ ok: false, reason: 'bad-signature' });
  });

  it('rejects a signature made with another secret', () => {
    expect(check({ signature: sign('other', timestamp, rawBody) })).toEqual({
      ok: false,
      reason: 'bad-signature',
    });
  });

  it('rejects a signature for another timestamp', () => {
    const other = String(NOW / 1000 - 10);
    expect(check({ signature: sign(secret, other, rawBody) })).toEqual({
      ok: false,
      reason: 'bad-signature',
    });
  });

  it('rejects malformed signatures without throwing: only 64 lowercase hex digits pass', () => {
    const good = sign(secret, timestamp, rawBody);
    for (const signature of [
      'v1=',
      'v1=zz',
      'abc',
      'v2=' + 'a'.repeat(64),
      'v1=' + 'a'.repeat(62),
      good.toUpperCase().replace('V1=', 'v1='),
      good + 'zz',
      good + '0',
    ]) {
      expect(check({ signature })).toEqual({ ok: false, reason: 'bad-signature' });
    }
  });

  it('reports a bad signature as such even when the timestamp is old too', () => {
    const old = String(NOW / 1000 - 10_000);
    expect(check({ timestamp: old, signature: sign('other', old, rawBody) })).toEqual({
      ok: false,
      reason: 'bad-signature',
    });
  });

  it('rejects missing headers', () => {
    expect(check({ signature: undefined })).toEqual({ ok: false, reason: 'missing-headers' });
    expect(check({ timestamp: undefined })).toEqual({ ok: false, reason: 'missing-headers' });
    expect(check({ timestamp: '' })).toEqual({ ok: false, reason: 'missing-headers' });
  });

  it('rejects a timestamp that is not a number of seconds', () => {
    expect(check({ timestamp: '2026-12-29T12:00:00Z' })).toEqual({
      ok: false,
      reason: 'malformed-timestamp',
    });
  });

  it('accepts a correctly signed request up to the tolerance, and rejects it beyond', () => {
    const at = (offsetSeconds: number) => {
      const ts = String(NOW / 1000 + offsetSeconds);
      return check({ timestamp: ts, signature: sign(secret, ts, rawBody) });
    };
    expect(at(-300)).toEqual({ ok: true });
    expect(at(300)).toEqual({ ok: true });
    expect(at(-301)).toEqual({ ok: false, reason: 'timestamp-out-of-range' });
    expect(at(301)).toEqual({ ok: false, reason: 'timestamp-out-of-range' });
  });
});
