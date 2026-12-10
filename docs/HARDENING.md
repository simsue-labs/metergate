# Week 1 hardening — what changed and why

Sprint: Colosseum Eternal, 2026-12-10 → 2027-01-07. This note is the engineering log for the
first week: the submission worked end to end against the FurlPay sandbox, but three things were
only *demonstrated*, not *enforced*. Each is now enforced and covered by a test.

## 1. The buyer trusted the quote it was given

Before: the agent read `accepts[0].maxAmountRequired`, checked it against 1.50/5.00, and paid
`accepts[0].payTo`. A hostile or compromised 402 could keep the price at 1.00 and simply name
another address, another chain, or another asset — the mandate would pass and the money would go
somewhere the mandate never approved.

Now: `src/policy.js` validates the whole term before a quote exists — `scheme`, `network`,
`asset` (USDC on Arbitrum One only), `payTo` against an explicit allowlist, `maxTimeoutSeconds`,
and the amount as integer micro-units. `createPayingAgent()` builds the quote with the mandate's
asset and chains, never with values echoed from the server.

Test: `policy-and-agent.test.js` "the agent refuses an out-of-policy 402 without touching the
payment rails" — the quote/settlement/deposit stubs throw if reached.

## 2. Replay protection was a single in-memory `Map`

Before: a settlement id was marked `used` in a `Map`. Three gaps followed from that:

- two concurrent requests with the same header could both read "not used" and both get a 200;
- a process restart emptied the map, so a spent receipt verified again through FurlPay;
- the map grew without bound, and the amount check used a float with a `1e-9` epsilon.

Now: `createReceiptStore()` has three states (`absent → in_flight → used`), an optional
append-only `SPENT_STORE` file that survives a restart, a TTL sweep and a size cap, and it binds
each id to the resource and the amount it was verified for. Prices compare as BigInt micro-units.

Test: `meter.test.js` covers sequential replay, concurrent replay, cross-resource replay,
underpayment, restart replay, and a refused attempt not burning the id.

## 3. Webhook verification ignored time

Before: the HMAC was correct, so a delivery captured today verified forever.

Now: `verifyRawSignature512()` requires `t` and refuses a signature older or newer than the
window (default 300 s), accepts seconds or milliseconds, rejects non-hex signatures, and still
compares in constant time.

## 4. A reviewer can now run everything without a key

`npm run demo:offline` runs the same meter and agent against an in-memory FurlPay-shaped rail
(`src/fake-rail.js`): two paid calls, one replay refused, one over-price call refused, one payee
reroute refused — no sandbox key, no network, no funds. `npm test` runs 23 tests with no
dependencies, and CI runs both on Node 20 and 22.

## What is deliberately still missing

- Multi-asset negotiation (only `accepts[0]` is considered).
- A shared receipt store for multi-replica deployment; the file-backed store is single-host.
- Dynamic pricing; the price list is static configuration.
