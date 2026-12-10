// MeterGate — an x402-metered data API.
// A caller without a payment gets HTTP 402 with machine-readable terms.
// A caller with a FurlPay settlement receipt (X-PAYMENT) is verified against
// the FurlPay sandbox and then served the data.
import http from 'node:http';
import crypto from 'node:crypto';
import { getSettlement } from './furlpay.js';

export const PRICE_USDC = process.env.PRICE_USDC || '1.00';
export const PREMIUM_USDC = process.env.PREMIUM_USDC || '2.00';
export const PAY_TO = process.env.PAY_TO || '0x58413C1546d3dac727B8f8BFE4B7BB260ae7aB65';
export const NETWORK = 'eip155:42161'; // Arbitrum One
export const USDC = '0xaf88d065e77c8cc2239327c5edb3a432268e5831';

const receipts = new Map(); // settlementId -> { amount, at, resource, used }

function challenge(resource, nonce, price = PRICE_USDC) {
  return {
    x402Version: 1,
    accepts: [
      {
        scheme: 'exact',
        network: NETWORK,
        maxAmountRequired: price,
        resource,
        description: 'MeterGate market-risk snapshot (per call)',
        mimeType: 'application/json',
        payTo: PAY_TO,
        maxTimeoutSeconds: 120,
        asset: USDC,
        extra: { name: 'USDC', version: '2', nonce },
      },
    ],
  };
}

function snapshot(symbol) {
  // Deterministic, illustrative data — the product here is the paid meter, not a price feed.
  const seed = crypto.createHash('sha256').update(symbol).digest();
  const base = 60000 + (seed[0] << 8) + seed[1];
  const vol = (seed[2] / 255) * 4;
  const risk = Math.min(99, Math.round(vol * 17 + (seed[3] % 13)));
  return {
    symbol,
    generatedAt: new Date().toISOString(),
    spotUsd: base,
    realizedVol24hPct: Number(vol.toFixed(2)),
    riskScore: risk,
    bands: { support: Math.round(base * 0.97), resistance: Math.round(base * 1.03) },
    note: 'Illustrative snapshot served through a paid x402 meter.',
  };
}

async function verifyPayment(header, price = PRICE_USDC, resource = '') {
  if (!header) return { ok: false, reason: 'payment_required' };
  let payload;
  try {
    payload = JSON.parse(Buffer.from(header, 'base64').toString('utf8'));
  } catch {
    return { ok: false, reason: 'malformed_payment' };
  }
  const { settlementId } = payload;
  if (!settlementId) return { ok: false, reason: 'missing_settlement' };
  const known = receipts.get(settlementId);
  if (known) {
    if (known.resource !== resource) return { ok: false, reason: 'receipt_bound_to_other_resource' };
    if (known.used) return { ok: false, reason: 'receipt_already_spent' };
    known.used = true;
    return { ok: true, receipt: known, replay: true };
  }

  let record;
  try {
    const res = await getSettlement(settlementId);
    record = res.settlement || res.data || res;
  } catch (err) {
    return { ok: false, reason: `settlement_lookup_failed:${err.status || err.message}` };
  }
  const status = record.status;
  const amount = record.sourceAmount || record.amount;
  if (status !== 'settled') return { ok: false, reason: `settlement_not_settled:${status}` };
  if (Number(amount) + 1e-9 < Number(price)) return { ok: false, reason: 'underpaid' };
  const receipt = { settlementId, amount, txReference: record.txReference, at: Date.now(), resource, used: true };
  receipts.set(settlementId, receipt);
  return { ok: true, receipt };
}

export function createServer() {
  return http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const send = (code, obj, extraHeaders = {}) => {
      const body = JSON.stringify(obj, null, 2);
      res.writeHead(code, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), ...extraHeaders });
      res.end(body);
    };

    if (url.pathname === '/health') return send(200, { ok: true, price: PRICE_USDC, payTo: PAY_TO });

    const m = url.pathname.match(/^\/v1\/(market|deep)\/([A-Za-z0-9-]{1,16})$/);
    if (!m) return send(404, { error: 'not_found' });

    const tier = m[1];
    const price = tier === 'deep' ? PREMIUM_USDC : PRICE_USDC;
    const symbol = m[2].toUpperCase();
    const resource = `${url.pathname}`;
    const nonce = crypto.randomUUID();
    const payment = req.headers['x-payment'];
    const verdict = await verifyPayment(payment, price, resource);

    if (!verdict.ok) {
      if (verdict.reason !== 'payment_required') console.log(`[meter] reject: ${verdict.reason}`);
      const body = challenge(resource, nonce, price);
      return send(402, { ...body, error: verdict.reason === 'payment_required' ? undefined : verdict.reason },
        { 'www-authenticate': 'Payment realm="metergate", scheme="exact"' });
    }

    return send(200, {
      ...snapshot(symbol),
      paid: { settlementId: verdict.receipt.settlementId, amount: verdict.receipt.amount, txReference: verdict.receipt.txReference },
    });
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const port = Number(process.env.PORT || 8787);
  createServer().listen(port, () => console.log(`MeterGate listening on http://127.0.0.1:${port} (price ${PRICE_USDC} USDC/call)`));
}
