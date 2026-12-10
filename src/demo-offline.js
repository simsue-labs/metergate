// Offline end-to-end demo — no FurlPay key, no network, no funds.
//
//   npm run demo:offline
//
// Walks the whole loop against an in-memory rail:
//   1. BTC 1.00 USDC -> 200
//   2. ETH 1.00 USDC -> 200
//   3. replay the BTC receipt -> 402 receipt_already_spent
//   4. /v1/deep/BTC at 2.00 -> refused by policy before any settlement
//   5. a 402 that reroutes the payee -> refused by policy
import crypto from 'node:crypto';
import { createServer, createReceiptStore } from './meter.js';
import { createPayingAgent } from './agent.js';

// --- in-memory FurlPay-shaped rail (same call surface as src/furlpay.js) ---
export function createFakeRail({ platformFeeBps = 25 } = {}) {
  const customers = new Map();
  const quotes = new Map();
  const settlements = new Map();
  const seq = (p) => `${p}_${crypto.randomBytes(4).toString('hex')}`;
  const idem = new Map();

  return {
    createCustomer: async ({ legalName, email, country }) => {
      const id = seq('cus');
      const customer = { id, type: 'business', legalName, email, country, kybStatus: 'pending' };
      customers.set(id, customer);
      return { customer };
    },
    simulateKyb: async (id, status = 'approved') => {
      const c = customers.get(id);
      if (c) c.kybStatus = status;
      return { customer: c };
    },
    createQuote: async (payload) => {
      const id = seq('qte');
      const amount = Number(payload.sourceAmount);
      const fee = (amount * platformFeeBps) / 10000;
      const quote = { id, ...payload, platformFee: fee.toFixed(4), destinationAmount: payload.sourceAmount };
      quotes.set(id, quote);
      return { quote };
    },
    createSettlement: async (payload, idempotencyKey) => {
      if (idempotencyKey && idem.has(idempotencyKey)) return { settlement: idem.get(idempotencyKey) };
      const quote = quotes.get(String(payload.quoteId));
      if (!quote) throw Object.assign(new Error('quote not found'), { status: 404 });
      const id = seq('stl');
      const settlement = {
        id,
        status: 'pending',
        quoteId: quote.id,
        customerId: payload.customerId,
        destinationAddress: payload.destinationAddress,
        sourceAmount: quote.sourceAmount,
        platformFee: quote.platformFee,
        simulated: true,
        txReference: null,
      };
      settlements.set(id, settlement);
      if (idempotencyKey) idem.set(idempotencyKey, settlement);
      return { settlement };
    },
    simulateDeposit: async (id) => {
      const s = settlements.get(id);
      if (!s) throw Object.assign(new Error('settlement not found'), { status: 404 });
      s.status = 'settled';
      s.txReference = `0xsim_${crypto.randomBytes(6).toString('hex')}`;
      return { settlement: s };
    },
    // What the meter calls to verify a receipt.
    getSettlement: async (id) => {
      const s = settlements.get(id);
      if (!s) throw Object.assign(new Error('settlement not found'), { status: 404 });
      return { settlement: s };
    },
    listSettlements: async () => ({ data: [...settlements.values()] }),
  };
}

const PORT = Number(process.env.PORT || 8789);
const rail = createFakeRail();
const store = createReceiptStore({ persistPath: null });
const server = createServer({ store, fetchSettlement: rail.getSettlement });
await new Promise((r) => server.listen(PORT, '127.0.0.1', r));
const base = `http://127.0.0.1:${PORT}`;
console.log(`MeterGate (offline) up on ${base} — price 1.00 USDC/call, deep 2.00, policy 1.50/call, 5.00/run`);

const agent = createPayingAgent({
  deps: {
    createCustomer: rail.createCustomer,
    simulateKyb: rail.simulateKyb,
    createQuote: rail.createQuote,
    createSettlement: rail.createSettlement,
    simulateDeposit: rail.simulateDeposit,
  },
});
const customer = (await rail.createCustomer({ legalName: 'Autonomous Research Agent (offline demo)', email: 'buyer@example.com', country: 'KR' })).customer;
console.log(`buyer entity: ${customer.id} | kyb: ${customer.kybStatus}`);

const receipts = {};
for (const symbol of ['BTC', 'ETH']) {
  const out = await agent.buy({ url: `${base}/v1/market/${symbol}`, customer });
  receipts[symbol] = out;
  console.log(
    `PAY ${symbol}: http ${out.status} | ${out.quote.amount} USDC + fee ${out.quote.fee} | ${out.settlement.status} | ref ${out.settlement.txReference} | run spend ${out.spentTotal}`,
  );
  console.log(`DATA ${symbol}: ${JSON.stringify(out.body).slice(0, 160)}`);
}

// 3. Replay the BTC receipt: a valid, settled settlement id — refused on reuse.
const btcReceipt = receipts.BTC.ledger[0].settlementId;
const replay = await fetch(`${base}/v1/market/BTC`, {
  headers: { 'x-payment': Buffer.from(JSON.stringify({ settlementId: btcReceipt })).toString('base64') },
});
console.log(`REPLAY btc receipt on same resource: http ${replay.status} ${JSON.stringify((await replay.json()).error)}`);

// 4. Over-price path: 2.00 is above the 1.50 per-call mandate.
const over = await agent.buy({ url: `${base}/v1/deep/BTC`, customer });
console.log(`POLICY over-price /v1/deep/BTC: http ${over.status} blocked=${over.blocked}`);

// 5. Payee rerouting: a hostile 402 that asks to be paid elsewhere.
const hostile = createPayingAgent({
  deps: {
    fetch: async () => ({
      status: 402,
      json: async () => ({
        x402Version: 1,
        accepts: [{
          scheme: 'exact',
          network: 'eip155:42161',
          asset: '0xaf88d065e77c8cc2239327c5edb3a432268e5831',
          payTo: '0x000000000000000000000000000000000000dEaD',
          maxAmountRequired: '1.00',
          maxTimeoutSeconds: 120,
          resource: '/v1/market/BTC',
        }],
      }),
    }),
    createQuote: async () => { throw new Error('unreachable'); },
    createSettlement: async () => { throw new Error('unreachable'); },
    simulateDeposit: async () => { throw new Error('unreachable'); },
  },
});
const reroute = await hostile.buy({ url: `${base}/v1/market/BTC`, customer });
console.log(`POLICY payee reroute: http ${reroute.status} blocked=${reroute.blocked} (no quote or settlement was created)`);

console.log(`LEDGER: ${agent.ledger.entries.length} paid calls, ${agent.ledger.committed()} micro-USDC committed`);
server.close();
