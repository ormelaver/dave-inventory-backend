import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Checks a webhook's signature.
 *
 * The simulator signs `{timestamp}.{raw body}` with HMAC-SHA256 and sends
 * `v1=<hex>` in `x-sim-signature`, with the timestamp (Unix seconds) in
 * `x-sim-timestamp`. The check uses the bytes exactly as received: parsing
 * the JSON and writing it out again could change them.
 */

export type SignatureResult =
  | { ok: true }
  | {
      ok: false;
      reason:
        'missing-headers' | 'malformed-timestamp' | 'timestamp-out-of-range' | 'bad-signature';
    };

export interface SignatureInput {
  secret: string;
  /** `x-sim-timestamp` */
  timestamp: string | undefined;
  /** `x-sim-signature` */
  signature: string | undefined;
  rawBody: Buffer;
  nowMs: number;
  /** How far the timestamp may be from now, either way. */
  toleranceSeconds: number;
}

const PREFIX = 'v1=';
/** `v1=` and the 64 lowercase hex digits of a SHA-256. */
const FORMAT = /^v1=[0-9a-f]{64}$/;

export function verifySignature(input: SignatureInput): SignatureResult {
  const { timestamp, signature } = input;
  if (!timestamp || !signature) return { ok: false, reason: 'missing-headers' };
  if (!/^\d{1,12}$/.test(timestamp)) return { ok: false, reason: 'malformed-timestamp' };

  // Compare the signature before looking at the age, so that a caller
  // without the secret learns nothing about our clock.
  const expected = hmac(input.secret, timestamp, input.rawBody);
  // The format check comes first because `Buffer.from(text, 'hex')` stops at
  // the first character that is not hex instead of failing, and because
  // timingSafeEqual needs equal lengths.
  const given = FORMAT.test(signature)
    ? Buffer.from(signature.slice(PREFIX.length), 'hex')
    : Buffer.alloc(0);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
    return { ok: false, reason: 'bad-signature' };
  }

  // An old, correctly signed request is a replay, or a retry that took too long.
  const ageSeconds = Math.abs(input.nowMs / 1000 - Number(timestamp));
  if (ageSeconds > input.toleranceSeconds) return { ok: false, reason: 'timestamp-out-of-range' };

  return { ok: true };
}

/** The simulator's signature scheme: HMAC-SHA256 over `<timestamp>.<body>`. */
function hmac(secret: string, timestamp: string, rawBody: string | Buffer): Buffer {
  return createHmac('sha256', secret).update(`${timestamp}.`).update(rawBody).digest();
}

/** Signs a body the way the simulator does. Used by the tests. */
export function sign(secret: string, timestamp: string, rawBody: string | Buffer): string {
  return PREFIX + hmac(secret, timestamp, rawBody).toString('hex');
}
