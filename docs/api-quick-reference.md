# API Quick Reference

## Merchant CLI

```bash
npm run cli -- init --resolver-url https://offers.example --fiber-rpc-url http://127.0.0.1:8227
docker compose up -d --build
npm run cli -- doctor
npm run cli -- create --description "Checkout" --amount 100000000 --username merchant
npm run cli -- list
npm run cli -- revoke 0x<offer-id> --reason "Retired"
npm run cli -- disable 0x<offer-id> --reason "Out of stock"
npm run cli -- enable 0x<offer-id>
npm run cli -- keys create --name "shop backend" --scope manage
npm run cli -- keys list
npm run cli -- keys revoke key_<id>
```

`revoke` is signed with the offer's own key and is permanent. `disable` needs
only a resolver key with the `manage` scope, and `enable` undoes it. `keys`
needs an admin key such as `RESOLVER_API_KEY`; `keys create` prints the new key
once.

See [Independent Merchant Setup](independent-merchant.md) for the complete
self-hosted workflow and secret ownership model.

## Access

Routes marked **read**, **manage** or **admin** need an operator key with at
least that scope, sent as `Authorization: Bearer …` or `x-api-key`, or an
operator session cookie. Each scope includes the one before it: `read` sees
the merchant's records, `manage` also changes them, and `admin` also manages
keys and sessions. `RESOLVER_API_KEY` is the root key and has the `admin`
scope; named keys are made with `POST /operator/keys`.

Without a valid key these routes answer `401 UNAUTHORIZED`. A valid key whose
scope is too low gets `403 INSUFFICIENT_SCOPE`, with
`details: { "required_scope", "scope" }`. After more than 20 different bad
credentials from one address within a rate-limit window, new credentials from
it get `429 RATE_LIMITED` until the window ends; keys and sessions already seen
working are still served. If the store cannot check a key, the answer is `503 AUTH_UNAVAILABLE`,
and can be retried.

