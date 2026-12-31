# Changelog

All notable changes to the published packages: `@fiber-offers/protocol`,
`@fiber-offers/sdk` and `@fiber-offers/cli`. The resolver and the demo are not
published, but their changes that affect operators are listed too. The format
is defined in [`docs/spec-v1.md`](docs/spec-v1.md); its conformance vectors are
in [`docs/test-vectors/`](docs/test-vectors/README.md).

## 0.2.0

The first release since 0.1.0. It fixes payment, lifecycle and validation
defects found by two audits, makes the format a normative specification with
conformance vectors and a second implementation, and adds post-quantum
cryptography, fallback resolvers and browser support. Everyone on 0.1.0
should upgrade.

### Upgrading from 0.1.0

Read this before upgrading. Each item says who it affects.

**Everyone**

- **Node.js 22.20 or newer, or 24.5 or newer on Node 24** (was 20). These are
  the first releases that offer the hybrid post-quantum key exchange
  X25519MLKEM768 on every HTTPS connection by default.
- **Offers have one canonical form, and verifiers enforce it.** An offer whose
  fields are not exactly what the builder would produce (an uppercase node ID,
  an amount with leading zeros, a resolver URL with a trailing slash, a public
  key PEM with a final line break, `null` for an absent field, unknown
  top-level fields) is refused with `NON_CANONICAL_OFFER` or a field's own code,
  even when its signature is valid. Offers made by 0.2.0 are canonical. An
  offer made by 0.1.0 may not be: see "After an upgrade: offers that no longer
  verify" in [`docs/deployment.md`](docs/deployment.md), and issue a
  replacement.
- **Encoded offers.** `decodeOffer` reads the all-lowercase or the
  all-uppercase form and refuses mixed case. The undocumented base64url
  fallback is gone. A damaged string is `INVALID_OFFER_CHECKSUM`; anything else
  malformed is `INVALID_OFFER_ENCODING` with `details.reason`.
- **Ed25519 verification is strict RFC 8032.** A key of small order is
  refused (under it, one signature verifies every message), as are
  non-canonical encodings.

**Wallets and payers (`@fiber-offers/sdk`)**

- The payment flow verifies the offer, refuses a resolver the offer does not
  name, and checks the invoice as the payer's own node reads it (payee, amount,
  currency, token, expiry, payment hash) and its binding to the order
  (`(fiberoffer:{offer_id}:{resolution_id})` at the end of the description)
  before any funds move. An invoice without the binding is refused unless
  `allowUnboundInvoices` is set.
- **Hybrid offers** (below) are verified with their post-quantum proof, which
  the SDK obtains from the offer's resolvers. Nothing changes in the calls.
- Recurring payments use a payer-held subscription key: the scheduler makes one
  per approval and signs every cycle. Approvals stored by 0.1.0 get a key on
  their next run. For a hybrid offer the key is hybrid too, where the offer's
  resolvers serve its proof.
- `requirePostQuantum: true` on the resolver client, the payment flow or the
  scheduler accepts only hybrid offers. The scheduler follows its payment
  flow's setting unless given its own.
- `base64UrlDecode` returns a `Uint8Array` (it returned a Node `Buffer`) and
  throws `INVALID_BASE64URL` for a character outside the base64url alphabet or
  a length no bytes encode to.
- React Native needs a `crypto.getRandomValues` polyfill, such as
  `react-native-get-random-values`, to make keys.

**Merchants**

- **Single-use offers are used up when paid**, not when an invoice is issued.
  While an unpaid invoice holds one, further requests get
  `409 OFFER_INVOICE_OUTSTANDING`; an invoice that expires, is cancelled or
  fails releases it.
- **Recurring offers are counted per subscription.** Any number of payers can
  subscribe; each cycle request must carry the subscriber's signature
  (`SUBSCRIPTION_PROOF_REQUIRED` otherwise).
- **New offers are hybrid by default** in the SDK's `createOffer` and the CLI's
  `create`: Ed25519 and ML-DSA-65. Register the offer with its `pq_proof`
  (the SDK and the CLI do), and keep the key file: revoking a hybrid offer
  needs both keys. `postQuantum: false` or `--classical` makes a classical
  offer. The protocol's `generateOfferKeyPair()` stays classical unless asked.
- **Register hybrid offers only at an upgraded resolver.** A resolver older than
  0.2.0 takes a hybrid offer but drops its proof, and would let the Ed25519 key
  alone revoke it. `registerOffer` and the CLI then fail with
  `PQ_PROOF_NOT_KEPT`; the offer is registered there without its proof.

**Resolver operators**

- **Private routes need the API key**, including payment history,
  reconciliation, diagnostics and topology. Named keys with scopes (`read`,
  `manage`, `admin`) replace sharing the root key; operators sign in again
  after upgrading.
- **Demo routes are off unless `RESOLVER_DEMO_MODE=true`.**
- **With `NODE_ENV=production` the resolver refuses to start** without its
  settings: `RESOLVER_API_KEY`, `RESOLVER_SECRET_ENCRYPTION_KEY`, an `https`
  `RESOLVER_PUBLIC_URL` and `DATABASE_URL` (or `RESOLVER_ALLOW_JSON_STORE=true`
  for one process on the file store). Client headers are trusted only
  through `RESOLVER_TRUSTED_PROXY_HOPS`.
