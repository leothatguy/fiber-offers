# Fiber Offers

[![Protocol](https://img.shields.io/npm/v/%40fiber-offers%2Fprotocol?label=protocol)](https://www.npmjs.com/package/@fiber-offers/protocol)
[![SDK](https://img.shields.io/npm/v/%40fiber-offers%2Fsdk?label=sdk)](https://www.npmjs.com/package/@fiber-offers/sdk)
[![CLI](https://img.shields.io/npm/v/%40fiber-offers%2Fcli?label=cli)](https://www.npmjs.com/package/@fiber-offers/cli)
[![GitHub Release](https://img.shields.io/github/v/release/leothatguy/fiber-offers)](https://github.com/leothatguy/fiber-offers/releases/latest)
[![CI](https://github.com/leothatguy/fiber-offers/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/leothatguy/fiber-offers/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE)

Reusable static payment offers for Fiber Network.

Fiber Offers lets a wallet, merchant, or service publish one signed static offer and resolve it into fresh Fiber invoices on demand. It is infrastructure, not a consumer app: the reusable pieces are the signed offer protocol, resolver API, SDK, Fiber Address lookup, and demo workspace.

## Monorepo Layout

```text
apps/
  cli/           Independent merchant setup and offer lifecycle CLI
  demo/          Browser demo for merchants and payers
  resolver/      Node resolver API and Fiber RPC adapter
packages/
  protocol/      Signed offer encoding, validation, and verification
  sdk/           Client helper for apps, wallets, and tests
docs/
  api-quick-reference.md
  architecture.md
  cli.md
  live-fiber-testing.md
  deployment.md
  protocol.md
  resolver-api.md
  schemas/       JSON Schemas and an OpenAPI description of the wallet-facing routes
  sdk.md
  spec-v1.md
  test-vectors/  Conformance vectors and a second implementation
CONTRIBUTING.md
SECURITY.md
```

The monorepo keeps the protocol, SDK, resolver, CLI, and browser application
versioned and tested together while preserving separate package boundaries.
To contribute, start with [CONTRIBUTING.md](CONTRIBUTING.md).

## Published Packages

Install only the surface needed by your application:

```bash
npm install @fiber-offers/protocol
npm install @fiber-offers/sdk
npm install --global @fiber-offers/cli
```

The resolver and dashboard remain deployment applications in this repository;
they are not published as npm libraries.

Package documentation is available directly on GitHub:

- [Protocol guide](docs/protocol.md)
- [SDK guide](docs/sdk.md)
- [CLI guide](docs/cli.md)
- [Resolver API quick reference](docs/api-quick-reference.md)
- [Independent merchant setup](docs/independent-merchant.md)

What changed in each version is in [CHANGELOG.md](CHANGELOG.md), and how a
version is published is in [Releasing](docs/releasing.md).

## Quick Start

Requires Node.js 22.20 or newer (24.5 or newer on Node 24).

```bash
npm install
npm test
```

There are two ways to run the resolver, and they differ in where invoices come
from. **Mock mode shows the interface and proves nothing about Fiber.** The
live path uses real Fiber nodes on the CKB testnet, and it is the one the
project's claims rest on.

| | Mock invoices | Real Fiber nodes |
| --- | --- | --- |
| Where an invoice comes from | The resolver makes one up. No node is involved and it cannot be paid | A Fiber node mints it; a second node verifies and pays it |
| What you need | Nothing | x86_64 Linux for the bundled node manager, or your own `fnn`. Testnet CKB from the faucet to send payments |
| What it is for | Looking at the interface and the API | Everything you intend to rely on |

### Without a Fiber node (mock invoices)

```bash
npm run smoke
npm run dev:mock
```

Open `http://localhost:8787`. `GET /health` reports `"invoice_mode": "mock"`
for as long as the resolver runs this way.

### With real Fiber nodes (testnet)

```bash
npm run fiber:local -- init     # downloads fnn v0.10.1, checks its SHA-256, creates a merchant and a payer node
npm run fiber:local -- start
npm run fiber:local -- status   # each node's identity, channels and funding address
npm run dev:fiber:pair          # the resolver on the merchant node, with the payer node for route checks
```

Open `http://localhost:8787`. Invoices are now minted by the merchant node,
and that works before either node holds any funds. To send payments, fund both
nodes from the [Nervos faucet](https://faucet.nervos.org), open a channel
between them ([section 7 of the live testing guide](docs/live-fiber-testing.md#7-inspect-payer-to-merchant-topology)),
and run the end-to-end check:

```bash
npm run fiber:e2e-check
```

It starts a resolver against the merchant node and drives it only through the
public SDK with the payer node: thirteen cases, among them a reusable offer
paid twice, a single-use offer, two subscribers on one recurring offer, expiry
on the node, signed revocation, a resolver that substitutes another invoice,
and two replicas racing for one single-use offer. Nothing in it is mocked. The
transcript of the last recorded run, with the commit, the node versions, every
invoice and payment hash and what each node reported, is
[`docs/evidence/live-fiber-run.json`](docs/evidence/live-fiber-run.json). See
[Live Fiber Testing](docs/live-fiber-testing.md) for each step and for what is
not covered yet.

The local nodes keep their keys unencrypted beside them. They are test nodes:
never fund them with mainnet assets.

### What the tests cover

`npm test` runs the unit and integration suite. Most of it uses mock invoices,
because it has to run without a node. It also checks the format against the
[conformance vectors](docs/test-vectors/README.md) and a second implementation
in Python, the published [schemas](docs/schemas/README.md) against the running
resolver, and the TypeScript declarations against the code. Tests that need
PostgreSQL, Redis or Python's `cryptography` package are skipped when those are
missing:

```bash
TEST_DATABASE_URL=postgresql://... TEST_REDIS_URL=redis://... npm test
```

The [CI workflow](.github/workflows/ci.yml) runs the suite on pull requests, on
the oldest and the newest supported Node release, with all of them present, and
fails if any test is skipped. A [second workflow](.github/workflows/docker.yml)
builds the Docker image and uses the whole Compose stack from outside when a
pull request changes what goes into them. Both also run once a week on `main`
and can be started by hand from the Actions tab. The live check above is not
part of either: it needs funded nodes.

`dev:mock`, `dev:fiber:local`, `dev:fiber:pair` and `stack:up` start the
resolver in demo mode (`RESOLVER_DEMO_MODE=true`), which lets the console create
and sign sample offers for you. Plain `npm run dev` and production deployments
leave it off: there you sign offers yourself with the CLI or SDK. See
[Demo mode](docs/deployment.md#demo-mode).

For real payments, run a merchant Fiber node and follow the
[Independent Merchant Setup](docs/independent-merchant.md). The standard runtime
uses live Fiber RPC invoices and automatic settlement/webhook workers; mock mode
is only for isolated evaluation and automated tests.

The offer itself is offline-stable: it can be printed, cached, decoded, and
verified without regeneration. Creating a fresh invoice still requires the
merchant FNN; downtime produces an explicit `503 RECIPIENT_UNAVAILABLE` response.

## How A Customer Pays

Fiber Offers separates stable payment discovery from the one-time Fiber invoice
that moves funds:

```text
payment link, QR, or coffee@offers.example
  -> signed reusable offer
  -> fresh fibt... invoice
  -> payer Fiber node or wallet
  -> merchant Fiber node
```

Use the payment link or its QR code for a browser checkout. A Fiber Address such
as `coffee@offers.example` is a human-readable wallet/SDK lookup, not a web URL;
the payer pastes it into a compatible wallet or payment surface. The wallet
resolves `https://offers.example/.well-known/fiberoffer/coffee`, verifies the
signed offer, and requests a fresh invoice. The returned `fibt...` value is then
paid through the payer's own Fiber node.

The merchant shares the stable address or payment link repeatedly. Customers do
not receive the merchant's resolver keys, database password, encryption key, lifecycle
key, or Fiber RPC credentials. A raw FNN client currently accepts the final
`fibt...` invoice; the Fiber Offers SDK or browser flow performs the preceding
address-to-offer-to-invoice resolution.

Hosted testnet example:

```text
Fiber Address: coffee@fiber-offers.leothatguy.me
Browser link:  https://fiber-offers.leothatguy.me/pay/0x5e76ba68ea260e2db9813fa333d2a81dc2f17cb1bb9e419825db3d329084591d
```

## Independent Merchant Quickstart

Bring an FNN on host loopback, generate private deployment secrets, start the
horizontal resolver, and verify that both sides see the same node. The Compose
stack needs Docker Engine 25 or newer:

```bash
npm install
npm run cli -- init \
  --resolver-url https://offers.merchant.example \
  --fiber-rpc-url http://127.0.0.1:8227
docker compose up -d --build
npm run cli -- doctor
npm run cli -- create \
  --description "Merchant checkout" \
  --amount 100000000 \
  --username merchant
```

The CLI stores offer lifecycle keys under `.fiber-offers/keys` with private file
permissions and never prints them. See
[Independent Merchant Setup](docs/independent-merchant.md) for registration
recovery, revocation, backups, hosted URLs, and SDK separation.

For a horizontally scaled local stack with PostgreSQL, Redis, BullMQ, two API
replicas, and Nginx:

```bash
npm run stack:up   # NODE_ENV=development RESOLVER_DEMO_MODE=true docker compose up --build
```

The bundled Compose defaults are for local use. In production mode the resolver
refuses to start with them; see [Deployment](docs/deployment.md).

Runnable SDK examples are available for wallet, merchant/operator, and topology integration paths:

```bash
npm run example:wallet
npm run example:merchant
RESOLVER_URL=http://127.0.0.1:8787 PAYER_FIBER_RPC_URL=http://127.0.0.1:8229 FIBER_RECURRING_OFFER=0x... npm run example:recurrence
MERCHANT_FIBER_RPC_URL=http://127.0.0.1:8227 PAYER_FIBER_RPC_URL=http://127.0.0.1:8229 npm run example:topology
```

The SDK and protocol packages are plain ESM JavaScript with bundled TypeScript declaration files, so TypeScript apps get typed offers, readiness responses, topology reports, payment-flow results, and Fiber failure objects without requiring a build step in this repo.

## Fiber RPC Mode

Live Fiber RPC is the default. A normal run connects only to the merchant node and starts automatic background settlement workers. The payer uses their own wallet or node; the merchant resolver does not need its URL or credentials.

```bash
FIBER_RPC_URL=http://127.0.0.1:8227 npm run fiber:check
FIBER_RPC_URL=http://127.0.0.1:8227 npm run fiber:invoice-check
FIBER_RPC_URL=http://127.0.0.1:8227 npm run dev
npm run dev:fiber:local
RESOLVER_URL=http://127.0.0.1:8787 npm run fiber:sync-check
MERCHANT_FIBER_RPC_URL=http://127.0.0.1:8227 \
PAYER_FIBER_RPC_URL=http://127.0.0.1:8229 \
npm run fiber:topology-check
MERCHANT_FIBER_RPC_URL=http://127.0.0.1:8227 \
PAYER_FIBER_RPC_URL=http://127.0.0.1:8229 \
npm run fiber:direct-channel-fixture
RESOLVER_URL=http://127.0.0.1:8787 \
MERCHANT_FIBER_RPC_URL=http://127.0.0.1:8227 \
PAYER_FIBER_RPC_URL=http://127.0.0.1:8229 \
npm run fiber:e2e-check
```

`npm run dev:fiber:local` connects only to the local merchant node on `8227`. `npm run dev:fiber:pair` additionally connects the known local payer node on `8229` for controlled route, topology, and end-to-end testing.

Merchant nodes may use any reachable port or private/hosted URL:

```bash
FIBER_RPC_URL=https://fiber-rpc.merchant.example \
FIBER_RPC_TOKEN=<biscuit token limited to what the resolver calls> \
npm run dev
```

See [Fiber RPC Access](docs/deployment.md#fiber-rpc-access) for the token the
resolver needs. It can create and track invoices and cannot send payments or
touch channels.

The node URL and credentials are deployment secrets, not offer fields. A payment link identifies the resolver and offer; it never exposes the merchant RPC endpoint, and the resolver never accepts RPC URLs from browser or invoice requests. One resolver serves one merchant node, by design: hosting several merchants on one resolver is a non-goal, because it would put access to all of their nodes in one operator's hands. See [Architecture](docs/architecture.md#node-ownership-boundary). A merchant can still run several copies of their own resolver on different hosts and list the others in each offer as fallback resolvers, which wallets try when the first is down; see [Fallback resolvers](docs/deployment.md#fallback-resolvers).

`fiber:direct-channel-fixture` is report-only unless `FIBER_FIXTURE_OPEN_DIRECT_CHANNEL=true` is set. The plan can connect the payer, open a direct channel, or accept a merchant-side pending channel when Fiber reports manual acceptance is required.

Optional environment variables:

```text
FIBER_RPC_TOKEN
FIBER_RPC_USERNAME
FIBER_RPC_PASSWORD
MERCHANT_FIBER_RPC_URL
MERCHANT_FIBER_RPC_TOKEN
MERCHANT_FIBER_RPC_USERNAME
MERCHANT_FIBER_RPC_PASSWORD
FIBER_RPC_INVOICE_METHOD=new_invoice
FIBER_RPC_GET_INVOICE_METHOD=get_invoice
FIBER_RPC_PROBE_METHOD=node_info
FIBER_INVOICE_MODE=fiber-rpc
RESOLVER_WORKERS_ENABLED=true
RESOLVER_WORKERS_RUN_ON_START=true
RESOLVER_SETTLEMENT_SYNC_INTERVAL_MS=3000
RESOLVER_WEBHOOK_RETRY_INTERVAL_MS=30000
RESOLVER_WEBHOOK_MAX_ATTEMPTS=8
RESOLVER_WEBHOOK_RETRY_MIN_AGE_MS=30000
RESOLVER_WEBHOOK_RETRY_MAX_DELAY_MS=3600000
RESOLVER_WEBHOOK_EVENT_RETENTION_DAYS=30
RESOLVER_PUBLIC_URL=http://localhost:8787
PORT=8787
```

Background workers are enabled by default for the live runtime. Set `RESOLVER_WORKERS_ENABLED=false` only when an external scheduler owns settlement polling and webhook delivery.

The adapter is isolated in `apps/resolver/src/invoice-adapter.js` so node-version-specific RPC shape changes are contained.

## API Surface

The payment path is open. Routes marked `key` need a resolver key, either
`RESOLVER_API_KEY` or a named key: the `read` scope to read, `manage` to change.
Signing out needs only `read`, and marking a real invoice received or paid by
hand needs `admin`. Routes marked `admin` need a key with the `admin` scope, and
routes marked `demo` exist only with `RESOLVER_DEMO_MODE=true`. See
[What is public and what needs the key](docs/deployment.md#what-is-public-and-what-needs-the-key).

```text
GET  /health
GET  /diagnostics                                               key
GET  /topology                                                  key
GET  /operator/session
POST /operator/session
DELETE /operator/session                                        key
DELETE /operator/sessions                                       admin
GET  /operator/keys                                             admin
POST /operator/keys                                             admin
DELETE /operator/keys/:key_id                                   admin
POST /demo/offers                                               key, demo
GET  /offers                                                    key
POST /offers                                                    key
GET  /offers/:offer_id
DELETE /offers/:offer_id                                        signed by the offer's key
POST /offers/:offer_id/disable                                  key
POST /offers/:offer_id/enable                                   key
GET  /offers/:offer_id/qr.svg?payload=link
GET  /offers/:offer_id/qr.svg?payload=offer
POST /offers/:offer_id/check
POST /offers/:offer_id/invoice
GET  /offers/:offer_id/recurrence-status?approval_id=sub_…
GET  /offers/:offer_id/recurrence-status                        key
GET  /offers/:offer_id/resolutions                              key
GET  /offers/:offer_id/resolutions/:resolution_id
GET  /offers/:offer_id/resolutions/:resolution_id/receipt.json
POST /offers/:offer_id/resolutions/:resolution_id/status        key
POST /offers/:offer_id/resolutions/:resolution_id/sync          key
POST /offers/:offer_id/resolutions/sync                         key
GET  /offers/:offer_id/reconciliation.json                      key
GET  /offers/:offer_id/reconciliation.csv                       key
GET  /offers/:offer_id/webhooks                                 key
POST /offers/:offer_id/webhooks                                 key
PATCH /offers/:offer_id/webhooks/:webhook_id                    key
DELETE /offers/:offer_id/webhooks/:webhook_id                   key
POST /offers/:offer_id/webhooks/:webhook_id/test                key
POST /offers/:offer_id/webhooks/:webhook_id/rotate-secret       key
GET  /offers/:offer_id/webhook-events                           key
POST /offers/:offer_id/webhook-events/deliver                   key
POST /offers/:offer_id/webhook-events/:event_id/deliver         key
POST /fiber-addresses                                           key
GET  /.well-known/fiberoffer/:username
GET  /pay/:offer_id
```

## Current Scope

Working:

- Ed25519 signed static offer format, with hybrid post-quantum keys (Ed25519 and ML-DSA-65) by default in the SDK, the CLI and the demo.
- Post-quantum TLS: the host configuration prefers the hybrid X25519MLKEM768 key exchange, and every supported Node.js release offers it.
- Bech32m offer encoding, lowercase or uppercase, with one encoding per offer.
- Live resolver-to-Fiber-node identity binding through `node_info`.
- Signed offer revocation, and a merchant's switch that stops an offer without its lifecycle key and can be undone.
- Canonical offer IDs.
- Encoded `fbroffer1...` payloads.
- Resolver-hosted offer registration.
- Fiber Address lookup.
- Scannable QR SVGs for payment links and full encoded offers.
- Payment readiness checks with request validation, topology confidence, direct-channel liquidity, and optional invoice dry-runs.
- Payer-side SDK payment flow for offer readiness, fresh invoice creation, route dry-run, and explicit payment execution.
- Node-backed SDK offer creation and scanned encoded-offer resolution.
- React and React Native QR/link and capped recurrence approval components.
- Payer-owned automatic recurrence scheduler with durable browser/Node stores, retry backoff, cap enforcement, and revocation.
- TypeScript declaration files for the protocol and SDK public surfaces.
- Runnable SDK examples for wallet payment flow, merchant/operator reconciliation, and read-only topology readiness.
- Resolver diagnostics with Fiber RPC peer/channel capacity summaries.
- Payer-to-merchant topology reports for direct-channel, shared-counterparty, and fixture readiness.
- Guarded direct-channel fixture planner/opener for deterministic local live settlement.
- Payer-side SDK route preflight through Fiber `send_payment` dry-runs.
- Standalone payer route-check CLI for arbitrary Fiber invoices.
- SDK failure normalization for Fiber route/payment errors.
- Fresh invoice resolution from the same static offer.
- Settlement status tracking for invoice resolutions.
- Live Fiber invoice status sync from `get_invoice`.
- Background Fiber settlement polling, on by default.
- Merchant reconciliation exports and receipt records.
- Webhook subscriptions, signed delivery, retry limits, background delivery worker, and inspectable event outbox.
- Optional AES-256-GCM webhook-secret encryption and production private-target blocking.
- PostgreSQL durable storage with transactional migrations and atomic cross-replica invoice reservations.
- Redis distributed rate limiting and BullMQ settlement/webhook workers.
- A two-replica Docker Compose topology behind Nginx with dependency health checks.
- Independent merchant CLI for secret initialization, node ownership checks, offer creation, registration recovery, listing, signed revocation, switching offers off and on, and named keys.
- Live Fiber invoice creation and status synchronization, with an explicit mock adapter reserved for automated tests.
- Fiber RPC adapter boundary.
- Browser demo and Node SDK.
- Named operator keys with `read`, `manage` and `admin` scopes, stored as hashes, and dashboard sessions stored by the resolver.

Not production-ready yet:

- Production-grade liquidity policy engine.
- Managed production secrets, backups, metrics, TLS, and alerting.

See [docs/spec-v1.md](docs/spec-v1.md) for the specification, [docs/test-vectors](docs/test-vectors/README.md) for
conformance vectors and a second implementation, [docs/schemas](docs/schemas/README.md) for JSON Schemas and an
OpenAPI description, and [docs/resolver-api.md](docs/resolver-api.md) for what the reference resolver offers a
merchant.
See [docs/live-fiber-testing.md](docs/live-fiber-testing.md) for the live Fiber node path.
