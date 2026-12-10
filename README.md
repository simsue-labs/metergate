# MeterGate — x402 pay-per-call data, with an agent that pays under a spending policy

MeterGate is a small, runnable reference for the agentic-payments pattern behind x402:

1. an API answers **HTTP 402** with machine-readable payment terms (scheme, network, asset, amount, payee),
2. an **autonomous buyer** reads those terms, checks them against its own **mandate**, and settles through **FurlPay sandbox rails** (quote → idempotent settlement → simulated deposit),
3. the API **verifies the settlement server-side** before releasing data, and **binds each receipt to one resource and one use**,
4. the merchant verifies FurlPay's **HMAC-SHA512 webhook** signature (`${ts}.${rawBody}`).

Everything runs on FurlPay's sandbox (`fp_test_*` keys, `simulated: true`, `0xsim_*` references). No real funds, no wallet key, no KYC step is required to run it.

## Why this exists

Agents that pay per request need two gates that plain API keys do not give:

- **Price discovery that the buyer can refuse.** The 402 body is the contract. If the price is above the agent's per-call or per-run ceiling, the agent must not pay.
- **Receipts that cannot be reused.** A settlement id is worth exactly one call on exactly one resource. Replaying it, or pointing it at a second endpoint, is rejected.

## Flow

```
agent ──GET /v1/market/BTC──────────────▶ meter
      ◀──402 {accepts:[{scheme:exact, network:eip155:42161,
                       maxAmountRequired:"1.00", asset:USDC, payTo:0x5841…}]}
agent (policy: ≤1.50/call, ≤5.00/run) ─▶ FurlPay sandbox
      quote 1.00 USDC (fee 0.0025) → settlement (Idempotency-Key) → simulate-deposit → settled, 0xsim_…
agent ──GET /v1/market/BTC + X-PAYMENT(base64 settlement receipt)──▶ meter
      meter ──GET /api/sandbox/settlements──▶ FurlPay  (status=settled, amount ≥ price)
      ◀──200 {spotUsd, realizedVol24hPct, riskScore, bands, paid:{settlementId, txReference}}
meter ──webhook (HMAC-SHA512)──▶ merchant verify
```

## Run it

```bash
npm install            # no dependencies; Node 20+ only
cp .env.example .env   # then paste a self-serve sandbox key
node src/demo.js
```

Mint a sandbox key in one call if you do not have one:

```bash
curl -s -X POST https://furlpay.com/api/sandbox/keys \
  -H 'content-type: application/json' -d '{"label":"metergate"}' | jq -r '.key'
```

## Verified output (2026-12-10, sandbox)

> Recorded against the real FurlPay sandbox before the week-1 hardening. The run format changed
> with it: `spent` now prints price + fee (`1.002500`) and the agent prints a ledger per call.

```
MeterGate up on :8788 | price 1.00 USDC/call (deep 2.00) | policy 1.50/call, 5.00/run
buyer entity: ent_sbx_ceead4124a935fca2ec41d17 | kyb: approved
PAY BTC: settled | 1.00 USDC | fee 0.0025 | ref 0xsim_07e15fba885fbc70b6ae91a143d3ef56 | tx simulated | spent 1.00
DATA BTC: http 200 {"symbol":"BTC","spotUsd":115941,"riskScore":36,"paid":{"settlementId":"ord_sbx_…"}}
PAY ETH: settled | 1.00 USDC | fee 0.0025 | ref 0xsim_bae2aab09698c4d59dc19162ee0c19a8 | tx simulated | spent 2.00
DATA ETH: http 200 {"symbol":"ETH","spotUsd":122627,"riskScore":37,"paid":{"settlementId":"ord_sbx_…"}}
PAY SOL: settled | 1.00 USDC | fee 0.0025 | ref 0xsim_1b1049cc8b00bacf751d5491971cb89e | tx simulated | spent 3.00
DATA SOL: http 200 {"symbol":"SOL","spotUsd":70537,"riskScore":36,"paid":{"settlementId":"ord_sbx_…"}}
policy check (over-price path): status 402 blocked=per_call_limit:1.50
WEBHOOK furlpay:sandbox:settlement.settled: signature verified | simulated true
```

## Run it with no key at all

```bash
npm run demo:offline
```

This runs the same meter and the same agent against an in-memory FurlPay-shaped rail
(`src/fake-rail.js`), so a reviewer can see the whole loop — pay, serve, refuse a replay,
refuse an over-price call, refuse a rerouted payee — in one command on a clean machine.

```
MeterGate (offline) up on http://127.0.0.1:8789 — price 1.00 USDC/call, deep 2.00, policy 1.50/call, 5.00/run
PAY BTC: http 200 | 1.00 USDC + fee 0.0025 | settled | ref 0xsim_824720a5b366 | run spend 1.002500
REPLAY btc receipt on same resource: http 402 "receipt_already_spent"
POLICY over-price /v1/deep/BTC: http 402 blocked=per_call_limit:1.50
POLICY payee reroute: http 402 blocked=payee_not_allowed:0x…dEaD (no quote or settlement was created)
LEDGER: 2 paid calls, 2005000 micro-USDC committed
```

