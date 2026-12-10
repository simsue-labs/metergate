// PayAgent — a spending-policy-limited buyer.
// It discovers the price from the 402 challenge, checks it against its own
// mandate, settles through FurlPay sandbox rails, and retries with the receipt.
import crypto from 'node:crypto';
import { createCustomer, simulateKyb, createQuote, createSettlement, simulateDeposit } from './furlpay.js';

export const POLICY = {
  maxPerCall: '1.50',   // USDC
  maxTotal: '5.00',     // USDC for this run
  asset: 'USDC',
  chain: 'arbitrum',
};

const spent = { total: 0 };

function within(policy, amount) {
  const a = Number(amount);
  if (a > Number(policy.maxPerCall)) return `per_call_limit:${policy.maxPerCall}`;
  if (spent.total + a > Number(policy.maxTotal)) return `total_limit:${policy.maxTotal}`;
  return null;
}

export async function ensureBuyer({ legalName, email, country }) {
  const created = await createCustomer({ type: 'business', legalName, email, country });
  const customer = created.customer || created.data || created;
  try { await simulateKyb(String(customer.id), 'approved'); } catch { /* already approved */ }
  return customer;
}

export async function buy({ url, customer, payTo }) {
  const first = await fetch(url);
  if (first.status !== 402) {
    return { status: first.status, skipped: true, body: await first.json().catch(() => null) };
  }
  const terms = await first.json();
  const accept = terms.accepts?.[0];
  const amount = accept?.maxAmountRequired;

  const blocked = within(POLICY, amount);
  if (blocked) return { status: 402, blocked, terms };

  const quote = (await createQuote({
    sourceAmount: amount,
    sourceAsset: POLICY.asset,
    destinationAsset: POLICY.asset,
    sourceChain: POLICY.chain,
    destinationChain: POLICY.chain,
    platformFeeBps: 25,
  })).quote;

  const idem = crypto.randomUUID();
  const settlement = (await createSettlement({
    quoteId: String(quote.id),
    customerId: String(customer.id),
    destinationAddress: accept?.payTo || payTo,
  }, idem)).settlement;

  const settled = (await simulateDeposit(String(settlement.id), false)).settlement;
  spent.total += Number(amount);

  const receipt = Buffer.from(JSON.stringify({ settlementId: settled.id, txReference: settled.txReference, amount })).toString('base64');
  const paid = await fetch(url, { headers: { 'x-payment': receipt } });
  return {
    status: paid.status,
    quote: { id: quote.id, amount: quote.sourceAmount, fee: settled.platformFee || quote.platformFee },
    settlement: { id: settled.id, status: settled.status, txReference: settled.txReference, simulated: settled.simulated },
    body: await paid.json().catch(() => null),
    spentTotal: spent.total,
  };
}
