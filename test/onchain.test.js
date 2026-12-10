// The onchain path has to be right for every way a caller can lie about a
// payment: a hash of a reverted transaction, a transfer to someone else, a
// transfer of 0.10 USDC when the price is 1.00, a transaction that is not
// confirmed yet, or a public transfer from last year. Each of those is a test.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, createReceiptStore, verifyPayment, PAY_TO, USDC } from '../src/meter.js';
import { createOnchainVerifier, findTransfer, TRANSFER_TOPIC } from '../src/onchain.js';

const NETWORK = 'eip155:42161';
const PAYEE = '0x58413c1546d3dac727b8f8bfe4b7bb260ae7ab65';
const SENDER = '0x1111111111111111111111111111111111111111';
const OTHER = '0x2222222222222222222222222222222222222222';
const TX = `0x${'ab'.repeat(32)}`;
const HEAD = 1000;

const pad = (addr) => `0x${addr.replace(/^0x/, '').toLowerCase().padStart(64, '0')}`;
const transferLog = ({ token = USDC, from = SENDER, to = PAYEE, amountMicros = 1_000_000n, logIndex = 0 }) => ({
  address: token,
  topics: [TRANSFER_TOPIC, pad(from), pad(to)],
  data: `0x${amountMicros.toString(16).padStart(64, '0')}`,
  logIndex: `0x${logIndex.toString(16)}`,
});

function fakeChain({ receipt, head = HEAD, blockTime, revert = false, logs }) {
  return async (url, method, params) => {
    if (revert) throw new Error('rpc down');
    if (method === 'eth_getTransactionReceipt') return receipt;
    if (method === 'eth_blockNumber') return `0x${head.toString(16)}`;
    if (method === 'eth_getBlockByNumber') return { number: params[0], timestamp: `0x${(blockTime ?? 10_000).toString(16)}` };
    throw new Error(`unexpected ${method}`);
  };
}

const receiptOf = ({ logs = [transferLog({})], block = HEAD - 3, status = '0x1' } = {}) => ({
  status,
  blockNumber: `0x${block.toString(16)}`,
  logs,
});

test('findTransfer returns the token transfer to the payee and ignores everything else', () => {
  const logs = [
    transferLog({ token: OTHER }), // another contract's Transfer
    transferLog({ to: OTHER }), // right token, wrong recipient (a typo'd payee)
    { address: USDC, topics: [TRANSFER_TOPIC, pad(SENDER), pad(PAYEE)], data: '0x', logIndex: '0x3' },
    transferLog({ amountMicros: 2_500_000n, logIndex: 4 }),
  ];
  const hit = findTransfer({ logs, token: USDC, payTo: PAYEE });
  assert.equal(hit.amountMicros, 2_500_000n);
  assert.equal(hit.to, PAYEE);
  assert.equal(hit.logIndex, 4);
});

test('a confirmed USDC transfer to the payee verifies, with the amount read off the chain', async () => {
  const verifier = createOnchainVerifier({ network: NETWORK, call: fakeChain({ receipt: receiptOf({}) }), now: () => 10_060 });
  const verdict = await verifier.verify({ txHash: TX, payee: PAYEE, priceMicros: 1_000_000n });
  assert.equal(verdict.ok, true);
  assert.equal(verdict.receipt.amountMicros, '1000000');
  assert.equal(verdict.receipt.confirmations, 4);
  assert.equal(verdict.receipt.from, SENDER);
});

test('a malformed hash never reaches the chain', async () => {
  let called = false;
  const verifier = createOnchainVerifier({
    network: NETWORK,
    call: async () => { called = true; },
  });
  const verdict = await verifier.verify({ txHash: '0x1234', payee: PAYEE, priceMicros: 1_000_000n });
  assert.deepEqual(verdict, { ok: false, reason: 'bad_tx_hash' });
  assert.equal(called, false);
});

test('an unknown transaction is refused', async () => {
  const verifier = createOnchainVerifier({ network: NETWORK, call: fakeChain({ receipt: null }) });
  const verdict = await verifier.verify({ txHash: TX, payee: PAYEE, priceMicros: 1_000_000n });
  assert.equal(verdict.reason, 'tx_not_found');
});

test('a reverted transaction is refused even when it contains a Transfer log', async () => {
  const verifier = createOnchainVerifier({ network: NETWORK, call: fakeChain({ receipt: receiptOf({ status: '0x0' }) }) });
  const verdict = await verifier.verify({ txHash: TX, payee: PAYEE, priceMicros: 1_000_000n });
  assert.equal(verdict.reason, 'tx_reverted');
});

test('a transaction that is not confirmed enough is refused', async () => {
  const verifier = createOnchainVerifier({ network: NETWORK, call: fakeChain({ receipt: receiptOf({ block: HEAD }) }) });
  const verdict = await verifier.verify({ txHash: TX, payee: PAYEE, priceMicros: 1_000_000n });
  assert.equal(verdict.reason, 'not_enough_confirmations:1/3');
});

test('a transfer to a different address is refused (payee swap)', async () => {
  const verifier = createOnchainVerifier({
    network: NETWORK,
    call: fakeChain({ receipt: receiptOf({ logs: [transferLog({ to: OTHER })] }) }),
  });
  const verdict = await verifier.verify({ txHash: TX, payee: PAYEE, priceMicros: 1_000_000n });
  assert.equal(verdict.reason, 'transfer_not_found');
});