## Tests

```bash
npm test        # node --test, no network, no keys, no dependencies
```

23 tests run in under a second. They are written against the two properties the project claims,
not against its implementation details:

| Area | What is asserted |
|---|---|
| `test/policy.test.js` | USDC amounts are integer micro-units (no float drift); per-call ceiling, run total including fees, asset, chain, payee allowlist, scheme, timeout, and zero/malformed prices |
| `test/meter.test.js` | 402 body shape; one receipt buys one call; a receipt is bound to its resource; underpaid and unsettled receipts refused; two concurrent requests with one receipt yield exactly one 200; a spent receipt stays spent across a restart when `SPENT_STORE` is set; malformed headers and unknown paths |
| `test/policy-and-agent.test.js` | The agent refuses an out-of-mandate 402 **without creating a quote or settlement**; an in-policy purchase records price and fee in the ledger; a fourth 1.50 call is refused once the 5.00 run cap is reached |
| same file, webhook block | HMAC-SHA512 over `${ts}.${rawBody}` verifies; one changed byte fails; a correctly signed *stale* delivery is refused; missing ts/sig, wrong secret, and non-hex signatures are refused |

CI (`.github/workflows/ci.yml`) runs the suite and the offline demo on Node 20 and 22.

## Files

| Path | Role |
|---|---|
| `src/meter.js` | HTTP server, 402 challenge, server-side settlement verification, bounded receipt store with single-use, resource binding, restart persistence, and an in-flight reservation |
| `src/policy.js` | Pure spending policy: micro-unit parsing, mandate checks (scheme, chain, asset, payee, per-call, run total with fees), run ledger |
| `src/agent.js` | `createPayingAgent()`: 402 → mandate check → quote → settlement → retry, with a per-agent ledger |
| `src/furlpay.js` | Sandbox client (keys, customers, KYB simulation, quotes, idempotent settlements, webhooks) |
| `src/webhook.js` | Constant-time HMAC-SHA512 verification of `${ts}.${rawBody}` with a freshness window |
| `src/fake-rail.js` | In-memory rail used by `demo:offline` and the tests |
| `src/demo.js` | End-to-end run against the real sandbox: 3 paid calls + 1 policy refusal + webhook check |
| `src/demo-offline.js` | Same walk-through with no key and no network |

## Threat model — what the two gates actually stop

A 402 is an **untrusted quote from a server the agent has never met**, and a settlement id is a
**bearer token** that anyone who sees it could replay. Each side therefore enforces its own rule:

| Attack | Where it is stopped | Test |
|---|---|---|
| Price above mandate | buyer: `per_call_limit` / `total_limit` (fee included) | `policy.test.js`, `policy-and-agent.test.js` |
| Wrong asset or chain (pay in a token we do not hold, on a chain we did not approve) | buyer: `asset_not_allowed` / `network_not_allowed` | `policy.test.js` |
| Payee swap — a compromised or hostile 402 pointing at another address | buyer: `payee_not_allowed`, checked **before** a quote exists | `policy.test.js`, `policy-and-agent.test.js`, `demo-offline` |
| Settlement id replay, sequentially | meter: `receipt_already_spent`, decided locally | `meter.test.js` |
| Settlement id replay, concurrently | meter: `receipt_in_flight` reservation | `meter.test.js` |
| One receipt, two resources | meter: `receipt_bound_to_other_resource` | `meter.test.js` |
| Replay after a process restart | meter: `SPENT_STORE` append-only id log | `meter.test.js` |
| Underpayment (settled for less than the price) | meter: integer micro-unit comparison | `meter.test.js` |
| Replayed webhook delivery | verifier: timestamp freshness window | `policy-and-agent.test.js` |
| Forged webhook body | verifier: constant-time HMAC-SHA512 | `policy-and-agent.test.js` |

**Residual limits, stated rather than hidden:**

- `SPENT_STORE` is a local append-only file, so replay protection after restart holds for one
  host. Multiple replicas need a shared store (Redis/Postgres) behind the same interface.
- Only the first `accepts[]` entry is considered; multi-asset negotiation is deliberately out of scope.
- The price list is static configuration; dynamic pricing would need the same integer path.
- The settlement lookup lists settlements and matches by id; a paginated production endpoint
  should expose `GET /settlements/:id`.

## Notes and limits

- FurlPay's sandbox quotes refuse amounts whose value sits below network/spread/platform fees; 1.00 USDC is the smallest quote this project used.
- `/deep/:symbol` is priced at 2.00 USDC so the policy ceiling has something real to refuse.
- The data payload is deterministic and illustrative; the deliverable here is the payment meter, not a price feed.
- Production settlement on FurlPay is gated behind a production facilitator signer; swapping the sandbox client for the live one is a config change, not an architecture change.

MIT licensed.
