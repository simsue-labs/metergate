// End-to-end demo: start the meter, let the agent discover terms, pay, and read.
import { createServer } from './meter.js';
import { ensureBuyer, buy, POLICY } from './agent.js';
import { roundTrip } from './webhook.js';

const PORT = Number(process.env.PORT || 8788);
const server = createServer();
await new Promise((r) => server.listen(PORT, r));
console.log(`MeterGate up on :${PORT} | price 1.00 USDC/call (deep 2.00) | policy ${POLICY.maxPerCall}/call, ${POLICY.maxTotal}/run`);

const customer = await ensureBuyer({
  legalName: 'Autonomous Research Agent (demo)',
  email: process.env.BUYER_EMAIL || 'buyer@example.com',
  country: process.env.BUYER_COUNTRY || 'KR',
});
console.log(`buyer entity: ${customer.id} | kyb: ${customer.kybStatus || customer.status}`);

for (const symbol of ['BTC', 'ETH', 'SOL']) {
  const out = await buy({ url: `http://127.0.0.1:${PORT}/v1/market/${symbol}`, customer, payTo: undefined });
  if (out.blocked) {
    console.log(`PAY ${symbol}: REFUSED by policy (${out.blocked})`);
  } else {
    console.log(
      `PAY ${symbol}: ${out.settlement.status} | ${out.quote.amount} USDC | fee ${out.quote.fee} | ref ${out.settlement.txReference} | tx ${out.settlement.simulated ? 'simulated' : 'live'} | spent ${out.spentTotal.toFixed(2)}`,
    );
    console.log(`DATA ${symbol}: http ${out.status} ${JSON.stringify(out.body).slice(0, 240)}`);
  }
}

// Policy refusal: an endpoint priced above the per-call ceiling must be refused.
const over = await buy({ url: `http://127.0.0.1:${PORT}/v1/deep/BTC`, customer });
console.log(`policy check (over-price path): status ${over.status}${over.blocked ? ' blocked=' + over.blocked : ''}`);

const hooks = await roundTrip(process.env.FURLPAY_WEBHOOK_SECRET);
console.log(`WEBHOOK ${hooks.eventType}: signature ${hooks.signatureOk ? 'verified' : 'REJECTED'} | simulated ${hooks.simulated}`);

server.close();
