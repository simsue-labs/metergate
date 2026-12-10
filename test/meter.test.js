import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer, createReceiptStore } from '../src/meter.js';
import { PRICE_USDC, PREMIUM_USDC, PAY_TO, NETWORK, USDC } from '../src/meter.js';

const receiptHeader = (settlementId) => Buffer.from(JSON.stringify({ settlementId })).toString('base64');

async function withServer(opts, fn) {
  const server = createServer(opts);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    return await fn(base);
  } finally {
    await new Promise((r) => server.close(r));
  }
}

const settled = (id, amount = '1.00', status = 'settled') => ({
  settlement: { id, status, sourceAmount: amount, txReference: `0xsim_${id}` },
});

test('an unpaid call gets 402 with machine-readable terms', async () => {
  await withServer({ fetchSettlement: async () => { throw new Error('must not be called'); } }, async (base) => {
    const res = await fetch(`${base}/v1/market/BTC`);
    assert.equal(res.status, 402);
    assert.equal(res.headers.get('www-authenticate'), 'Payment realm="metergate", scheme="exact"');
    const body = await res.json();
    const [term] = body.accepts;
    assert.equal(body.x402Version, 1);
    assert.equal(term.scheme, 'exact');
    assert.equal(term.network, NETWORK);
    assert.equal(term.asset, USDC);
    assert.equal(term.payTo, PAY_TO);
    assert.equal(term.maxAmountRequired, PRICE_USDC);
    assert.equal(term.resource, '/v1/market/BTC');
    assert.ok(term.extra.nonce);
    assert.equal(body.error, undefined);
  });
});

test('a settled receipt buys one call, and the same receipt cannot buy a second', async () => {
  const store = createReceiptStore({ persistPath: null });
  let lookups = 0;
  await withServer({ store, fetchSettlement: async (id) => { lookups += 1; return settled(id); } }, async (base) => {
    const first = await fetch(`${base}/v1/market/BTC`, { headers: { 'x-payment': receiptHeader('stl_1') } });
    assert.equal(first.status, 200);
    const body = await first.json();
    assert.equal(body.paid.settlementId, 'stl_1');
    assert.equal(body.symbol, 'BTC');

    const second = await fetch(`${base}/v1/market/BTC`, { headers: { 'x-payment': receiptHeader('stl_1') } });
    assert.equal(second.status, 402);
    assert.equal((await second.json()).error, 'receipt_already_spent');
  });
  assert.equal(lookups, 1, 'the second call is decided locally, not by asking FurlPay again');
});

test('a receipt is bound to the resource it paid for', async () => {
  const store = createReceiptStore({ persistPath: null });
  await withServer({ store, fetchSettlement: async (id) => settled(id, '2.00') }, async (base) => {
    const ok = await fetch(`${base}/v1/deep/BTC`, { headers: { 'x-payment': receiptHeader('stl_2') } });
    assert.equal(ok.status, 200);
    const replay = await fetch(`${base}/v1/market/BTC`, { headers: { 'x-payment': receiptHeader('stl_2') } });
    assert.equal(replay.status, 402);
    const reason = (await replay.json()).error;
    assert.match(reason, /receipt_bound_to_other_resource|receipt_already_spent/);
  });
});

test('an underpaid or unsettled receipt is refused', async () => {
  const store = createReceiptStore({ persistPath: null });
  const table = { stl_small: settled('stl_small', '0.50'), stl_pending: settled('stl_pending', '1.00', 'pending') };
  await withServer({ store, fetchSettlement: async (id) => table[id] }, async (base) => {
    const under = await fetch(`${base}/v1/market/BTC`, { headers: { 'x-payment': receiptHeader('stl_small') } });
    assert.equal(under.status, 402);
    assert.equal((await under.json()).error, 'underpaid');

    const pending = await fetch(`${base}/v1/market/BTC`, { headers: { 'x-payment': receiptHeader('stl_pending') } });
    assert.equal(pending.status, 402);
    assert.match((await pending.json()).error, /settlement_not_settled/);
  });
  // A refused attempt must not burn the id: it is not marked spent.
  assert.equal(store.wasSpent('stl_small'), false);
});

test('two concurrent requests with the same receipt get exactly one 200', async () => {
  const store = createReceiptStore({ persistPath: null });
  const slow = async (id) => {
    await new Promise((r) => setTimeout(r, 50));
    return settled(id);
  };
  await withServer({ store, fetchSettlement: slow }, async (base) => {
    const both = await Promise.all([
      fetch(`${base}/v1/market/BTC`, { headers: { 'x-payment': receiptHeader('stl_race') } }),
      fetch(`${base}/v1/market/BTC`, { headers: { 'x-payment': receiptHeader('stl_race') } }),
    ]);
    const codes = both.map((r) => r.status).sort();
    assert.deepEqual(codes, [200, 402]);
  });
});

test('a spent receipt stays spent after a process restart when SPENT_STORE is set', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'metergate-'));
  const spentFile = path.join(dir, 'spent.log');
  try {
    const store1 = createReceiptStore({ persistPath: spentFile });
    await withServer({ store: store1, fetchSettlement: async (id) => settled(id) }, async (base) => {
      const res = await fetch(`${base}/v1/market/BTC`, { headers: { 'x-payment': receiptHeader('stl_restart') } });
      assert.equal(res.status, 200);
    });
    // New process, same SPENT_STORE file, empty in-memory map.
    const store2 = createReceiptStore({ persistPath: spentFile });
    await withServer({ store: store2, fetchSettlement: async () => { throw new Error('must not be called'); } }, async (base) => {
      const replay = await fetch(`${base}/v1/market/BTC`, { headers: { 'x-payment': receiptHeader('stl_restart') } });
      assert.equal(replay.status, 402);
      assert.equal((await replay.json()).error, 'receipt_already_spent');
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('malformed payment headers and unknown paths are rejected', async () => {
  const store = createReceiptStore({ persistPath: null });
  await withServer({ store, fetchSettlement: async () => { throw new Error('no'); } }, async (base) => {
    const junk = await fetch(`${base}/v1/market/BTC`, { headers: { 'x-payment': 'not-base64!!' } });
    assert.equal(junk.status, 402);
    assert.equal((await junk.json()).error, 'malformed_payment');

    const noId = await fetch(`${base}/v1/market/BTC`, { headers: { 'x-payment': Buffer.from('{"x":1}').toString('base64') } });
    assert.equal(noId.status, 402);
    assert.equal((await noId.json()).error, 'missing_settlement');

    assert.equal((await fetch(`${base}/v1/market/`)).status, 404);
    assert.equal((await fetch(`${base}/admin`)).status, 404);

    const health = await fetch(`${base}/health`);
    assert.equal(health.status, 200);
    assert.equal((await health.json()).price, PRICE_USDC);
  });
});

test('the premium tier charges its own price', async () => {
  const store = createReceiptStore({ persistPath: null });
  await withServer({ store, fetchSettlement: async (id) => settled(id, '1.50') }, async (base) => {
    const challenge = await (await fetch(`${base}/v1/deep/BTC`)).json();
    assert.equal(challenge.accepts[0].maxAmountRequired, PREMIUM_USDC);
    // 1.50 is below the 2.00 premium price, so the call is refused.
    const res = await fetch(`${base}/v1/deep/BTC`, { headers: { 'x-payment': receiptHeader('stl_prem') } });
    assert.equal(res.status, 402);
    assert.equal((await res.json()).error, 'underpaid');
  });
});
