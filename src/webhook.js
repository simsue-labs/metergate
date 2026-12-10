// Webhook verification: HMAC-SHA512 over `${ts}.${rawBody}` (FurlPay PUSH envelope).
import crypto from 'node:crypto';
import { testWebhook } from './furlpay.js';

export function verifyRawSignature512(rawBody, signatureHeader, secret) {
  if (!signatureHeader || !secret) return false;
  const parts = Object.fromEntries(
    String(signatureHeader).split(',').map((kv) => {
      const i = kv.indexOf('=');
      return i === -1 ? [kv.trim(), ''] : [kv.slice(0, i).trim(), kv.slice(i + 1)];
    }),
  );
  const ts = parts.t || parts.timestamp || '';
  const provided = parts.v1 || parts.sig || parts.signature || '';
  const expected = crypto.createHmac('sha512', secret).update(`${ts}.${rawBody}`).digest('hex');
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
