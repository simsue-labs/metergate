// Spending policy for the paying agent.
// Pure functions, no I/O: everything here can be tested without a network.

export const USDC_DECIMALS = 6;

// 1.00 USDC -> 1000000 micro-units. Integer micro-units remove the float
// comparison that let "1.00" and "0.999999999" disagree at the boundary.
export function toMicros(amount) {
  const s = String(amount ?? '').trim();
  if (!/^\d+(\.\d+)?$/.test(s)) return null;
  const [whole, frac = ''] = s.split('.');
  if (frac.length > USDC_DECIMALS) return null;
  const micros = BigInt(whole) * 10n ** BigInt(USDC_DECIMALS) + BigInt((frac + '0'.repeat(USDC_DECIMALS)).slice(0, USDC_DECIMALS));
  return micros;
}

export function fromMicros(micros) {
  const m = BigInt(micros);
  const whole = m / 10n ** BigInt(USDC_DECIMALS);
  const frac = (m % 10n ** BigInt(USDC_DECIMALS)).toString().padStart(USDC_DECIMALS, '0');
  return `${whole}.${frac}`;
}

export const DEFAULT_POLICY = {
  // Per-call ceiling. The agent refuses any 402 that asks for more.
  maxPerCallUsdc: '1.50',
  // Ceiling for one run, fees included.
  maxTotalUsdc: '5.00',
  // Terms the agent is willing to pay at all. A 402 that asks for another
  // asset, another chain, or a payee that is not on this list is refused
  // before any settlement is created.
  asset: '0xaf88d065e77c8cc2239327c5edb3a432268e5831', // USDC on Arbitrum One
  assetSymbol: 'USDC',
  network: 'eip155:42161', // Arbitrum One
  payeeAllowlist: ['0x58413C1546d3dac727B8f8BFE4B7BB260ae7aB65'],
  scheme: 'exact',
  maxTimeoutSeconds: 300,
  // Fee allowance on top of the price, in bps of the source amount.
  maxFeeBps: 100,
};

const lower = (v) => String(v ?? '').toLowerCase();

// checkTerms() decides, for one 402 challenge, whether the agent may pay.
// Returns { ok: true, amountMicros, feeMicros } or { ok: false, reason }.
// `spentMicros` is what this run has already committed (price + fee).
export function checkTerms(accept, policy = DEFAULT_POLICY, spentMicros = 0n) {
  if (!accept || typeof accept !== 'object') return { ok: false, reason: 'no_accepts' };

  if (policy.scheme && accept.scheme !== policy.scheme) {
    return { ok: false, reason: `scheme_not_allowed:${accept.scheme}` };
  }
  if (policy.network && lower(accept.network) !== lower(policy.network)) {
    return { ok: false, reason: `network_not_allowed:${accept.network}` };
  }
  if (policy.asset && lower(accept.asset) !== lower(policy.asset)) {
    return { ok: false, reason: `asset_not_allowed:${accept.asset}` };
  }
  const allow = (policy.payeeAllowlist || []).map(lower);
  if (allow.length && !allow.includes(lower(accept.payTo))) {
    return { ok: false, reason: `payee_not_allowed:${accept.payTo}` };
  }
  if (Number(accept.maxTimeoutSeconds || 0) > Number(policy.maxTimeoutSeconds)) {
    return { ok: false, reason: `timeout_too_long:${accept.maxTimeoutSeconds}` };
  }

  const amountMicros = toMicros(accept.maxAmountRequired);
  if (amountMicros === null) return { ok: false, reason: `bad_amount:${accept.maxAmountRequired}` };
  if (amountMicros <= 0n) return { ok: false, reason: 'zero_amount' };

  const perCall = toMicros(policy.maxPerCallUsdc);
  if (perCall === null) throw new Error('policy.maxPerCallUsdc is not a USDC amount');
  if (amountMicros > perCall) return { ok: false, reason: `per_call_limit:${policy.maxPerCallUsdc}` };

  const feeMicros = (amountMicros * BigInt(Math.round(Number(policy.maxFeeBps || 0)))) / 10000n;
  const total = toMicros(policy.maxTotalUsdc);
  if (total !== null && BigInt(spentMicros) + amountMicros + feeMicros > total) {
    return { ok: false, reason: `total_limit:${policy.maxTotalUsdc}` };
  }
  return { ok: true, amountMicros, feeMicros };
}

// A tiny ledger so a run can be audited line by line instead of trusting a
// single counter. `committed` is price + fee, which is what actually leaves
// the payer's account.
export function createLedger(policy = DEFAULT_POLICY) {
  const entries = [];
  let spentMicros = 0n; // price + fee, in micro-units
  const committed = () => spentMicros;
  return {
    entries,
    committed,
    canPay(accept) {
      const verdict = checkTerms(accept, policy, committed());
      return verdict;
    },
    record({ resource, amountMicros, feeMicros, settlementId, txReference }) {
      if (typeof amountMicros !== 'bigint' || typeof (feeMicros ?? 0n) !== 'bigint') {
        throw new TypeError('ledger amounts must be BigInt micro-units');
      }
      spentMicros += amountMicros + (feeMicros ?? 0n);
      entries.push({
        at: new Date().toISOString(),
        resource,
        amount: fromMicros(amountMicros),
        fee: fromMicros(feeMicros ?? 0n),
        settlementId,
        txReference,
      });
      return entries[entries.length - 1];
    },
    reset() {
      entries.length = 0;
      spentMicros = 0n;
    },
  };
}
