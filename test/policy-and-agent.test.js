import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { verifyRawSignature512 } from '../src/webhook.js';
import { createPayingAgent, POLICY } from '../src/agent.js';

const SECRET = 'whsec_test_123';

function sign(rawBody, { ts = Math.floor(Date.now() / 1000), secret = SECRET } = {}) {
  const sig = crypto.createHmac('sha512', secret).update(`${ts}.${rawBody}`).digest('hex');
  return { header: `t=${ts},v1=${sig}`, ts, sig };
}

test('a fresh, correctly signed delivery verifies', () => {
  const raw = JSON.stringify({ type: 'settlement.settled', id: 'stl_1' });
  const { header } = sign(raw);
  assert.equal(verifyRawSignature512(raw, header, SECRET), true);
});

test('one changed byte in the body invalidates the signature', () => {
  const raw = JSON.stringify({ type: 'settlement.settled', id: 'stl_1' });
  const { header } = sign(raw);
  const tampered = raw.replace('stl_1', 'stl_2');
  assert.equal(verifyRawSignature512(tampered, header, SECRET), false);
});

test('a correct signature with an old timestamp is refused (replay window)', () => {
  const raw = '{"type":"settlement.settled"}';
  const { header } = sign(raw, { ts: Math.floor(Date.now() / 1000) - 3600 });
  assert.equal(verifyRawSignature512(raw, header, SECRET), false);
  // ...but it verifies when the caller widens the window deliberately.
  assert.equal(verifyRawSignature512(raw, header, SECRET, { maxSkewSeconds: 7200 }), true);
});

test('missing timestamp, missing signature, wrong secret, and junk hex are refused', () => {
  const raw = '{"type":"x"}';
  const { sig } = sign(raw);
  assert.equal(verifyRawSignature512(raw, `v1=${sig}`, SECRET), false);
  assert.equal(verifyRawSignature512(raw, `t=${Math.floor(Date.now() / 1000)}`, SECRET), false);
  assert.equal(verifyRawSignature512(raw, sign(raw, { secret: 'other' }).header, SECRET), false);
  assert.equal(verifyRawSignature512(raw, `t=${Math.floor(Date.now() / 1000)},v1=zzzz`, SECRET), false);
  assert.equal(verifyRawSignature512(raw, '', SECRET), false);
  assert.equal(verifyRawSignature512(raw, 't=1,v1=abc', ''), false);
});

test('the agent refuses an out-of-policy 402 without touching the payment rails', async () => {
  const calls = [];
  const fetchStub = async (url, opts) => {
    calls.push({ url, opts });
    if (!opts || !opts.headers || !opts.headers['x-payment']) {
      return {
        status: 402,
        json: async () => ({
          x402Version: 1,
          accepts: [{
            scheme: 'exact',
            network: 'eip155:42161',
            asset: POLICY.asset,
            payTo: '0x000000000000000000000000000000000000dEaD', // not on the allowlist
            maxAmountRequired: '1.00',
            maxTimeoutSeconds: 120,
            resource: '/v1/market/BTC',
          }],
        }),
      };
    }
    throw new Error('should not reach payment');
  };
  const agent = createPayingAgent({
    deps: {
      fetch: fetchStub,
      createQuote: async () => { throw new Error('quote must not be created'); },
      createSettlement: async () => { throw new Error('settlement must not be created'); },
      simulateDeposit: async () => { throw new Error('deposit must not be simulated'); },
    },
  });
  const result = await agent.buy({ url: 'https://meter.example/v1/market/BTC', customer: { id: 'cus_1' } });
  assert.equal(result.status, 402);
  assert.match(result.blocked, /^payee_not_allowed/);
  assert.equal(calls.length, 1);
  assert.equal(agent.ledger.committed(), 0n);
});

test('an in-policy purchase records price and fee in the ledger', async () => {
  const seen = {};
  const fetchStub = async (url, opts) => {
    if (!opts?.headers?.['x-payment']) {
      return {
        status: 402,
        json: async () => ({
          x402Version: 1,
          accepts: [{
            scheme: 'exact',
            network: POLICY.network,
            asset: POLICY.asset,
            payTo: POLICY.payeeAllowlist[0],
            maxAmountRequired: '1.00',
            maxTimeoutSeconds: 120,
            resource: '/v1/market/BTC',
          }],
        }),
      };
    }
    return { status: 200, json: async () => ({ symbol: 'BTC', paid: true }) };
  };
  const agent = createPayingAgent({
    deps: {
      fetch: fetchStub,
      createQuote: async (p) => { seen.quote = p; return { quote: { id: 'q_1', sourceAmount: p.sourceAmount, platformFee: '0.0025' } }; },
      createSettlement: async (p, idem) => (seen.settlement = { p, idem }, { settlement: { id: 'stl_9' } }),
      simulateDeposit: async () => ({ settlement: { id: 'stl_9', status: 'settled', txReference: '0xsim_9', platformFee: '0.0025' } }),
    },
  });
  const result = await agent.buy({ url: 'https://meter.example/v1/market/BTC', customer: { id: 'cus_1' } });
  assert.equal(result.status, 200);
  assert.equal(result.spentTotal, '1.002500');
  assert.equal(agent.ledger.entries[0].resource, '/v1/market/BTC');
  assert.equal(seen.quote.sourceAsset, 'USDC');
  assert.equal(seen.settlement.p.destinationAddress, POLICY.payeeAllowlist[0]);
});

test('two purchases beyond the run cap are refused before settlement', async () => {
  let quotes = 0;
  const fetchStub = async (url, opts) => {
    if (!opts?.headers?.['x-payment']) {
      return {
        status: 402,
        json: async () => ({
          accepts: [{
            scheme: 'exact', network: POLICY.network, asset: POLICY.asset,
            payTo: POLICY.payeeAllowlist[0], maxAmountRequired: '1.50',
            maxTimeoutSeconds: 120, resource: '/v1/market/BTC',
          }],
        }),
      };
    }
    return { status: 200, json: async () => ({ ok: true }) };
  };
  const agent = createPayingAgent({
    deps: {
      fetch: fetchStub,
      createQuote: async (p) => { quotes += 1; return { quote: { id: `q_${quotes}`, sourceAmount: p.sourceAmount, platformFee: '0' } }; },
      createSettlement: async () => ({ settlement: { id: `stl_${quotes}` } }),
      simulateDeposit: async (id) => ({ settlement: { id, status: 'settled', txReference: `0x${id}`, platformFee: '0' } }),
    },
  });
  // 1.50 x 3 = 4.50 fits in 5.00; the fourth would be 6.00.
  for (let i = 0; i < 3; i += 1) {
    const r = await agent.buy({ url: 'https://meter.example/v1/market/BTC', customer: { id: 'cus_1' } });
    assert.equal(r.status, 200);
  }
  const fourth = await agent.buy({ url: 'https://meter.example/v1/market/BTC', customer: { id: 'cus_1' } });
  assert.equal(fourth.status, 402);
  assert.match(fourth.blocked, /^total_limit/);
  assert.equal(quotes, 3);
});