- **PostgreSQL migrations 002 to 010** must run: `npm run db:migrate` (the
  Compose stack runs them). The JSON file store needs nothing.
- A hybrid offer is registered only with its valid proof, which the resolver
  stores and serves; its revocation needs both keys. **Upgrade every replica and
  fallback resolver before merchants register hybrid offers**: a revocation
  accepted by one is in force at all of them.
- The image runs as an unprivileged user; see "The container user" in the
  deployment guide for a file store kept in a volume.
- The host nginx configuration prefers the X25519MLKEM768 key exchange and needs
  OpenSSL 3.5 or newer on the host.
- `docker-compose.production.yml` runs Fiber 0.10.1, pinned by digest; see
  "Upgrading the Fiber node" in the deployment guide.
- **The resolver and the worker log JSON lines only**, each with `at`, `level`
  and `event`. Errors that were printed as stack traces, and the startup and
  shutdown messages that were plain sentences, are now lines of that form. A
  line per answered request is new; `RESOLVER_ACCESS_LOG=false` turns it off.
  Anything that read the old text output needs updating; see "Logs" in the
  deployment guide.
- Containers' logs are rotated (five files of 10 MB), and the Nginx
  configurations pass a request ID to the resolver; update the host
  configuration to get the same ID in both logs.

### Added

- **Post-quantum cryptography.** Hybrid offer keys (Ed25519 and ML-DSA-65,
  FIPS 204) for offers, revocations and subscriptions, compatible with every
  v1 reader (specification 2.9, 4.5, 11.1, 12); the X25519MLKEM768 key exchange
  for HTTPS.
- **Fallback resolvers.** An offer may name up to four more of the merchant's
  resolvers (`extensions.fallback_resolvers`); the SDK fails over to them on an
  outage, never on a refusal, with the same idempotency key.
- **Browsers and React Native.** The protocol and the SDK run without Node
  modules or polyfills, on the noble libraries.
- **A normative specification** ([`docs/spec-v1.md`](docs/spec-v1.md)) with
  conformance vectors (revision 5) and an independent verifier in Python that
  passes every vector.
- **JSON Schemas and an OpenAPI description** of the objects and the
  wallet-facing routes, tested against the vectors and the running resolver.
- **TypeScript declarations**, checked against the code on every test run.
- Named, scoped operator keys and sign-in sessions; a merchant's switch that
  stops an offer without its key and can be undone.
- Cursor pagination on every list; bounded background passes; webhook retries
  with backoff and a dead-letter state; webhook event retention.
- **Request IDs.** Every resolver response carries `x-request-id`, and every
  log line written for the request carries it as `request_id`. SDK errors
  (`FiberOffersRequestError`), the CLI's failure output and the workspace show
  it, so a failure can be traced to its log lines.
- **Metrics.** `GET /metrics`, for a key with the `read` scope, in the
  Prometheus text format: requests by route and status, the Fiber node's
  invoice latency and failures, dependency health, open invoices with the
  settlement lag, and the webhook backlog with its lag. The deployment guide
  has a scrape configuration and alerting rules to start from.
- **Inbound liquidity.** The resolver measures what the merchant's node can
  receive, per asset. With `FIBER_MIN_INBOUND_CKB` set, it reports
  `LOW_INBOUND_LIQUIDITY` below that minimum, logs the change, and exports
  gauges for an alert. `npm run fiber:inbound-check` lets a timer or a cron
  job alert on it without Prometheus.
- **Encrypted backups.** `scripts/database-backup.sh` backs up the PostgreSQL
  database straight into age, encrypted to a post-quantum key (ML-KEM-768 with
  X25519), and restores a backup in one transaction. The tests and the image
  workflow run the procedure; the deployment guide covers keys, schedules,
  restores and monthly restore drills.

### Fixed

- Invoices are created with the network's real currency, the token's type
  script and an expiry; permanent node errors are no longer reported as `503`.
- A resolver whose node refused its token outright, because the token was
  missing or signed with another key, answered `503 FIBER_NODE_ID_UNAVAILABLE`
  as if the node were briefly down. It now answers `502 FIBER_RPC_UNAUTHORIZED`,
  not retryable, and a node that cannot be reached answers
  `503 RECIPIENT_UNAVAILABLE` on every path, as the specification says.
- The resolver answered `HEAD` with `404` on every route and page, so an uptime
  monitor that uses it took a working resolver for a missing one. `HEAD` now
  gets the status and headers that `GET` gets.
- A Fiber node that needed more than its fixed 10 ms to check a token refused a
  good one, and the resolver reported the node as down or its token as refused.
  `FiberRpcClient` now sends such a call again, up to three times within its
  timeout; the node has not run it. If the node stays that busy, the error is
  `retryable` and the resolver answers `503 RECIPIENT_UNAVAILABLE`.
- A single-use offer could be exhausted by anyone requesting invoices; a
  recurring offer's caps could be spent by anyone.
- The SDK paid invoices it had not checked against the offer.
- The JSON file store is written atomically, and the resolver stops cleanly on
  `SIGTERM`.
- Records made in the same millisecond were listed in random order by the file
  and memory stores.
- Registering a revoked offer again dropped its revocation, and the proof of
  it, in the memory and file stores.
- Many smaller defects; [`docs/remediation-plan.md`](docs/remediation-plan.md)
  lists every finding and its fix.

## 0.1.0

First public release. Superseded by 0.2.0, which fixes the defects listed
there.
