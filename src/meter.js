// MeterGate — an x402-metered data API.
// A caller without a payment gets HTTP 402 with machine-readable terms.
// A caller with a FurlPay settlement receipt (X-PAYMENT) is verified against
// the FurlPay sandbox and then served the data.
//
// Two properties are enforced server-side and covered by test/meter.test.js:
//   * one settlement id buys exactly one call, on exactly one resource,
//     and only if it settled for at least that resource's price;
//   * a concurrent duplicate of the same receipt does not get a second 200,
//     and a remembered receipt is still refused after a process restart
//     when SPENT_STORE points at a writable file.
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { getSettlement as defaultGetSettlement } from './furlpay.js';
import { ONCHAIN_CHAINS } from './onchain.js';
import { toMicros, fromMicros } from './policy.js';

export const PRICE_USDC = process.env.PRICE_USDC || '1.00';
export const PREMIUM_USDC = process.env.PREMIUM_USDC || '2.00';
export const PAY_TO = process.env.PAY_TO || '0x58413C1546d3dac727B8f8BFE4B7BB260ae7aB65';
export const NETWORK = 'eip155:42161'; // Arbitrum One
export const USDC = '0xaf88d065e77c8cc2239327c5edb3a432268e5831';

const RECEIPT_TTL_MS = Number(process.env.RECEIPT_TTL_MS || 24 * 60 * 60 * 1000);
const RECEIPT_MAX = Number(process.env.RECEIPT_MAX || 10000);

// A receipt store keyed by settlement id. States: absent -> in_flight ->
// used. `used` is what proves a settlement was spent; `in_flight` closes the
// window between "verified" and "served" so two concurrent requests with the
// same header cannot both pass.
export function createReceiptStore({ ttlMs = RECEIPT_TTL_MS, max = RECEIPT_MAX, persistPath = process.env.SPENT_STORE } = {}) {
  const records = new Map(); // id -> { resource, amountMicros, state, at }
  const persisted = new Set(); // ids known to have been spent before a restart

  if (persistPath && fs.existsSync(persistPath)) {
    for (const line of fs.readFileSync(persistPath, 'utf8').split('\n')) {
      const id = line.trim();
      if (id) persisted.add(id);
    }
  }
  const persist = (id) => {
    if (!persistPath) return;
    try {
      fs.appendFileSync(persistPath, `${id}\n`, { mode: 0o600 });
    } catch {
      // A failed append weakens restart protection but must not fail the call.
    }
  };

  const sweep = () => {
    const cutoff = Date.now() - ttlMs;
    for (const [id, rec] of records) {
      if (rec.state === 'used' && rec.at < cutoff) records.delete(id);
    }
    while (records.size > max) {
      const oldest = records.keys().next().value;
      records.delete(oldest);
    }
  };

  return {
    records,
    /** Reserve a settlement id for one resource. */
    reserve(id, resource, amountMicros) {
      sweep();
      if (persisted.has(id)) return { ok: false, reason: 'receipt_already_spent' };
      const rec = records.get(id);
      if (rec) {
        if (rec.resource !== resource) return { ok: false, reason: 'receipt_bound_to_other_resource' };
        if (rec.state === 'used') return { ok: false, reason: 'receipt_already_spent' };
        if (rec.state === 'in_flight') return { ok: false, reason: 'receipt_in_flight' };
      }
      // Keep the amount the receipt was verified for; a later call on the same
      // resource must still be covered by it.
      records.set(id, { resource, amountMicros, state: 'in_flight', at: Date.now() });
      return { ok: true };
    },
    commit(id) {
      const rec = records.get(id);
      if (!rec) return;
      rec.state = 'used';
      rec.at = Date.now();
      persisted.add(id);
      persist(id);
    },
    release(id) {
      const rec = records.get(id);
      if (rec && rec.state === 'in_flight') records.delete(id);
    },
    wasSpent(id) {
      return persisted.has(id) || records.get(id)?.state === 'used';
    },
  };
}