test('a transfer of another token is refused, however large', async () => {
  const verifier = createOnchainVerifier({
    network: NETWORK,
    call: fakeChain({ receipt: receiptOf({ logs: [transferLog({ token: OTHER, amountMicros: 10n ** 18n })] }) }),
  });
  const verdict = await verifier.verify({ txHash: TX, payee: PAYEE, priceMicros: 1_000_000n });
  assert.equal(verdict.reason, 'transfer_not_found');
});

test('underpayment is measured in micro-USDC, not by the caller', async () => {
  const verifier = createOnchainVerifier({
    network: NETWORK,
    call: fakeChain({ receipt: receiptOf({ logs: [transferLog({ amountMicros: 999_999n })] }) }),
  });
  const verdict = await verifier.verify({ txHash: TX, payee: PAYEE, priceMicros: 1_000_000n });
  assert.equal(verdict.reason, 'underpaid:999999');
});

test('an old public transfer cannot be turned into a fresh receipt', async () => {
  const verifier = createOnchainVerifier({
    network: NETWORK,
    call: fakeChain({ receipt: receiptOf({}), blockTime: 1_000 }),
    now: () => 5_000,
    maxAgeSeconds: 900,
  });
  const verdict = await verifier.verify({ txHash: TX, payee: PAYEE, priceMicros: 1_000_000n });
  assert.equal(verdict.reason, 'stale_tx:4000s');
});

test('an unreachable RPC is reported, not mistaken for a payment', async () => {
  const verifier = createOnchainVerifier({ network: NETWORK, call: fakeChain({ revert: true }) });
  const verdict = await verifier.verify({ txHash: TX, payee: PAYEE, priceMicros: 1_000_000n });
  assert.equal(verdict.ok, false);
  assert.match(verdict.reason, /^rpc_unavailable/);
});

test('an unsupported network is refused at construction', () => {
  assert.throws(() => createOnchainVerifier({ network: 'eip155:1' }), /unsupported network/);
});

// ---- end to end through the HTTP meter -------------------------------------

const onchainHeader = (txHash) => Buffer.from(JSON.stringify({ scheme: 'exact-onchain', txHash })).toString('base64');

async function withServer(opts, fn) {
  const server = createServer({ store: createReceiptStore(), ...opts });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    return await fn(base);
  } finally {
    await new Promise((r) => server.close(r));
  }
}

test('the 402 offers both rails and keeps the sandbox terms first', async () => {
  await withServer({}, async (base) => {
    const body = await (await fetch(`${base}/v1/market/BTC`)).json();
    assert.deepEqual(body.accepts.map((a) => a.scheme), ['exact', 'exact-onchain']);
    assert.equal(body.accepts[0].payTo, PAY_TO);
    assert.equal(body.accepts[1].extra.rail, 'onchain');
    assert.equal(body.accepts[1].asset, USDC);
  });
});

test('a real transfer buys one call, and the same hash buys no second one', async () => {
  const verifier = createOnchainVerifier({
    network: NETWORK,
    call: fakeChain({ receipt: receiptOf({ logs: [transferLog({ amountMicros: 1_500_000n })] }) }),
    now: () => 10_060,
  });
  await withServer({ onchain: verifier, payee: PAYEE }, async (base) => {
    const first = await fetch(`${base}/v1/market/BTC`, { headers: { 'x-payment': onchainHeader(TX) } });
    assert.equal(first.status, 200);
    const body = await first.json();
    assert.equal(body.paid.scheme, 'exact-onchain');
    assert.equal(body.paid.txHash, TX);
    assert.equal(body.paid.amount, '1.500000');

    const replay = await fetch(`${base}/v1/market/BTC`, { headers: { 'x-payment': onchainHeader(TX) } });
    assert.equal(replay.status, 402);
    assert.equal((await replay.json()).error, 'receipt_already_spent');

    const otherResource = await fetch(`${base}/v1/market/ETH`, { headers: { 'x-payment': onchainHeader(TX) } });
    assert.equal(otherResource.status, 402);
    assert.equal((await otherResource.json()).error, 'receipt_bound_to_other_resource');
  });
});

test('1.50 USDC buys the 1.00 tier but not the 2.00 tier', async () => {
  const verifier = createOnchainVerifier({
    network: NETWORK,
    call: fakeChain({ receipt: receiptOf({ logs: [transferLog({ amountMicros: 1_500_000n })] }) }),
    now: () => 10_060,
  });
  await withServer({ onchain: verifier, payee: PAYEE }, async (base) => {
    const deep = await fetch(`${base}/v1/deep/BTC`, { headers: { 'x-payment': onchainHeader(TX) } });
    assert.equal(deep.status, 402);
    assert.equal((await deep.json()).error, 'underpaid:1500000');
  });
});

test('an onchain receipt without a verifier configured is refused, never served', async () => {
  await withServer({}, async (base) => {
    const res = await fetch(`${base}/v1/market/BTC`, { headers: { 'x-payment': onchainHeader(TX) } });
    assert.equal(res.status, 402);
    assert.equal((await res.json()).error, 'onchain_not_configured');
  });
});

test('verifyPayment reports a missing tx hash separately from a missing settlement id', async () => {
  const store = createReceiptStore();
  const header = Buffer.from(JSON.stringify({ scheme: 'exact-onchain' })).toString('base64');
  const verdict = await verifyPayment(header, { priceMicros: 1_000_000n, resource: '/v1/market/BTC', store });
  assert.equal(verdict.reason, 'missing_tx_hash');
});
