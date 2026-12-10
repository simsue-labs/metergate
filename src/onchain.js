// Onchain settlement for MeterGate: prove a payment happened on a real chain,
// not in a sandbox.
//
// The payer sends USDC to the merchant's address and puts just the transaction
// hash in X-PAYMENT. The meter then reads the chain (read-only JSON-RPC, no key,
// no signer) and answers one question: does this transaction contain a USDC
// Transfer of at least the price, to exactly this payee, in a block that is
// final enough to stand behind?
//
// Everything the sandbox path takes on trust, this path derives from evidence:
//   * the amount comes from the token's own Transfer log, not from a field the
//     caller typed;
//   * the payee is compared against the receiving address in that log;
//   * the transaction must be confirmed (default 3 blocks) and fresh;
//   * a transaction hash is one receipt: the caller's store still enforces
//     one receipt -> one resource -> one use, exactly as for a settlement id.
//
// `call` is injectable so the logic can be tested without a network.
// Method signatures here are the minimum an ERC-20 payment check needs.

export const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';

export const ONCHAIN_CHAINS = {
  'eip155:42161': {
    name: 'arbitrum',
    rpc: process.env.ARBITRUM_RPC_URL || 'https://arb1.arbitrum.io/rpc',
    usdc: '0xaf88d065e77c8cc2239327c5edb3a432268e5831',
    decimals: 6,
    defaultConfirmations: 3,
  },
  'eip155:8453': {
    name: 'base',
    rpc: process.env.BASE_RPC_URL || 'https://mainnet.base.org',
    usdc: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913',
    decimals: 6,
    defaultConfirmations: 6,
  },
};

const RE_TX_HASH = /^0x[0-9a-fA-F]{64}$/;

export async function jsonRpc(url, method, params) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  if (!res.ok) throw new Error(`rpc ${method} -> ${res.status}`);
  const body = await res.json();
  if (body.error) throw new Error(`rpc ${method}: ${body.error.message}`);
  return body.result;
}

const hexToBigInt = (h) => BigInt(h ?? '0x0');
const padAddress = (addr) => `0x${String(addr).toLowerCase().replace(/^0x/, '').padStart(64, '0')}`;
const topicAddress = (topic) => `0x${String(topic).slice(-40).toLowerCase()}`;

// A Transfer log of the expected token, to the expected payee, and its amount.
// Returns null when the receipt holds no such transfer.
export function findTransfer({ logs, token, payTo }) {
  const wantToken = String(token).toLowerCase();
  const wantPayee = String(payTo).toLowerCase();
  for (const log of logs || []) {
    if (String(log.address || '').toLowerCase() !== wantToken) continue;
    const topics = log.topics || [];
    if (topics.length < 3) continue;
    if (String(topics[0]).toLowerCase() !== TRANSFER_TOPIC) continue;
    if (topicAddress(topics[2]) !== wantPayee) continue;
    // A real Transfer carries the amount as a 32-byte word. Anything shorter is
    // a different event that happens to share the topic, and is skipped rather
    // than read as zero.
    const data = String(log.data || '');
    if (!/^0x[0-9a-fA-F]{64}$/.test(data)) continue;
    const amountMicros = hexToBigInt(data);
    return {
      from: topicAddress(topics[1]),
      to: wantPayee,
      amountMicros,
      logIndex: Number(log.logIndex),
    };
  }
  return null;
}

// Build a verifier bound to one chain (and optionally an injected transport).
// verify({ txHash, payee, priceMicros }) -> { ok, receipt } | { ok: false, reason }
export function createOnchainVerifier({
  network = 'eip155:42161',
  chains = ONCHAIN_CHAINS,
  call = jsonRpc,
  now = () => Math.floor(Date.now() / 1000),
  maxAgeSeconds = 15 * 60,
} = {}) {
  const chain = chains[network];
  if (!chain) throw new Error(`unsupported network: ${network}`);
  const rpc = (method, params) => call(chain.rpc, method, params);

  return {
    chain,
    network,
    async verify({ txHash, payee, priceMicros, minConfirmations = chain.defaultConfirmations, token = chain.usdc }) {
      if (!RE_TX_HASH.test(String(txHash || ''))) return { ok: false, reason: 'bad_tx_hash' };

      let receipt;
      try {
        receipt = await rpc('eth_getTransactionReceipt', [txHash]);
      } catch (err) {
        return { ok: false, reason: `rpc_unavailable:${err.message}` };
      }
      if (!receipt) return { ok: false, reason: 'tx_not_found' };
      if (receipt.status !== '0x1') return { ok: false, reason: 'tx_reverted' };

      const blockNumber = Number(hexToBigInt(receipt.blockNumber));
      const head = Number(hexToBigInt(await rpc('eth_blockNumber', [])));
      const confirmations = head - blockNumber + 1;
      if (confirmations < minConfirmations) {
        return { ok: false, reason: `not_enough_confirmations:${confirmations}/${minConfirmations}` };
      }

      const transfer = findTransfer({ logs: receipt.logs, token, payTo: payee });
      if (!transfer) return { ok: false, reason: 'transfer_not_found' };
      if (transfer.amountMicros < BigInt(priceMicros)) {
        return { ok: false, reason: `underpaid:${transfer.amountMicros}` };
      }

      // An old transaction is still a valid payment only if the merchant did not
      // already serve it; the caller's receipt store decides that. Freshness here
      // keeps a public transfer from being turned into an indefinitely usable
      // receipt. Block time, not wall time, so a lagging node cannot fake it.
      const block = await rpc('eth_getBlockByNumber', [`0x${blockNumber.toString(16)}`, false]);
      const blockTime = Number(hexToBigInt(block?.timestamp));
      if (blockTime && now() - blockTime > maxAgeSeconds) {
        return { ok: false, reason: `stale_tx:${now() - blockTime}s` };
      }

      return {
        ok: true,
        receipt: {
          txHash,
          network,
          token,
          blockNumber,
          confirmations,
          blockTime,
          from: transfer.from,
          to: transfer.to,
          amountMicros: transfer.amountMicros.toString(),
        },
      };
    },
  };
}
