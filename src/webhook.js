// Webhook verification: HMAC-SHA512 over `${ts}.${rawBody}` (FurlPay PUSH envelope).
//
// Verified properties (test/webhook.test.js):
//   * a signature produced with the shared secret and covering the exact raw
//     body passes; a body changed by one byte fails;
//   * the timestamp is required and must be inside a freshness window, so a
//     captured, correctly signed delivery cannot be replayed a day later;
//   * comparison is constant-time and malformed hex is refused, not coerced.
import crypto from 'node:crypto';
import { testWebhook } from './furlpay.js';

export const DEFAULT_SKEW_SECONDS = 300;

export function verifyRawSignature512(rawBody, signatureHeader, secret, { maxSkewSeconds = DEFAULT_SKEW_SECONDS, now = Date.now() } = {}) {
  if (!signatureHeader || !secret || typeof rawBody !== 'string') return false;
  const parts = Object.fromEntries(
    String(signatureHeader).split(',').map((kv) => {
      const i = kv.indexOf('=');
      return i === -1 ? [kv.trim(), ''] : [kv.slice(0, i).trim(), kv.slice(i + 1).trim()];
    }),
  );
  const ts = parts.t || parts.timestamp || '';
  const provided = parts.v1 || parts.sig || parts.signature || '';
  if (!ts || !provided) return false;

  // FurlPay sends seconds; accept milliseconds too so a proxy that rewrites
  // the unit does not silently disable freshness checking.
  const tsNum = Number(ts);
  if (!Number.isFinite(tsNum)) return false;
  const tsMs = ts.length >= 13 ? tsNum : tsNum * 1000;
  if (maxSkewSeconds > 0 && Math.abs(now - tsMs) > maxSkewSeconds * 1000) return false;

  const expected = crypto.createHmac('sha512', secret).update(`${ts}.${rawBody}`).digest('hex');
  if (!/^[0-9a-fA-F]+$/.test(provided)) return false;
  const a = Buffer.from(expected, 'hex');
  const b = Buffer.from(provided, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export async function roundTrip(secret) {
  const wh = await testWebhook('furlpay:sandbox:settlement.settled');
  const raw = String(wh.event?.rawBody ?? '');
  const sig = wh.headers?.['X-FurlPay-Signature'] || wh.event?.signatureHeader;
  return { eventType: wh.event?.type, signatureOk: verifyRawSignature512(raw, sig, secret), simulated: wh.simulated };
}