Routes marked **demo** exist only when the resolver runs with
`RESOLVER_DEMO_MODE=true`. Everything else is the payment path and is open.
See [Operator keys and sessions](resolver-api.md#operator-keys-and-sessions)
and [Deployment](deployment.md#what-is-public-and-what-needs-the-key).

The routes a wallet depends on are specified in [Fiber Offers v1](spec-v1.md#7-resolver-api).
What the rest return is described in [Resolver API](resolver-api.md).

## Health And Diagnostics

```text
GET /health
GET /diagnostics                      read
GET /topology                         read
GET /metrics                          read
```

`GET /health` tells anonymous callers only whether the resolver is up
(`ok`, `service`, `invoice_mode`). With any key or session it adds dependency
detail.

`GET /diagnostics` includes resolver health, store counts, Fiber RPC reachability, peer count, enabled channel count, inbound/outbound capacity totals, offline channel counterparties, readiness warnings, and background worker status.

`GET /topology` compares merchant and payer Fiber nodes when `PAYER_FIBER_RPC_URL` is configured. It reports direct-channel readiness, shared counterparties, offline route blockers, fixture recommendations, and next actions.

## Operator Keys And Sessions

```text
GET    /operator/session
POST   /operator/session
DELETE /operator/session              read
DELETE /operator/sessions             admin
GET    /operator/keys                 admin
POST   /operator/keys                 admin
DELETE /operator/keys/:key_id         admin
```

`POST /operator/session` takes `{ "api_key": "..." }`, with `RESOLVER_API_KEY`
or a named key, and answers `204` with a session cookie. The session has that
key's scope and is stored by the resolver; the cookie is `HttpOnly` and
`SameSite=Strict`. A change made with the cookie must come from the resolver's
own pages (`Sec-Fetch-Site: same-origin`, or a matching `Origin`), or it gets
`403 CROSS_SITE_REQUEST`. CLI and backend clients send the key in the bearer
or `x-api-key` header instead. `GET /operator/session` answers
`auth_required`, `authenticated`, `scope`, `key` (`{ id, name }` or `null`),
`public_operator_access` and `demo_mode`. `DELETE /operator/session` ends the
caller's session on the resolver; `DELETE /operator/sessions` ends every
session and answers `{ "ended": n }`.

`POST /operator/keys` takes `{ "name", "scope", "expires_at" }`, with `scope`
one of `read`, `manage`, `admin` and `expires_at` optional, and answers
`201 { key, token }`. The token is shown only in that answer; the resolver
keeps a hash. `GET /operator/keys` answers `{ keys }`, `RESOLVER_API_KEY`
first (`key_env`). `DELETE /operator/keys/:key_id` revokes a key and the
sessions opened with it, on every replica at once.

| Error | When |
| --- | --- |
| `400 INVALID_KEY_NAME` | `name` is not 1 to 64 letters, numbers, spaces, dots, underscores or dashes, starting with a letter or number |
| `400 INVALID_KEY_SCOPE` | `scope` is not `read`, `manage` or `admin` |
| `400 INVALID_KEY_EXPIRY` | `expires_at` is not a date and time in the future |
| `404 KEY_NOT_FOUND` | No key has that ID |
| `409 ENV_KEY_NOT_REVOCABLE` | `key_env`: change `RESOLVER_API_KEY` on every replica instead |
| `409 AUTH_NOT_CONFIGURED` | `RESOLVER_API_KEY` is not set, so no named key can be made |

## Offers

```text
GET  /offers                          read
POST /offers                          manage
GET  /offers/:offer_id
DELETE /offers/:offer_id              signed by the offer's key
POST /offers/:offer_id/disable        manage
POST /offers/:offer_id/enable         manage
POST /demo/offers                     manage, demo
```

`disable` switches an offer off without the offer's key; `enable` switches it
on again. `disable` takes an optional `{ "reason": "..." }` of at most 200
characters (`400 INVALID_REASON`). While an offer is off, invoice requests get
`410 OFFER_DISABLED` and the readiness check fails `offer_state` with the same
code. A revoked offer can be switched neither off nor on
(`409 OFFER_REVOKED`). Offer responses show `disabled: true`; callers with a
key or session also see `operator_disabled`, with when, by which key and why.
See [Switching an offer off](resolver-api.md#switching-an-offer-off).

`GET /offers`, `GET /offers/:offer_id/resolutions`,
`GET /offers/:offer_id/webhook-events` and
`GET /offers/:offer_id/reconciliation.json` return one page at a time:
`?limit=` (1 to 500, default 100), `?order=asc|desc` and `?cursor=` with the
`next_cursor` of the page before. See [Lists](resolver-api.md#lists).

## Payment UX

```text
GET  /pay/:offer_id
GET  /offers/:offer_id/qr.svg?payload=link
GET  /offers/:offer_id/qr.svg?payload=offer
POST /offers/:offer_id/check
POST /offers/:offer_id/invoice
GET  /offers/:offer_id/recurrence-status?approval_id=sub_…
GET  /offers/:offer_id/recurrence-status                      read
```

With `approval_id` the recurrence status is one subscription's, for its payer.
Without it, it is the summary across every subscriber and needs a key with the
`read` scope. Both carry `revoked`, true only after a signed revocation, which
is permanent, and `disabled`, true while the offer cannot be paid, whether it
was revoked or switched off by its merchant.

`POST /offers/:offer_id/check` is the merchant-readiness endpoint. It validates the offer request and merchant invoice source. Before an invoice exists, an unknown payer route is neither a pass nor a failure: `payable` is omitted and the next action is `request_invoice`. After invoice creation, the payer wallet uses its own node for a `send_payment` dry-run. A controlled pair fixture can add topology and route evidence; the resolver runs that check on its payer node only for operators, or for everyone in demo mode.

`POST /offers/:offer_id/invoice` accepts an optional `Idempotency-Key` header (or `idempotency_key` request field). Retrying the same key and payment request returns the original invoice resolution instead of creating a duplicate invoice. Reusing a key for a different amount or asset returns `409 IDEMPOTENCY_KEY_REUSED`.

Readiness responses keep the simple compatibility fields `ready` and `next_action`, and add infrastructure fields:

```json
{
  "ready": true,
  "confidence": "medium",
  "summary": "Request is valid; a fresh Fiber invoice can be created.",
  "checks": [],
  "blockers": [],
  "warnings": [],
  "next_actions": ["Request a fresh invoice from the resolver."],
  "next_action": "request_invoice"
}
```

## Fiber Address

```text
POST /fiber-addresses                 manage
GET  /.well-known/fiberoffer/:username
```

## Resolution Status

```text
GET  /offers/:offer_id/resolutions                            read
GET  /offers/:offer_id/resolutions/:resolution_id
POST /offers/:offer_id/resolutions/:resolution_id/status      manage
POST /offers/:offer_id/resolutions/:resolution_id/sync        manage
POST /offers/:offer_id/resolutions/sync                       manage
```

A single resolution is addressed by its ID, which only the payer who requested
that invoice (and the merchant) holds. Its `invoice` object carries the invoice,
payment hash and expiry, not the raw Fiber RPC exchange.

Setting `invoice_received` or `invoice_paid` by hand with `status` needs the
`admin` scope, unless the invoice is a mock; a `manage` key gets
`403 INSUFFICIENT_SCOPE`. The status history records `source: "manual"`, and a
`source` the caller sends is kept as `details.reported_source`. See
[Resolutions and settlement](resolver-api.md#resolutions-and-settlement).

## Reconciliation

```text
GET /offers/:offer_id/resolutions/:resolution_id/receipt.json
GET /offers/:offer_id/reconciliation.json                     read
GET /offers/:offer_id/reconciliation.csv                      read
```

## Webhooks

```text
GET  /offers/:offer_id/webhooks                               read
POST /offers/:offer_id/webhooks                               manage
PATCH /offers/:offer_id/webhooks/:webhook_id                  manage
DELETE /offers/:offer_id/webhooks/:webhook_id                 manage
POST /offers/:offer_id/webhooks/:webhook_id/test              manage
POST /offers/:offer_id/webhooks/:webhook_id/rotate-secret     manage
GET  /offers/:offer_id/webhook-events                         read
POST /offers/:offer_id/webhook-events/deliver                 manage
POST /offers/:offer_id/webhook-events/:event_id/deliver       manage
```

## SDK Helpers

The SDK is distributed as ESM JavaScript with TypeScript declarations. Wallets and merchant services can import the same package from JavaScript or TypeScript.

React and React Native integrations are available from `@fiber-offers/sdk/react` and `@fiber-offers/sdk/react-native`. Both export `OfferQR` and `RecurringApproval`; the approval action remains disabled unless the signed terms include a visible cycle or spending cap.

```js
import {
  FiberOffersClient,
  FiberPaymentFlowClient,
  FiberPaymentClient,
  FiberTopologyClient,
  analyzePaymentReadiness,
  normalizeFiberPaymentFailure,
  planDirectChannelFixture
} from "@fiber-offers/sdk";

const resolver = new FiberOffersClient({ resolverUrl: "http://localhost:8787" });
const payer = new FiberPaymentClient({ url: "http://127.0.0.1:8229" });
const topology = new FiberTopologyClient({
  merchant: "http://127.0.0.1:8227",
  payer: "http://127.0.0.1:8229"
});

const topologyReport = await topology.inspectPair();
const directFixturePlan = planDirectChannelFixture(topologyReport, {
  fundingAmount: "10000000000",
  merchantPeerAddress: "/ip4/127.0.0.1/tcp/8228/p2p/..."
});

const route = await payer.checkPaymentRoute(invoice, {
  timeoutSeconds: 60,
  maxFeeAmount: 100000,
  diagnostics: topologyReport.diagnostics
});

const failure = normalizeFiberPaymentFailure(fiberRpcError, {
  stage: "dry_run_payment",
  diagnostics: topologyReport.diagnostics
});

const readiness = analyzePaymentReadiness({
  amount: "1200",
  asset: { asset_type: "ckb", symbol: "CKB" },
  topology: topologyReport,
  route_check: route
});

const flow = new FiberPaymentFlowClient({
  resolverClient: resolver,
  paymentClient: payer
});

const prepared = await flow.preparePayment(offerId, {
  amount: "1200",
  asset: { asset_type: "ckb", symbol: "CKB" }
});

// Real payment execution is opt-in.
const paid = await flow.payOffer(
  offerId,
  {
    amount: "1200",
    asset: { asset_type: "ckb", symbol: "CKB" }
  },
  { execute: true }
);
```

`FiberTopologyClient.inspectPair()` reports direct-channel, shared-counterparty, pending-channel, and local fixture readiness before a payment is attempted. `analyzePaymentReadiness()` converts offer validation, topology, amount liquidity, asset visibility, and optional dry-run results into a reusable wallet/app readiness object. `FiberPaymentFlowClient.preparePayment()` runs the wallet flow from offer readiness to fresh invoice to route confidence. `FiberPaymentFlowClient.payOffer()` only sends a real Fiber payment when `execute: true` is explicitly set. `planDirectChannelFixture()` returns guarded direct-channel setup or merchant acceptance steps with Fiber RPC params and equivalent CLI commands. `FiberPaymentClient.checkPaymentRoute()` performs a Fiber `send_payment` dry-run and returns `payable: true` or a normalized `failure`. `normalizeFiberPaymentFailure()` returns the high-level `code`, `summary`, `likely_causes`, and `next_actions` fields while preserving the raw Fiber node error under `fiber_error`.

Given an `apiKey`, `FiberOffersClient` also has the operator calls:
`disableOffer(offer, { reason })` and `enableOffer(offer)` with a `manage` key,
`getOperatorSession()` to see the key's name and scope, and `listApiKeys()`,
`createApiKey({ name, scope, expires_at })`, `revokeApiKey(keyId)` and
`endOperatorSessions()` with an `admin` key.

Runnable integration examples:

```bash
npm run example:wallet
npm run example:merchant
MERCHANT_FIBER_RPC_URL=http://127.0.0.1:8227 PAYER_FIBER_RPC_URL=http://127.0.0.1:8229 npm run example:topology
```

## Common Demo Commands

```bash
npm test
npm run smoke
npm run dev
FIBER_RPC_URL=http://127.0.0.1:8227 npm run fiber:check
FIBER_RPC_URL=http://127.0.0.1:8227 npm run fiber:invoice-check
MERCHANT_FIBER_RPC_URL=http://127.0.0.1:8227 PAYER_FIBER_RPC_URL=http://127.0.0.1:8229 npm run fiber:topology-check
MERCHANT_FIBER_RPC_URL=http://127.0.0.1:8227 PAYER_FIBER_RPC_URL=http://127.0.0.1:8229 npm run fiber:direct-channel-fixture
FIBER_INVOICE=fibt1... PAYER_FIBER_RPC_URL=http://127.0.0.1:8229 npm run fiber:route-check
RESOLVER_URL=http://127.0.0.1:8787 npm run fiber:sync-check
MERCHANT_FIBER_RPC_URL=http://127.0.0.1:8227 PAYER_FIBER_RPC_URL=http://127.0.0.1:8229 npm run fiber:e2e-check
FIBER_E2E_DRY_RUN_ONLY=true FIBER_E2E_TRAMPOLINE_HOPS=<pubkey> MERCHANT_FIBER_RPC_URL=http://127.0.0.1:8227 PAYER_FIBER_RPC_URL=http://127.0.0.1:8229 npm run fiber:e2e-check
```
