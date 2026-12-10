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

## Files

| Path | Role |
|---|---|
| `src/meter.js` | HTTP server, 402 challenge, server-side settlement verification, receipt binding (one resource, one use) |
| `src/agent.js` | Spending mandate (`maxPerCall`, `maxTotal`), 402 → quote → settlement → retry |
| `src/furlpay.js` | Sandbox client (keys, customers, KYB simulation, quotes, idempotent settlements, webhooks) |
| `src/webhook.js` | Constant-time HMAC-SHA512 verification of `${ts}.${rawBody}` |
| `src/demo.js` | End-to-end run: 3 paid calls + 1 policy refusal + webhook check |

## Notes and limits

- FurlPay's sandbox quotes refuse amounts whose value sits below network/spread/platform fees; 1.00 USDC is the smallest quote this project used.
- `/deep/:symbol` is priced at 2.00 USDC so the policy ceiling has something real to refuse.
- The data payload is deterministic and illustrative; the deliverable here is the payment meter, not a price feed.
- Production settlement on FurlPay is gated behind a production facilitator signer; swapping the sandbox client for the live one is a config change, not an architecture change.

MIT licensed.
