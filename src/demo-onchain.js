// Live proof: verify a payment that really happened on Arbitrum One.
//
// No key, no wallet, no funds. The script finds a recent USDC Transfer in the
// last few hundred blocks, treats its recipient as the merchant's deposit
// address, and runs MeterGate against it:
//
//   402 -> the chain says the transfer moved 1.33 USDC to the payee in block
//   ... -> one call is served -> the same transaction hash is refused.
//
// The point is not the amount (the demo borrows someone else's transfer); it is
// that every number the meter acts on — payee, token, amount, confirmations —
// is read from the chain, and that a transaction hash is worth exactly one
// call, the same rule the FurlPay sandbox path enforces.
//
//   node src/demo-onchain.js                 # discover a live transfer
//   TX_HASH=0x... PAYEE=0x... node src/demo-onchain.js   # replay a known one
import { createServer, createReceiptStore } from './meter.js';
import { createOnchainVerifier, ONCHAIN_CHAINS } from './onchain.js';

const NETWORK = process.env.NETWORK || 'eip155:42161';
const CHAIN = ONCHAIN_CHAINS[NETWORK];
const PORT = Number(process.env.PORT || 8790);
const PRICE = process.env.PRICE_USDC || '1.00';
const PREMIUM = process.env.PREMIUM_USDC || '2.00';

const rpc = async (method, params) => {
  const res = await fetch(CHAIN.rpc, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const body = await res.json();
  if (body.error) throw new Error(`${method}: ${body.error.message}`);
  return body.result;
};

// Find a confirmed USDC transfer of at least 1 USDC in the last ~200 blocks.
async function discover() {
  const head = Number(await rpc('eth_blockNumber', []));
  const from = head - 200;
  const logs = await rpc('eth_getLogs', [{
    address: CHAIN.usdc,
    topics: ['0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef'],
    fromBlock: `0x${from.toString(16)}`,
    toBlock: `0x${head.toString(16)}`,
  }]);
  for (const log of logs) {
    const amount = BigInt(log.data);
    // A payment inside [1.00, 2.00) USDC is enough for the 1.00 tier and too
    // little for the 2.00 tier, which is what the two calls below show.
    if (amount < 1_000_000n || amount >= 2_000_000n) continue;
    const receipt = await rpc('eth_getTransactionReceipt', [log.transactionHash]);
    if (!receipt || receipt.status !== '0x1') continue;
    if (head - Number(receipt.blockNumber) < 4) continue; // let it confirm
    return { txHash: log.transactionHash, payee: `0x${log.topics[2].slice(-40)}`, amount: String(amount), head };
  }
  throw new Error('no suitable transfer in the last 200 blocks; pass TX_HASH/PAYEE instead');
}

const pay = (txHash) => ({
  'x-payment': Buffer.from(JSON.stringify({ scheme: 'exact-onchain', txHash })).toString('base64'),
});

async function main() {
  const found = process.env.TX_HASH && process.env.PAYEE
    ? { txHash: process.env.TX_HASH, payee: process.env.PAYEE }
    : await discover();

  console.log(`network  ${NETWORK} (${CHAIN.name}) · rpc ${CHAIN.rpc}`);
  console.log(`tx       ${found.txHash}`);
  console.log(`payee    ${found.payee}   (the recipient of that live transfer)`);
  console.log(`price    ${PRICE} USDC/call, ${PREMIUM} deep · policy: none needed on the server side`);

  const onchain = createOnchainVerifier({ network: NETWORK });
  const server = createServer({
    store: createReceiptStore(),
    onchain,
    payee: found.payee,
    priceUsdc: PRICE,
    premiumUsdc: PREMIUM,
  });
  await new Promise((r) => server.listen(PORT, '127.0.0.1', r));
  const base = `http://127.0.0.1:${PORT}`;

  try {
    const challenge = await (await fetch(`${base}/v1/market/BTC`)).json();
    console.log(`\n402      accepts: ${challenge.accepts.map((a) => `${a.scheme}(${a.maxAmountRequired} ${a.extra?.rail})`).join(', ')}`);

    const deep = await fetch(`${base}/v1/deep/BTC`, { headers: pay(found.txHash) });
    console.log(`DEEP     1.00-tier hash against the ${PREMIUM} tier -> http ${deep.status} ${(await deep.json()).error || ''}`);

    const paid = await fetch(`${base}/v1/market/BTC`, { headers: pay(found.txHash) });
    const body = await paid.json();
    console.log(`PAY      ${found.txHash.slice(0, 12)}… -> http ${paid.status} | ${body.paid?.amount} USDC | ${body.paid?.confirmations} confirmations | scheme ${body.paid?.scheme}`);
    console.log(`DATA     ${JSON.stringify({ symbol: body.symbol, spotUsd: body.spotUsd, riskScore: body.riskScore })}`);

    const replay = await fetch(`${base}/v1/market/BTC`, { headers: pay(found.txHash) });
    console.log(`REPLAY   same hash again -> http ${replay.status} "${(await replay.json()).error}"`);

    const moved = await fetch(`${base}/v1/market/ETH`, { headers: pay(found.txHash) });
    console.log(`RESOURCE same hash on /v1/market/ETH -> http ${moved.status} "${(await moved.json()).error}"`);
    console.log('\nEvery value above came from the chain; nothing was simulated.');
  } finally {
    await new Promise((r) => server.close(r));
  }
}

main().catch((err) => {
  console.error('demo-onchain failed:', err.message);
  process.exitCode = 1;
});
