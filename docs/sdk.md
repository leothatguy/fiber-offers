# Fiber Offers SDK Guide

This guide documents the public `@fiber-offers/sdk` package for merchant
backends, payer services, wallets, and operational tooling.

## Install

```bash
npm install @fiber-offers/sdk
```

The core SDK is ESM and requires Node.js 22.20 or newer (24.5 or newer on
Node 24). Those releases offer the hybrid post-quantum key exchange
X25519MLKEM768 on every HTTPS connection by default, as current browsers do, so
what a wallet asks a resolver for cannot be recorded now and read later with a
quantum computer.

TypeScript declarations ship with the package; no separate `@types` package is
needed, and they do not depend on the DOM or Node type libraries. The
declarations are checked on every test run against the code and against what
the reference resolver returns.

## What the SDK connects

```text
merchant or payer application
  -> @fiber-offers/sdk
  -> Fiber Offers resolver
  -> merchant Fiber node

payer payment execution
  -> @fiber-offers/sdk
  -> payer Fiber node
  -> Fiber Network
  -> merchant Fiber node
```

The SDK does not host a resolver and does not replace a Fiber node. Merchant
invoice creation needs an online merchant node connected to the resolver.
Payment execution needs an online payer node or compatible wallet adapter.

## Package entry points

| Import | Intended use |
| --- | --- |
| `@fiber-offers/sdk` | Resolver, payment, diagnostics, topology, and recurrence clients |
| `@fiber-offers/sdk/node` | Core SDK plus atomic JSON-file recurrence storage |
| `@fiber-offers/sdk/react` | React `OfferQR` and `RecurringApproval` components |
| `@fiber-offers/sdk/react-native` | React Native QR and recurring approval components |
| `@fiber-offers/sdk/browser` | The core SDK without the Node-only file store, for browsers |

