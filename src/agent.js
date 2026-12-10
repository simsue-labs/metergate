// PayAgent — a spending-policy-limited buyer.
// It discovers the price from the 402 challenge, checks it against its own
// mandate, settles through FurlPay sandbox rails, and retries with the receipt.
//
// The policy check is the product: a 402 is an untrusted quote from a server
// we have never met, so the agent refuses it when the scheme, chain, asset,
// payee, amount, timeout, or run total is outside the mandate.
import crypto from 'node:crypto';
import { createCustomer, simulateKyb, createQuote, createSettlement, simulateDeposit } from './furlpay.js';
import { DEFAULT_POLICY, createLedger, toMicros, fromMicros } from './policy.js';

export const POLICY = {
  maxPerCallUsdc: '1.50', // USDC
  maxTotalUsdc: '5.00', // USDC for this run, fees included
  asset: '0xaf88d065e77c8cc2239327c5edb3a432268e5831', // USDC on Arbitrum One
  assetSymbol: 'USDC',
  network: 'eip155:42161',
  scheme: 'exact',
  payeeAllowlist: ['0x58413C1546d3dac727B8f8BFE4B7BB260ae7aB65'],
  maxTimeoutSeconds: 300,
  maxFeeBps: 100,
};

export async function ensureBuyer({ legalName, email, country }) {
  const created = await createCustomer({ type: 'business', legalName, email, country });
  const customer = created.customer || created.data || created;
  try { await simulateKyb(String(customer.id), 'approved'); } catch { /* already approved */ }
  return customer;
}

// A ledger per agent instance, so two agents in one process do not share a
// spending cap by accident.
export function createPayingAgent({ policy = DEFAULT_POLICY, deps = {} } = {}) {
  const api = {
    createQuote, createSettlement, simulateDeposit,
    fetch: globalThis.fetch,
    ...deps,
  };
  const ledger = createLedger(policy);

  async function buy({ url, customer, payTo, headers } = {}) {
    const first = await api.fetch(url, { headers });
    if (first.status !== 402) {
      return { status: first.status, skipped: true, body: await first.json().catch(() => null) };
    }
    const terms = await first.json();
    const accept = terms.accepts?.[0];
    const verdict = ledger.canPay(accept); // includes per-call, run total, payee, chain, asset
    if (!verdict.ok) return { status: 402, blocked: verdict.reason, terms };

    // The quote uses the mandate's asset and chains, never the server's claim.
    const quote = (await api.createQuote({
      sourceAmount: accept.maxAmountRequired,
      sourceAsset: policy.assetSymbol,
      destinationAsset: policy.assetSymbol,
      sourceChain: 'arbitrum',
      destinationChain: 'arbitrum',
      platformFeeBps: 25,
    })).quote;

    const idem = crypto.randomUUID();
    const settlement = (await api.createSettlement({
      quoteId: String(quote.id),
      customerId: String(customer.id),
      destinationAddress: payTo || accept.payTo,
    }, idem)).settlement;

    const settled = (await api.simulateDeposit(String(settlement.id), false)).settlement;

    const feeMicros = toMicros(settled.platformFee ?? quote.platformFee ?? '0') ?? 0n;
    ledger.record({
      resource: terms.accepts?.[0]?.resource || url,
      amountMicros: verdict.amountMicros,
      feeMicros,
      settlementId: settled.id,
      txReference: settled.txReference,
    });

    const receipt = Buffer.from(JSON.stringify({ settlementId: settled.id, txReference: settled.txReference, amount: accept.maxAmountRequired })).toString('base64');
    const paid = await api.fetch(url, { headers: { ...(headers || {}), 'x-payment': receipt } });
    return {
      status: paid.status,
      quote: { id: quote.id, amount: quote.sourceAmount, fee: settled.platformFee || quote.platformFee },
      settlement: { id: settled.id, status: settled.status, txReference: settled.txReference, simulated: settled.simulated },
      body: await paid.json().catch(() => null),
      spentTotal: fromMicros(ledger.committed()),
      ledger: ledger.entries.slice(),
    };
  }

  return { buy, ledger, policy };
}

// Backwards-compatible one-shot helper used by demo.js.
const defaultAgent = createPayingAgent();
export const buy = (args) => defaultAgent.buy(args);
export const spent = () => fromMicros(defaultAgent.ledger.committed());