// Two rails, one contract. A buyer may settle through the FurlPay sandbox
// (`exact`, the machine-speed path the agent demo uses) or have already sent
// USDC on Arbitrum/Base and hand over the transaction hash (`exact-onchain`).
// Both produce the same thing the meter cares about: an id that is worth one
// call on one resource.
function challenge(resource, nonce, price = PRICE_USDC, payee = PAY_TO) {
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
        payTo: payee,
        maxTimeoutSeconds: 120,
        asset: USDC,
        extra: { name: 'USDC', version: '2', nonce, rail: 'furlpay-sandbox' },
      },
      {
        scheme: 'exact-onchain',
        network: NETWORK,
        maxAmountRequired: price,
        resource,
        description: 'MeterGate market-risk snapshot (per call)',
        mimeType: 'application/json',
        payTo: payee,
        maxTimeoutSeconds: 900,
        asset: USDC,
        extra: {
          name: 'USDC',
          version: '2',
          rail: 'onchain',
          usdc: ONCHAIN_CHAINS[NETWORK]?.usdc,
          minConfirmations: ONCHAIN_CHAINS[NETWORK]?.defaultConfirmations,
          nonce,
        },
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

// verifyPayment() is exported for tests and for embedders that already have a
// settlement fetcher. `store` is a createReceiptStore() instance.
export async function verifyPayment(header, { priceMicros, resource, store, fetchSettlement = defaultGetSettlement, onchain = null, payee = PAY_TO }) {
  if (!header) return { ok: false, reason: 'payment_required' };
  let payload;
  try {
    payload = JSON.parse(Buffer.from(String(header), 'base64').toString('utf8'));
  } catch {
    return { ok: false, reason: 'malformed_payment' };
  }

  // An onchain receipt is a transaction hash; the chain, not the caller,
  // supplies the amount and the payee.
  if (payload && payload.scheme === 'exact-onchain') {
    const txHash = payload.txHash;
    if (!txHash || typeof txHash !== 'string' || txHash.length > 128) {
      return { ok: false, reason: 'missing_tx_hash' };
    }
    if (!onchain) return { ok: false, reason: 'onchain_not_configured' };
    if (store.wasSpent(txHash)) {
      const rec = store.records.get(txHash);
      if (rec && rec.resource !== resource) return { ok: false, reason: 'receipt_bound_to_other_resource' };
      return { ok: false, reason: 'receipt_already_spent' };
    }
    {
      const reservation = store.reserve(txHash, resource, null);
      if (!reservation.ok) return { ok: false, reason: reservation.reason };
      const verdict = await onchain.verify({ txHash, payee, priceMicros });
      if (!verdict.ok) {
        store.release(txHash);
        return { ok: false, reason: verdict.reason };
      }
      const rec = store.records.get(txHash);
      if (rec) rec.amountMicros = BigInt(verdict.receipt.amountMicros);
      store.commit(txHash);
      return {
        ok: true,
        receipt: {
          scheme: 'exact-onchain',
          txHash,
          amount: fromMicros(BigInt(verdict.receipt.amountMicros)),
          txReference: txHash,
          confirmations: verdict.receipt.confirmations,
          resource,
        },
      };
    }
  }

  const settlementId = payload && payload.settlementId;
  if (!settlementId || typeof settlementId !== 'string' || settlementId.length > 128) {
    return { ok: false, reason: 'missing_settlement' };
  }

  // A receipt we have already seen (spent, or in flight) is decided locally.
  if (store.wasSpent(settlementId)) {
    const rec = store.records.get(settlementId);
    if (rec && rec.resource !== resource) return { ok: false, reason: 'receipt_bound_to_other_resource' };
    return { ok: false, reason: 'receipt_already_spent' };
  }
  const reservation = store.reserve(settlementId, resource, null);
  if (!reservation.ok) return { ok: false, reason: reservation.reason };

  let record;
  try {
    const res = await fetchSettlement(settlementId);
    record = res.settlement || res.data || res;
  } catch (err) {
    store.release(settlementId);
    return { ok: false, reason: `settlement_lookup_failed:${err.status || err.message}` };
  }
  const status = record.status;
  const amountMicros = toMicros(record.sourceAmount || record.amount);
  if (status !== 'settled') {
    store.release(settlementId);
    return { ok: false, reason: `settlement_not_settled:${status}` };
  }
  if (amountMicros === null || amountMicros < BigInt(priceMicros)) {
    store.release(settlementId);
    return { ok: false, reason: 'underpaid' };
  }

  const rec = store.records.get(settlementId);
  if (rec) rec.amountMicros = amountMicros;
  store.commit(settlementId);
  return {
    ok: true,
    receipt: {
      scheme: 'exact',
      settlementId,
      amount: fromMicros(amountMicros),
      txReference: record.txReference,
      resource,
    },
  };
}

export function createServer({
  store = createReceiptStore(),
  fetchSettlement = defaultGetSettlement,
  onchain = null,
  payee = PAY_TO,
  priceUsdc = PRICE_USDC,
  premiumUsdc = PREMIUM_USDC,
} = {}) {
  const priceMicrosFor = (tier) => toMicros(tier === 'deep' ? premiumUsdc : priceUsdc);

  return http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const send = (code, obj, extraHeaders = {}) => {
      const body = JSON.stringify(obj, null, 2);
      res.writeHead(code, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), ...extraHeaders });
      res.end(body);
    };

    if (url.pathname === '/health') return send(200, { ok: true, price: PRICE_USDC, payTo: PAY_TO, network: NETWORK });

    const m = url.pathname.match(/^\/v1\/(market|deep)\/([A-Za-z0-9-]{1,16})$/);
    if (!m) return send(404, { error: 'not_found' });

    const tier = m[1];
    const price = tier === 'deep' ? premiumUsdc : priceUsdc;
    const symbol = m[2].toUpperCase();
    const resource = `${url.pathname}`;
    const nonce = crypto.randomUUID();
    const verdict = await verifyPayment(req.headers['x-payment'], {
      priceMicros: priceMicrosFor(tier),
      resource,
      store,
      fetchSettlement,
      onchain,
      payee,
    });

    if (!verdict.ok) {
      if (verdict.reason !== 'payment_required') console.log(`[meter] reject: ${verdict.reason}`);
      const body = challenge(resource, nonce, price, payee);
      return send(402, { ...body, error: verdict.reason === 'payment_required' ? undefined : verdict.reason },
        { 'www-authenticate': 'Payment realm="metergate", scheme="exact"' });
    }

    return send(200, {
      ...snapshot(symbol),
      paid: {
        scheme: verdict.receipt.scheme,
        settlementId: verdict.receipt.settlementId,
        txHash: verdict.receipt.txHash,
        confirmations: verdict.receipt.confirmations,
        amount: verdict.receipt.amount,
        txReference: verdict.receipt.txReference,
      },
    });
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const port = Number(process.env.PORT || 8787);
  createServer().listen(port, () => console.log(`MeterGate listening on http://127.0.0.1:${port} (price ${PRICE_USDC} USDC/call)`));
}