The SDK and `@fiber-offers/protocol` run unchanged in Node.js, in browsers and
in React Native: their cryptography (SHA-256, Ed25519) is pure JavaScript from
the [noble](https://paulmillr.com/noble/) libraries, and they use no Node
module or `Buffer`. Any bundler works without Node polyfills; CI bundles the
browser entry for the browser platform and runs every conformance vector in a
context that has only a browser's globals. Making a key needs
`crypto.getRandomValues`, which browsers and Node have; React Native needs a
polyfill such as `react-native-get-random-values`. Keep lifecycle keys and
operator API keys in trusted backend or wallet environments.

## Resolver client

Public payer operations need only a resolver URL:

```js
import { FiberOffersClient } from "@fiber-offers/sdk";

const resolver = new FiberOffersClient({
  resolverUrl: "https://offers.merchant.example"
});
```

Merchant administration adds a resolver key:

```js
const merchant = new FiberOffersClient({
  resolverUrl: process.env.RESOLVER_PUBLIC_URL,
  apiKey: process.env.RESOLVER_API_KEY
});
```

`apiKey` is either `RESOLVER_API_KEY`, the resolver's root key, or a named key
made with [`createApiKey`](#named-resolver-keys). Every key has a scope: `read`
for the merchant's records, `manage` to change them as well, and `admin` to
manage keys and sessions too. `RESOLVER_API_KEY` has the `admin` scope. Give a
shop backend a `manage` key and accounting a `read` key, and keep
`RESOLVER_API_KEY` for the people who manage keys.

Never embed a resolver key in a browser or mobile application. Payment-page,
offer lookup, Fiber Address discovery, readiness, and invoice-resolution paths
are public by design; inventory mutation and operator paths are protected.

## Create an offer from a merchant Fiber node

The SDK can obtain the merchant `node_id` from `node_info`, generate a lifecycle
key, sign the offer, and register it:

```js
const created = await merchant.createAndRegisterOfferFromNode(
  {
    resolver_url: process.env.RESOLVER_PUBLIC_URL,
    network: "testnet",
    description: "Coffee",
    assets: [{ asset_type: "ckb", symbol: "CKB" }],
    amount_min: "100000000",
    amount_max: "100000000",
    single_use: false
  },
  {
    fiberRpcUrl: "http://127.0.0.1:8227",
    // Only for a node whose RPC requires a Biscuit token.
    fiberRpcToken: process.env.FIBER_RPC_TOKEN,
    // The Fiber Address to register the offer under.
    username: "coffee"
  }
);

console.log(created.offer.offer_id);
console.log(created.registered.payment_link);
console.log(created.registered.fiber_address);
```

The returned `offer_private_key_pem` is lifecycle authority. Store it with mode
`0600`, in a secret manager, or through equivalent protected storage. Do not log
it or send it to the resolver.

For routine merchant operation, the published CLI already implements this
storage and recovery workflow.

### Fallback resolvers

If you run more than one resolver, list the others in the offer so payers can
still reach you when `resolver_url` is down:

```js
{
  resolver_url: "https://offers.merchant.example",
  extensions: {
    fallback_resolvers: ["https://offers-2.merchant.example", "https://pay.other-host.example/fiber"]
  },
  // ...the other terms
}
```

Up to four, in order of preference, each written as `resolver_url` is. They are
signed with the rest of the offer. List only resolvers you run against the same
Fiber node and the same PostgreSQL database as `resolver_url`: each must know
every offer, payment and idempotency key the others know (specification 7.6).
Register the offer once; every resolver reads it from the shared database.
`offerResolverUrls(offer)` returns `resolver_url` followed by the fallbacks.

### Post-quantum signatures

`createOffer` makes a hybrid offer key by default, Ed25519 and ML-DSA-65
([specification 2.9](spec-v1.md#29-post-quantum-key)), and returns the offer's
post-quantum proof as `pq_proof`. Register the two together;
`createAndRegisterOfferFromNode` and `createAndRegisterOffer` do it for you:

```js
const created = await offers.createOffer(input, options);
await offers.registerOffer(created.offer, { username: "coffee", pqProof: created.pq_proof });
```

Pass `postQuantum: false` for a classical offer, also with a `keyPair` you
supply; a classical key makes a classical offer either way. Keep
`offer_private_key_pem`: for a hybrid offer it holds both keys, and revoking
the offer needs both.

`registerOffer` fails with `PQ_PROOF_NOT_KEPT` when the resolver answers
without the proof it was sent. That is a resolver older than hybrid offers: it
takes the offer, which is a valid v1 offer, but drops the proof, and would let
the Ed25519 key alone revoke it. The offer is registered there all the same.
Upgrade the resolver, and every replica and fallback of it, then register the
offer again; or revoke it and make a classical offer.

On the payer's side nothing changes in the calls:

- `getOffer`, `resolveOffer` and `resolveFiberAddress` check a hybrid offer with
  the `pq_proof` the resolver serves beside it.
- The payment flow, given an encoded hybrid offer, fetches its proof from the
  offer's resolvers (with the same failover as invoice requests) before it
  requests an invoice.
- `flow.verifiedOffer(offer)` returns `{ offer, pq_proof }`, checked as a
  payment checks it, for an encoded offer, an offer object or an offer ID.
- The recurring scheduler checks an offer the same way through its payment
  flow, and subscribes to a hybrid offer with a hybrid key when the offer's
  resolvers serve its proof, which shows they accept hybrid subscriptions
  (specification 11.1); a hybrid subscription cannot be acted for with its
  Ed25519 key alone. Otherwise it subscribes with a classical key, which every
  resolver accepts.
- `requirePostQuantum: true`, on `FiberOffersClient`, `FiberPaymentFlowClient`
  or `FiberRecurringPaymentScheduler`, refuses offers that are not hybrid. The
  scheduler follows its payment flow's setting unless given its own.

## Resolve an offer and request an invoice

```js
const { offer, invoice } = await resolver.resolveAndRequestInvoice(
  offerId,
  {
    amount: "100000000",
    asset: { asset_type: "ckb", symbol: "CKB" }
  },
  { idempotencyKey: crypto.randomUUID() }
);

console.log(offer.description);
console.log(invoice.invoice);
```

The same method accepts an encoded `fbroffer1...` offer. The SDK verifies a
scanned encoded offer before trusting its ID.

Use one stable idempotency key for retries of the same logical checkout. Reusing
that key for a different amount or asset is rejected by the resolver.

## Check readiness before creating an invoice

```js
const readiness = await resolver.checkPayment(offerId, {
  amount: "100000000",
  asset: { asset_type: "ckb", symbol: "CKB" }
});

if (!readiness.ready) {
  console.error(readiness.blockers, readiness.next_actions);
}
```

This checks signed terms, resolver state, merchant invoice-source availability,
and known topology information. Before a fresh invoice exists, it cannot prove
the payer's route. Perform a payer-side dry run after invoice creation.

## Pay a Fiber invoice

```js
import { FiberPaymentClient } from "@fiber-offers/sdk";

const payer = new FiberPaymentClient({
  url: "http://127.0.0.1:8229",
  // A Biscuit token, for a node started with rpc.biscuit_public_key. Paying
  // needs write("payments"), read("payments") and read("invoices").
  token: process.env.PAYER_FIBER_RPC_TOKEN
});

const route = await payer.checkPaymentRoute(invoice.invoice, {
  timeoutSeconds: 60,
  maxFeeAmount: "100000"
});

if (!route.payable) {
  console.error(route.failure.code, route.failure.next_actions);
  process.exitCode = 1;
} else {
  const payment = await payer.sendPayment(invoice.invoice, {
    timeoutSeconds: 60,
    maxFeeAmount: "100000"
  });
  console.log(payment.payment_hash);
}
```

Fiber quantities may be decimal strings, numbers, bigints, or already encoded
hex values. The SDK sends the JSON-RPC quantity fields in Fiber's expected hex
format.

## Use the guarded end-to-end flow

`FiberPaymentFlowClient` combines resolver readiness, fresh invoice creation,
route dry-run, normalized failures, and optional execution:

```js
import {
  FiberPaymentClient,
  FiberPaymentFlowClient
} from "@fiber-offers/sdk";

const flow = new FiberPaymentFlowClient({
  resolverClient: resolver,
  paymentClient: new FiberPaymentClient({ url: "http://127.0.0.1:8229" })
});

const prepared = await flow.preparePayment(offerId, {
  amount: "100000000",
  asset: { asset_type: "ckb", symbol: "CKB" }
});

if (prepared.ok) {
  const paid = await flow.payOffer(
    offerId,
    {
      amount: "100000000",
      asset: { asset_type: "ckb", symbol: "CKB" }
    },
    { execute: true, idempotencyKey: crypto.randomUUID() }
  );
  console.log(paid.status, paid.payment_hash);
}
```

Real payment is deliberately opt-in. Calling `payOffer` without `execute: true`
returns `execute_required` instead of sending funds.

`payment_sent` means the payer node accepted the payment, not that it arrived:
Fiber reports it as `Created` or `Inflight` and it can still fail. Pass
`confirm: true` to wait for the outcome:

```js
const paid = await flow.payOffer(offer, request, { execute: true, confirm: true });
// paid.status: "payment_succeeded" | "payment_failed" | "payment_pending"
```

`payment_pending` means it had not settled within `confirmTimeoutMs` (default
60 seconds); call `flow.confirmPayment(paid.payment_hash)` later. A failed
payment moved no funds and can be retried with the same idempotency key.

### When a resolver is down

For an offer that lists fallback resolvers, the flow moves each request to the
offer's next resolver when the one it tried cannot be reached, does not answer
within `timeoutMs`, or answers with a `5xx`. It never moves on after a `4xx`,
which is the resolver's answer to the request itself: every listed resolver
shares the same records and would answer the same way.

- It starts with the resolver the client was configured for, when the offer
  lists it, and otherwise with `resolver_url`. The rest follow in the offer's
  order. Once a resolver has answered, the remaining steps of the payment go to
  it.
- Every request carries the same idempotency key. When you pass none and a
  fallback is possible, the flow makes one. If a resolver issued an invoice and
  its answer was lost, the next resolver returns that same invoice
  (`invoice.idempotent_replay`) instead of a second one.
- The result says which resolver answered (`resolver_url`), which were skipped
  and why (`resolver_failures`: `resolver_url`, `code`, `status`), and the key
  used (`idempotency_key`). Keep the key to retry the same payment later.
- A resolver that timed out may still be issuing the invoice. The next one,
  reading the same records, then answers `409 INVOICE_REQUEST_IN_PROGRESS`.
  The flow waits and asks it again with the same key, by default after 1, 2
  and 4 seconds (`inProgressRetryDelaysMs`), and gets the invoice the first
  one issued.
- When the flow throws, the error carries `idempotency_key`, and once a
  resolver has been skipped, `resolver_failures` too. When every resolver is
  down, the last outage is thrown. Repeat the payment later with
  `idempotencyKey: error.idempotency_key` to pick up an invoice that was issued
  meanwhile rather than hold a second one.

Each resolver gets the full `timeoutMs` (30 seconds by default) before the flow
moves on, so a wallet that wants to fail over quickly should set a shorter one.
Failover needs a resolver client with `forResolver`, which `FiberOffersClient`
has: it builds a client for another resolver with the same `fetch` and timeout,
and never passes the API key to a resolver other than its own.
`isResolverOutage(error)` is the rule the flow uses, for wallets that run their
own.

### What the flow verifies

The resolver is treated as untrusted. Before any funds move, the flow checks:

1. **The offer.** Pass an offer ID, an encoded `fbroffer1…` string, or a signed
   offer object. Its signature is verified, and an ID is checked against the
   contents the resolver returns (the ID is the hash of the contents).
2. **The resolver.** The resolver being contacted must be the `resolver_url`
   signed into the offer or one of its fallback resolvers, otherwise the result
   is `resolver_mismatch` (`RESOLVER_URL_MISMATCH`).
3. **The request.** Amount and asset are checked against the signed terms before
   the resolver is asked for anything.
4. **The invoice.** The payer's own node reads the invoice (`parse_invoice`) and
   the result is compared with the offer: it must pay `offer.node_id`, for the
   requested amount, in the offer's network currency and the requested asset
   (for a token, the invoice's type script must hash to the offer's
   `type_script_hash`), and it must not have expired. A mismatch gives
   `invoice_rejected` with a code such as `INVOICE_PAYEE_MISMATCH`.
5. **The binding.** The invoice's node-signed description must end with a
   commitment naming this offer and the resolution the resolver reported, so a
   genuine invoice for a different order cannot be swapped in
   (`INVOICE_OFFER_MISMATCH`, `INVOICE_RESOLUTION_MISMATCH`,
   `INVOICE_BINDING_MISSING`).

`payOffer` with `execute: true` refuses to send (`invoice_unverified`) when the
invoice could not be verified, for example because the payment client has no
`parseInvoice`. The outcome is on `result.invoice_verification`.

`verifyInvoiceForOffer()` is exported for wallets that run their own flow.
`allowResolverMismatch` and `skipInvoiceVerification` exist for tests and local
setups; do not set them in a wallet. `allowUnboundInvoices` accepts invoices from
a resolver older than 0.2, which did not write the commitment.

## Fiber Address discovery

```js
const discovered = await resolver.resolveFiberAddress(
  "coffee@offers.merchant.example"
);

const { offer, invoice } = await resolver.resolveAndRequestInvoice(
  discovered.encoded_offer,
  {
    amount: "100000000",
    asset: discovered.offer.assets[0]
  }
);
```

A Fiber Address is a wallet/SDK discovery identifier, not a browser URL. The SDK
requests `https://<domain>/.well-known/fiberoffer/<username>` and returns the
signed offer plus its browser payment link.

## Settlement and reconciliation

```js
const { resolutions } = await merchant.getResolutions(offerId);
const synced = await merchant.syncResolution(offerId, resolutionId);
const receipt = await merchant.getReceipt(offerId, resolutionId);
const csv = await merchant.getReconciliationCsv(offerId);
```

`getResolution` and `getReceipt` are addressed by a resolution ID and need no
credentials. The rest list or change the merchant's payments and need a key:
`read` to list them, `manage` to change them.

Lists come a page at a time, 100 items unless you ask otherwise:

```js
// The 20 most recent payments.
const page = await merchant.getResolutions(offerId, { limit: 20, order: "desc" });
// The 20 before those, if there are any.
if (page.next_cursor) {
  await merchant.getResolutions(offerId, { limit: 20, order: "desc", cursor: page.next_cursor });
}
// Or everything, read a page at a time.
const all = await merchant.getAllResolutions(offerId);
```

`listOffers`, `getWebhookEvents` and `getReconciliation` take the same options,
and `listAllOffers` and `getAllWebhookEvents` read to the end. The totals of
`getReconciliation` always cover the whole history; `getReconciliationCsv`
returns every row.

Useful methods include:

- `getResolutions` and `getResolution`;
- `syncResolution` and `syncResolutions`;
- `updateResolutionStatus` for trusted external settlement sources. Saying an
  invoice was received or paid needs the `admin` scope unless the invoice is a
  mock, so a `manage` key cannot set off a signed `invoice.paid` webhook for
  money never received;
- `getReceipt`;
- `getReconciliation` and `getReconciliationCsv`.

## Webhooks

```js
const webhook = await merchant.createWebhook(offerId, {
  url: "https://merchant.example/webhooks/fiber-offers",
  events: ["invoice.created", "invoice.paid"]
});

await merchant.testWebhook(offerId, webhook.id);
```

The events are `invoice.created`, `invoice.received` (the node holds a payment
that has not settled yet), `invoice.paid`, `invoice.expired`, `invoice.failed`
and `invoice.cancelled`. Leave `events` out to receive all six.

The client also supports listing, updating, deleting, testing, rotating secrets,
viewing delivery events, and triggering delivery. Keep returned webhook secrets
in server-side secret storage. See [Resolver API](resolver-api.md#webhooks) for
the delivery format and how to verify its signature.

## Switch an offer off

```js
const off = await merchant.disableOffer(offerId, { reason: "lifecycle key lost" });
console.log(off.disabled, off.operator_disabled);
// true { disabled_at, key_id, key_name, reason }

await merchant.enableOffer(offerId);
```

`disableOffer` stops new invoice requests for the offer until `enableOffer`.
Payers get `410 OFFER_DISABLED`. It needs a key with the `manage` scope and no
signature from the offer's key, so it also stops an offer whose lifecycle key
is lost. `reason` is optional, up to 200 characters.

`revokeOffer` is different: it is signed with the offer's own key and is
permanent. A revoked offer cannot be switched off or on (`409 OFFER_REVOKED`),
while an offer that is switched off can still be revoked.

The resolver records who switched the offer off as `operator_disabled` and
shows that record only to callers with a key. Switching off an offer that is
already off keeps the first record. Invoices issued before the switch stay
payable until they expire.

On an offer, `disabled` is true while it cannot be paid, for either reason;
`revoked_at` is set only by a signed revocation. `getRecurrenceStatus` makes
the same split: `revoked` for a signed revocation only, `disabled` for either.
A wallet should not retry on `OFFER_DISABLED` by itself. Unlike a revocation,
the merchant can lift it.

## Named resolver keys

These calls need a key with the `admin` scope, such as `RESOLVER_API_KEY`:

```js
const admin = new FiberOffersClient({
  resolverUrl: process.env.RESOLVER_PUBLIC_URL,
  apiKey: process.env.RESOLVER_API_KEY
});

const { key, token } = await admin.createApiKey({
  name: "shop backend",
  scope: "manage",
  // Optional.
  expires_at: "2027-06-30T00:00:00Z"
});
// Put `token` in the shop backend's secrets now: it is not shown again.

const { keys } = await admin.listApiKeys();
await admin.revokeApiKey(key.id);
```

- `createApiKey` returns the key's record and its `token`. The token is in
  this answer only: the resolver keeps a hash of it. `name` is 1-64 letters,
  numbers, spaces, dots, underscores or dashes, starting with a letter or
  number. A resolver without `RESOLVER_API_KEY` makes no keys
  (`409 AUTH_NOT_CONFIGURED`).
- `listApiKeys` returns `RESOLVER_API_KEY` first (`id: "key_env"`,
  `from_environment: true`), then every named key, revoked ones too. `usable` is
  false once a key is revoked or expired. No list shows a token.
- `revokeApiKey` stops the key and the sessions opened with it, on every replica
  at the next request. `RESOLVER_API_KEY` cannot be revoked
  (`409 ENV_KEY_NOT_REVOCABLE`): change it on every replica instead.
- `endOperatorSessions` ends every browser session still open and returns
  `{ ended }`.
- `getOperatorSession` needs no scope. It says who the configured key is to the
  resolver: `authenticated`, `scope`, and `key` as `{ id, name }`, or `null`
  without a valid key.

To rotate a key, create a new one with the same name and scope, deploy it where
the old one was used, and revoke the old one once its `last_used_at` stops
moving. It is updated at most once a minute. There is no single rotate call,
because it would cut the old key off before the new one is in place.

The declarations name these shapes `OperatorScope`, `OperatorApiKey`,
`CreateApiKeyInput`, `CreatedApiKey`, `OperatorSessionStatus` and
`OperatorDisabledRecord`.

## Topology and route diagnostics

```js
import { FiberTopologyClient } from "@fiber-offers/sdk";

const topology = new FiberTopologyClient({
  merchant: "http://127.0.0.1:8227",
  payer: "http://127.0.0.1:8229"
});

const report = await topology.inspectPair();
console.log(report.status, report.direct_channel, report.blockers);

const routeReport = await topology.checkInvoiceRoute(invoice.invoice, {
  maxFeeAmount: "100000"
});
```

Topology is evidence, not a guarantee. A final `send_payment` dry run against a
fresh invoice is the authoritative preflight check available to the payer node.

## Payer-owned recurrence

```js
import {
  FiberRecurringPaymentScheduler,
  JsonFileRecurringApprovalStore
} from "@fiber-offers/sdk/node";

const scheduler = new FiberRecurringPaymentScheduler({
  paymentFlow: flow,
  resolverClient: resolver,
  store: new JsonFileRecurringApprovalStore(
    ".fiber-offers/payer-approvals.json"
  ),
  intervalMs: 30000
});

const approval = await scheduler.approve(offerId);
scheduler.start();

// The payer can stop future cycles immediately.
await scheduler.revoke(approval.id);
```

The scheduler enforces signed cycle and spending caps, uses an idempotency key
per cycle, retries without advancing a failed schedule, and stores payer consent
outside the merchant resolver.

Each approval is its own subscription. `approve()` generates a key for it and
stores the key with the approval; every cycle request is signed with that key,
and the resolver counts cycles and caps against `approval.subscription_id`. Two
approvals of the same offer, by the same or different payers, never affect each
other. The key authorizes cycle requests only and controls no funds, but it does
live in the approval store, so keep that store private to the payer.

A cycle counts as paid only once the payer's node confirms the payment. Ask the
resolver where a subscription stands with
`resolver.getRecurrenceStatus(offerId, approval.subscription_id)`.

## React and React Native

```jsx
import { OfferQR, RecurringApproval } from "@fiber-offers/sdk/react";

<OfferQR
  offerId={offer.offer_id}
  resolverUrl={offer.resolver_url}
  payload="link"
/>

<RecurringApproval
  offer={offer}
  approved={approved}
  onApprove={approve}
  onRevoke={revoke}
/>
```

React Native exports components with the same names from
`@fiber-offers/sdk/react-native`. `react` and `react-native` are optional peer
dependencies, so install the one used by your application.

## Failure normalization

```js
import { normalizeFiberPaymentFailure } from "@fiber-offers/sdk";

try {
  await payer.sendPayment(invoice.invoice);
} catch (error) {
  const failure = normalizeFiberPaymentFailure(error, {
    stage: "send_payment"
  });
  console.error(failure.code, failure.summary);
  console.error(failure.likely_causes);
  console.error(failure.next_actions);
}
```

The normalized object preserves the raw node error under `fiber_error` while
adding stable categories for route, liquidity, expiry, timeout, and generic RPC
failures.

## Timeouts and retryable errors

Every network call has a deadline, so a stalled node or resolver cannot hang a
wallet. `FiberRpcClient` (and the clients built on it) aborts after `timeoutMs`,
15 seconds by default. `FiberOffersClient` aborts after its own `timeoutMs`, 30
seconds by default. Pass `0` to disable either.

Errors carry a `retryable` flag that says whether repeating the same call can
succeed:

| Thrown by | `code` | `retryable` |
| --- | --- | --- |
| `FiberRpcClient` | `FIBER_RPC_UNREACHABLE`, `FIBER_RPC_TIMEOUT` | `true` |
| `FiberRpcClient` | the node's JSON-RPC error code (`kind: "rpc"`) | `false` |
| `FiberRpcClient` | `FIBER_RPC_HTTP_ERROR` | `true` for `5xx` and `429`, otherwise `false` |
| `FiberRpcClient` | `FIBER_RPC_INVALID_RESPONSE` | `false` |
| `FiberOffersClient` | `RESOLVER_UNREACHABLE`, `RESOLVER_TIMEOUT` | `true` |
| `FiberOffersClient` | `RESOLVER_INVALID_RESPONSE` | `true` for `5xx`, otherwise `false` |
| `FiberOffersClient` | a resolver error code such as `RECIPIENT_UNAVAILABLE` | as reported by the resolver |

`retryable` says whether the same resolver may succeed later. Whether the
payment flow tries an offer's next resolver is a separate rule, described in
[When a resolver is down](#when-a-resolver-is-down): a timeout, an unreachable
resolver or any `5xx`.

`FiberRpcClient` errors also expose `kind` (`transport`, `timeout`, `http`,
`rpc`, `invalid_response`) and `details.method`.

When a resolver answered, a `FiberOffersClient` error also carries
`request_id`: the resolver's ID for the request, from its `x-request-id`
header. The resolver logs everything it did for the request under that ID, so
show it to the user or keep it in your own logs, and quote it when reporting a
failure to the resolver's operator. After a failover, each entry in
`resolver_failures` carries the ID that resolver gave. The error's shape is
declared as `FiberOffersRequestError`.

## Resolver-client method groups

The payment path needs no credentials. Everything that reads or changes the
merchant's side needs a resolver key (`apiKey` in the client options) whose
scope covers the call. Without a valid key the resolver answers
`401 UNAUTHORIZED`. With too low a scope it answers `403 INSUFFICIENT_SCOPE`,
with `details: { required_scope, scope }`. Each scope covers the one before it:
`admin` covers `manage`, which covers `read`.

| Group | Methods | Key scope |
| --- | --- | --- |
| Offers | `getOffer`, `resolveOffer`, `offerQrUrl` | None |
| Client | `forResolver` (a client for another resolver; calls nothing) | None: the key is not passed on |
| Offers | `revokeOffer` | None: the revocation is signed with the offer's own key |
| Offers | `listOffers`, `listAllOffers` | `read` |
| Offers | `registerOffer`, `disableOffer`, `enableOffer` | `manage` |
| Creation | `createOffer` (signs locally, calls no resolver) | None |
| Creation | `createAndRegisterOffer`, `createAndRegisterOfferFromNode` | `manage` |
| Payment | `checkPayment`, `requestInvoice`, `resolveAndRequestInvoice` | None |
| Fiber Address | `resolveFiberAddress` | None |
| Fiber Address | `bindFiberAddress` | `manage` |
| One payment | `getResolution`, `getReceipt` (addressed by the resolution ID) | None |
| Payment history | `getResolutions`, `getAllResolutions`, `getReconciliation`, `getReconciliationCsv` | `read` |
| Settlement | `syncResolution`, `syncResolutions`, `updateResolutionStatus` | `manage`; `admin` to say a real invoice was received or paid |
| Recurrence | `getRecurrenceStatus(offer, subscriptionId)` | None: the subscription ID is known only to its payer |
| Recurrence | `getRecurrenceStatus(offer)` (summary across subscribers) | `read` |
| Webhooks | `getWebhooks`, `getWebhookEvents`, `getAllWebhookEvents` | `read` |
| Webhooks | `createWebhook`, `updateWebhook`, `deleteWebhook`, `rotateWebhookSecret`, `testWebhook`, `deliverWebhookEvents`, `deliverWebhookEvent` | `manage` |
| Operations | `diagnostics` | `read` |
| Operator | `getOperatorSession` | None: it reports on the configured key |
| Operator | `listApiKeys`, `createApiKey`, `revokeApiKey`, `endOperatorSessions` | `admin` |
| Demo | `demoCreateOffer` | `manage`, and only on a resolver running with `RESOLVER_DEMO_MODE=true` |

## Security checklist

- Keep resolver keys in merchant backends and operator tools only, and give
  each one the lowest scope that does its job.
- Keep Fiber RPC endpoints private or authenticated; never expose an unrestricted
  node RPC directly to the internet.
- Keep offer lifecycle private keys in protected merchant storage.
- Use one idempotency key per logical checkout or recurrence cycle, and reuse it
  at every resolver the offer lists.
- Perform a route dry run before payment when the payer node supports it.
- Display the signed description, asset, amount, recurrence, and caps before
  payer confirmation.
- Treat `execute: true` as a funds-moving operation.

## Related documentation

- [Protocol guide](protocol.md)
- [CLI guide](cli.md)
- [Resolver API quick reference](api-quick-reference.md)
- [Independent merchant setup](independent-merchant.md)
- [Examples](../examples/README.md)
