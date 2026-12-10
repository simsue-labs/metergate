import { test } from 'node:test';
import assert from 'node:assert/strict';
import { toMicros, fromMicros, checkTerms, DEFAULT_POLICY, createLedger } from '../src/policy.js';

const terms = (over = {}) => ({
  scheme: 'exact',
  network: 'eip155:42161',
  asset: '0xaf88d065e77c8cc2239327c5edb3a432268e5831',
  payTo: '0x58413C1546d3dac727B8f8BFE4B7BB260ae7aB65',
  maxAmountRequired: '1.00',
  maxTimeoutSeconds: 120,
  ...over,
});

test('USDC amounts convert to integer micro-units without float drift', () => {
  assert.equal(toMicros('1.00'), 1000000n);
  assert.equal(toMicros('0.0025'), 2500n);
  assert.equal(toMicros('1'), 1000000n);
  assert.equal(toMicros('1.234567'), 1234567n);
  assert.equal(fromMicros(1234567n), '1.234567');
  assert.equal(fromMicros(1000000n), '1.000000');
});

test('amounts with more than 6 decimals or junk are refused, not rounded', () => {
  assert.equal(toMicros('1.0000001'), null);
  assert.equal(toMicros('-1.00'), null);
  assert.equal(toMicros('1,00'), null);
  assert.equal(toMicros(''), null);
  assert.equal(toMicros(undefined), null);
});

test('a challenge inside the mandate is payable', () => {
  const v = checkTerms(terms());
  assert.equal(v.ok, true);
  assert.equal(v.amountMicros, 1000000n);
  assert.equal(v.feeMicros, 10000n); // 100 bps of 1.00
});

test('per-call ceiling blocks a higher price before any settlement happens', () => {
  const v = checkTerms(terms({ maxAmountRequired: '2.00' }));
  assert.equal(v.ok, false);
  assert.match(v.reason, /^per_call_limit/);
});

test('run total counts price plus fee across calls', () => {
  // 1.00 + 1.01 fee-free = 2.01; capital of 5.00 allows four 1.00 calls.
  const policy = { ...DEFAULT_POLICY, maxTotalUsdc: '2.00', maxFeeBps: 0 };
  assert.equal(checkTerms(terms(), policy, 0n).ok, true);
  assert.equal(checkTerms(terms(), policy, 1000000n).ok, true);
  assert.equal(checkTerms(terms(), policy, 2000000n).ok, false);
});

test('a 402 asking for another asset, chain, payee, or scheme is refused', () => {
  assert.match(checkTerms(terms({ asset: '0xdeadbeef00000000000000000000000000000000' })).reason, /^asset_not_allowed/);
  assert.match(checkTerms(terms({ network: 'eip155:8453' })).reason, /^network_not_allowed/);
  assert.match(checkTerms(terms({ payTo: '0x000000000000000000000000000000000000dEaD' })).reason, /^payee_not_allowed/);
  assert.match(checkTerms(terms({ scheme: 'upto' })).reason, /^scheme_not_allowed/);
});

test('an open-ended timeout and a zero or malformed price are refused', () => {
  assert.match(checkTerms(terms({ maxTimeoutSeconds: 3600 })).reason, /^timeout_too_long/);
  assert.equal(checkTerms(terms({ maxAmountRequired: '0' })).reason, 'zero_amount');
  assert.match(checkTerms(terms({ maxAmountRequired: 'free' })).reason, /^bad_amount/);
});

test('the ledger records price and fee separately and totals both', () => {
  const ledger = createLedger();
  ledger.record({ resource: '/v1/market/BTC', amountMicros: 1000000n, feeMicros: 2500n, settlementId: 's1' });
  ledger.record({ resource: '/v1/market/ETH', amountMicros: 1000000n, feeMicros: 2500n, settlementId: 's2' });
  assert.equal(ledger.committed(), 2005000n);
  assert.equal(ledger.entries[0].amount, '1.000000');
  assert.equal(ledger.entries[0].fee, '0.002500');
  // 5.00 ceiling - 2.005 spent leaves room for one more 1.00 call...
  assert.equal(ledger.canPay(terms()).ok, true);
  ledger.record({ resource: '/v1/market/SOL', amountMicros: 1000000n, feeMicros: 2500n, settlementId: 's3' });
  ledger.record({ resource: '/v1/market/DOGE', amountMicros: 1000000n, feeMicros: 2500n, settlementId: 's4' });
  // ...but not two more once fees are counted.
  assert.equal(ledger.canPay(terms()).ok, false);
});
