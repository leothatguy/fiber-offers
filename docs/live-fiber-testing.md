# Live Fiber Testing

The resolver runs in live Fiber RPC mode by default. A normal local run targets only the merchant node on `8227` and starts automatic settlement workers. The payer node on `8229` is an optional controlled fixture for the route and E2E sections below.

## 0. Run Local Fiber Nodes

`scripts/local-fiber.js` runs real Fiber nodes on this machine without Docker. It
downloads an official `fnn` release, checks it against the SHA-256 GitHub
publishes, and manages a merchant node and a payer node on the CKB testnet.

```bash
npm run fiber:local -- init      # download, verify, create both nodes
npm run fiber:local -- start
npm run fiber:local -- status    # identity, peers, channels, peer address, funding address
npm run fiber:local -- fund      # claim testnet CKB from the Nervos faucet if below 2,000 CKB
npm run fiber:local -- channel   # connect payer to merchant, open direct CKB channel, wait ready
npm run fiber:local -- mint-udt  # mint standard CKB testnet xUDT (TESTUDT) to payer and whitelist on both nodes
npm run fiber:local -- channel --udt TESTUDT # open direct TESTUDT channel from payer to merchant, wait ready
npm run fiber:local -- setup     # init + start + fund + channel in one command
npm run fiber:local -- stop
```

For UDT testing, `mint-udt` uses the standard CKB testnet xUDT script
(`code_hash: 0x25c29dc317811a6f6f3985a7a9ebc4838bd388d19d0feeecf0bcd60f6c0975bb`,
`hash_type: "type"`), not Stable++'s custom `RUSD` contract
(`0x1142755a044bf2ee358cba9f2da187ce928c91cd4dc8692ded0337efa677d21a`). It
persists an ephemeral funded issuer key in `.fiber-offers/local-fiber/udt-issuer.json`
(gitignored, mode `0600`), mints `TESTUDT` to the payer node, and appends
`TESTUDT` to `udt_cfg_infos` in both local `config.yml` files. Restart the
nodes after whitelisting if they were already running, then open the direct
channel with `npm run fiber:local -- channel --udt TESTUDT`. If `open_channel`
triggers a slow `CkbChainActor` funding call and the first `node_info` poll
times out, re-run `npm run fiber:local -- status` to confirm the channel
reached `ChannelReady`.

| Node | RPC | P2P |
| --- | --- | --- |
| `merchant` | `http://127.0.0.1:8227` | `127.0.0.1:8228` |
| `payer` | `http://127.0.0.1:8229` | `127.0.0.1:8230` |

These are the ports the rest of this guide and `npm run dev:fiber:pair` expect.
Both nodes listen on loopback only and do not announce an address. Their data,
keys and logs live in `.fiber-offers/local-fiber`, which git ignores. The keys
and their passwords are generated on this machine and stored unencrypted beside
the nodes, so treat them as test nodes and never fund them with mainnet assets.

Without funds the nodes already answer everything the resolver needs to mint
and read invoices (`node_info`, `new_invoice`, `parse_invoice`, `get_invoice`,
`cancel_invoice`). Run `npm run fiber:compat-check` to verify the RPC contracts
against any unfunded node: seven about the calls themselves, and one about who
may make them ([a node that asks for a token](#a-node-that-asks-for-a-token)).
`.github/workflows/fiber-compatibility.yml` runs this check weekly against the
latest upstream Fiber release.
To send a real payment, the payer needs a channel to the merchant: run
`npm run fiber:local -- fund` (or send testnet CKB from the
[Nervos faucet](https://faucet.nervos.org) to each node's `funding_address`
from `status`), then run `npm run fiber:local -- channel` (or follow section 7).

To check another Fiber version side by side, add a node on its own ports:

```bash
npm run fiber:local -- add merchant-09 --version v0.9.1 --rpc-port 8327 --p2p-port 8328
```

Pinned releases: `v0.10.1` (default) and `v0.9.1`, x86_64 Linux. On another
platform, install `fnn` yourself and point `FIBER_RPC_URL` at it.

### A node that asks for a token

A production node checks every RPC call against a Biscuit token
([Fiber RPC Access](deployment.md#fiber-rpc-access)); the two local nodes do
not. `scripts/guarded-fiber-node.js` starts a third node that does, so the
token the guide gives a resolver can be tried against a real node:

```bash
npm run fiber:guarded -- install   # once: the official Biscuit CLI, checked by SHA-256
npm run fiber:guarded -- start     # runs until Ctrl-C
```

`start` prints the node's RPC address and a token holding exactly the guide's
five permissions, ready for `FIBER_RPC_URL` and `FIBER_RPC_TOKEN`. The node is
new each time: a fresh CKB key with no funds, no channels, a fresh Biscuit key
pair, and two free loopback ports. It runs from a temporary directory that is
removed when it stops. It uses the Fiber release `fiber:local` installed, and
signs tokens with the Biscuit CLI as the guide tells an operator to. The CLI's
pinned build is x86_64 Linux, version `0.6.0`, built on the `biscuit-auth`
library Fiber `0.10.1` checks tokens with. On another platform, install
`biscuit-cli` yourself and name the program with `FIBER_GUARDED_BISCUIT`.

The live end-to-end check (section 8) and `npm run fiber:compat-check` both
start such a node for one of their cases and stop it again.

| Fiber | Where | Status |
| --- | --- | --- |
| `v0.10.1` | Local nodes, the live end-to-end check, `docker-compose.production.yml` (image `nervos/fiber:0.10.1`, pinned by digest) | Checked: the live check passes against it |
| `v0.9.1` | `fiber:local -- add --version v0.9.1` | Installable for comparison; not checked by the live run |
| `v0.11.0-rc2` (2026-12-02) | Not used | A release candidate; to be checked once released |

### Verified against a live node

Observed on Fiber `v0.10.1`, testnet, on 2026-11-22:

| Behaviour the code relies on | Observed |
| --- | --- |
| `node_info.chain_hash` is the CKB genesis hash | Yes: the testnet genesis hash |
| `node_info.udt_cfg_infos` lists exact token scripts | Yes: an array of `{ name, script, ... }`; `RUSD` is whitelisted by default |
| `new_invoice` takes hex `amount`, `currency`, `description`, hex `expiry` (seconds), `udt_type_script` | Yes; a decimal amount is refused with `-32602` |
| An invoice states its payee | Yes: `{ "payee_public_key": "02…" }` in `data.attrs`, no `0x` prefix |
| Expiry and token script in `data.attrs` | `{ "expiry_time": "0x384" }` (seconds) and `{ "udt_script": "0x…" }` (molecule bytes) |
| `data.timestamp` | Hex milliseconds; the resolver's `expires_at` equals the invoice's own expiry |
| The node enforces expiry | Yes: `Open` becomes `Expired` once the lifetime has passed |
| Wrong network currency | Refused: `-32000 Currency must be Fibt with the chain network` |
| Description length | At most 639 bytes; longer is refused |
| A token not on the node's whitelist | **Accepted** by `new_invoice`. The resolver's own registry check is the only guard |
| `get_payment` for an unknown hash | `-32000 … Payment session not found` |
| Dry-run with no channel | `-32000 … max outbound liquidity 0 is insufficient` |
| `open_channel` right after `connect_peer` | Refused until the peers have exchanged Init messages (`… waiting for peer to send Init message`); the fixture script retries |
| RPC authentication | `fnn-cli` takes `--auth-token`: the node's own RPC auth is a bearer token, not HTTP Basic |
| A call without a token the node accepts | Refused before the parameters are read: `-32999 Unauthorized`, over HTTP 200 (observed 2026-12-28) |
| A call whose token the node could not check within 10 ms | Refused before the method runs, though the token is good: `-32999 Unauthorized: Biscuit authorization timed out`, over HTTP 200. Seen on a node at its CPU limit (observed 2026-12-31) |

With a 1,000 CKB channel from the payer node to the merchant node, the same day:

| Flow, through `FiberOffersClient` and `FiberPaymentFlowClient` | Result |
| --- | --- |
| Reusable offer, two payments (1 CKB and 1.5 CKB), `confirm: true` | Both `payment_succeeded` (Fiber `Success`), distinct invoices and payment hashes |
| Resolver sync after payment | `invoice_created` → `invoice_paid` (Fiber `Paid`) |
| Single-use offer | First payment `payment_succeeded`; second attempt `blocked_before_invoice` / `OFFER_ALREADY_USED` |
| Recurring offer, two cycles through `FiberRecurringPaymentScheduler` | Two `cycle.paid`, then `approval.cap_reached` |
| Every invoice above | Verified by the payer node before sending: payee, amount, currency, asset, expiry, binding |

With PostgreSQL as the store, after Phase B of the remediation plan:

| Flow | Result |
| --- | --- |
| Single-use offer, invoice requested and not paid | A second request: `409 OFFER_INVOICE_OUTSTANDING`, with the time it lapses |
| After that 8-second invoice lapsed on the node | Recorded as `invoice_expired`; a new invoice was issued and paid (`payment_succeeded`) |
| Request after that payment, before any sync ran | `409 OFFER_ALREADY_USED`: the resolver asked the node and found it paid |
| Events for that offer | `invoice.created`, `invoice.expired`, `invoice.created`, `invoice.paid` |
| One recurring offer (cap 2), two subscriptions | Each paid its own two cycles and then reached its own cap |
| A cycle request naming another subscription, signed with a different key | `403 SUBSCRIPTION_KEY_MISMATCH` |

These were first run by hand. They are now cases of the repeatable
`npm run fiber:e2e-check` (section 8), whose last recorded run is saved as
[`evidence/live-fiber-run.json`](evidence/live-fiber-run.json).

## 1. Probe The Fiber Node

```bash
FIBER_RPC_URL=http://127.0.0.1:8227 npm run fiber:check
```

By default the probe calls `node_info`. If your Fiber build exposes a different health/info method, set:

```bash
FIBER_RPC_PROBE_METHOD=<method> FIBER_RPC_URL=http://127.0.0.1:8227 npm run fiber:check
```

If the probe succeeds, the command prints JSON with `reachable: true`.

## 2. Create And Verify A Live Invoice

This command creates a real Fiber invoice through `new_invoice`, then verifies it with `get_invoice` using the returned `payment_hash`.

```bash
FIBER_RPC_URL=http://127.0.0.1:8227 npm run fiber:invoice-check
```

Optional:

```bash
FIBER_CHECK_AMOUNT=100000000 \
FIBER_CHECK_DESCRIPTION="Fiber Offers live invoice check" \
FIBER_RPC_URL=http://127.0.0.1:8227 \
npm run fiber:invoice-check
```

The command should print `ok: true`, `mocked: false`, a `payment_hash`, and `fiber_invoice_status: "Open"`.

## 3. Start Resolver In Fiber RPC Mode

```bash
FIBER_RPC_URL=http://127.0.0.1:8227 npm run dev
```

Optional:

```bash
FIBER_RPC_USERNAME=<username> \
FIBER_RPC_PASSWORD=<password> \
FIBER_RPC_INVOICE_METHOD=new_invoice \
FIBER_RPC_GET_INVOICE_METHOD=get_invoice \
FIBER_RPC_PROBE_METHOD=node_info \
npm run dev
```

## 4. Confirm Diagnostics

Open:

```text
http://localhost:8787/diagnostics
http://localhost:8787/topology
```

The response should show:

```json
{
  "invoice_mode": "fiber-rpc",
  "invoice_source": {
    "configured": true,
    "reachable": true,
    "status": "ok"
  }
}
```

If `invoice_source.status` is `degraded`, the node is reachable but has an operational warning. The most useful fields are:

```text
invoice_source.peers.count
invoice_source.channels.enabled
invoice_source.channels.usable_outbound
invoice_source.channels.usable_inbound
invoice_source.channels.local_balance_total
invoice_source.channels.remote_balance_total
invoice_source.channels.offline_counterparties
invoice_source.warnings
```

For example, `OFFLINE_CHANNEL_COUNTERPARTIES` means the node has ready channels, but one or more channel counterparties are not connected as live peers. Route building can still fail even when channel balances are non-zero if the first hop or route graph is not reachable.

## 5. Request A Real Invoice

Create an offer in the demo, click `Check Readiness`, then click `Request Invoice`.

In mock mode, invoice strings start with `fibermock_`. In Fiber RPC mode, the invoice field should come from the Fiber node RPC response.

## 6. Sync Invoice Status From Fiber

After the resolver is running in Fiber RPC mode, this command creates a live invoice through the resolver, calls the resolver sync endpoint, and verifies the Fiber invoice status returned by `get_invoice`.

```bash
RESOLVER_URL=http://127.0.0.1:8787 npm run fiber:sync-check
```

Sync endpoints:

```text
POST /offers/:offer_id/resolutions/:resolution_id/sync
POST /offers/:offer_id/resolutions/sync
```

Fiber invoice statuses map into resolver statuses as:

```text
Open      -> invoice_created
Received  -> invoice_received
Paid      -> invoice_paid
Expired   -> invoice_expired
Cancelled -> invoice_cancelled
```

## 7. Inspect Payer-To-Merchant Topology

Before attempting an e2e payment, inspect the payer-to-merchant topology:

```bash
MERCHANT_FIBER_RPC_URL=http://127.0.0.1:8227 \
PAYER_FIBER_RPC_URL=http://127.0.0.1:8229 \
npm run fiber:topology-check
```

The topology report is read-only by default and prints:

```text
status
summary
direct_channel.usable_for_payer_to_merchant
common_channel_counterparties
online_common_channel_counterparties
blockers
warnings
next_actions
fixture_recommendation
```

Direct-channel fixture reports include `already_ready`, `already_opening`, `stalled_opening`, `accept_needed`, `open_needed`, `connect_needed`, and executable `steps`. A stalled one-sided opening is reported as `DIRECT_CHANNEL_HANDSHAKE_STALLED` so the operator can abandon or let the stale pending channel expire before retrying.

Use strict mode when you want a failing exit code for blocked local topology:

```bash
FIBER_TOPOLOGY_STRICT=true \
MERCHANT_FIBER_RPC_URL=http://127.0.0.1:8227 \
PAYER_FIBER_RPC_URL=http://127.0.0.1:8229 \
npm run fiber:topology-check
```

If you already have an invoice, the same command can include a route dry-run and normalized failure:

```bash
FIBER_INVOICE=fibt1... \
MERCHANT_FIBER_RPC_URL=http://127.0.0.1:8227 \
PAYER_FIBER_RPC_URL=http://127.0.0.1:8229 \
npm run fiber:topology-check
```

The report is also available from the resolver at `GET /topology` when the resolver process has both `FIBER_RPC_URL` or `MERCHANT_FIBER_RPC_URL` and `PAYER_FIBER_RPC_URL` configured.

For a deterministic local fixture, generate a direct-channel plan:

```bash
MERCHANT_FIBER_RPC_URL=http://127.0.0.1:8227 \
PAYER_FIBER_RPC_URL=http://127.0.0.1:8229 \
npm run fiber:direct-channel-fixture
```

The command is report-only unless the explicit guard is enabled. With the guard enabled it executes the planned `connect_peer`, `open_channel`, or `accept_channel` step, depending on the current topology:

```bash
FIBER_FIXTURE_OPEN_DIRECT_CHANNEL=true \
FIBER_DIRECT_CHANNEL_FUNDING_AMOUNT=10000000000 \
MERCHANT_FIBER_RPC_URL=http://127.0.0.1:8227 \
PAYER_FIBER_RPC_URL=http://127.0.0.1:8229 \
npm run fiber:direct-channel-fixture
```

If the payer is not already connected to the merchant, provide a multiaddr:

```bash
FIBER_MERCHANT_PEER_ADDRESS=/ip4/127.0.0.1/tcp/8228/p2p/... \
npm run fiber:direct-channel-fixture
```

To plan or open a direct UDT channel (for example `RUSD` from the merchant's
`udt_cfg_infos`, or a JSON CKB script) and wait until `ChannelReady`:

```bash
FIBER_FIXTURE_OPEN_DIRECT_CHANNEL=true \
FIBER_DIRECT_CHANNEL_UDT=RUSD \
FIBER_DIRECT_CHANNEL_WAIT_READY=true \
npm run fiber:direct-channel-fixture
```

The equivalent Fiber CLI path is:

```bash
fnn-cli -u "$PAYER_FIBER_RPC_URL" peer connect_peer --address "$MERCHANT_MULTIADDR"
fnn-cli -u "$PAYER_FIBER_RPC_URL" channel open_channel \
  --pubkey "$MERCHANT_PUBKEY" \
  --funding-amount "$FUNDING_AMOUNT" \
  --public false
```

Opening or accepting a channel mutates Fiber/on-chain state and requires spendable funding capacity. If auto-accept is not enabled for the merchant node, the fixture plan reports `status: "ready_to_accept"` and includes an `accept_channel` step. The equivalent manual CLI path is:

```bash
fnn-cli -u "$MERCHANT_FIBER_RPC_URL" channel list_channels --only-pending true
fnn-cli -u "$MERCHANT_FIBER_RPC_URL" channel accept_channel \
  --temporary-channel-id "$TEMPORARY_CHANNEL_ID" \
  --funding-amount "$ACCEPT_FUNDING_AMOUNT"
```

## 8. Run The Live End-To-End Check

`npm run fiber:e2e-check` proves the whole path on real nodes. It starts a
resolver in its own process, wired to the merchant node, and drives it only
through the public SDK with the payer node. Nothing in it is mocked, and every
case sends real payments.

```bash
npm run fiber:local -- start
npm run fiber:guarded -- install   # once, for the token-protected-node case
DATABASE_URL=postgresql:///fiber_offers_test?host=/var/run/postgresql \
npm run fiber:e2e-check
```

| Case | What it proves |
| --- | --- |
| `reusable-ckb` | One offer is paid twice; the invoices and payment hashes differ; the payer's `get_payment` says `Success`, the merchant's `get_invoice` says `Paid`, and the resolver records `invoice_paid` |
| `token-invoice` | A token invoice is minted with the token's type script, verified by the payer node against the offer, and settled when the payer holds a ready outbound UDT channel (verified live with `TESTUDT` in `docs/evidence/live-fiber-run.json`) |
| `single-use` | An unpaid invoice holds the offer, a lapsed one releases it, and payment uses it up |
| `recurring-two-subscribers` | Two subscriptions each pay their own cycles and reach their own cap; a forged cycle request is refused |
| `invoice-expiry` | An unpaid invoice becomes `Expired` on the node and `invoice_expired` in the resolver; the SDK refuses to pay it |
| `revocation` | A signed revocation turns invoice requests into `410 OFFER_REVOKED` |
| `post-quantum` | A hybrid Ed25519 + ML-DSA-65 offer is paid with both keys checked, and revoked only with both signatures |
| `tamper-rejection` | A resolver that substitutes another order's genuine invoice, or another offer, is caught by the SDK and nothing is paid |
| `idempotent-retry` | A payment that fails in transit is retried on the same invoice |
| `payment-failed` | A payment sent to a merchant-cancelled invoice confirms as `Failed` (`InvoiceCancelled`) on the payer node, syncs to `invoice_cancelled`, and releases the single-use offer for a fresh payment |
| `two-replicas-single-use` | Two resolver replicas sharing PostgreSQL issue exactly one invoice under four concurrent requests |
| `fallback-resolver` | With the offer's first resolver down, the payment succeeds through its signed fallback resolver |
| `fiber-address` | `user@host` resolves to the registered, verified offer |
| `webhook-delivery` | `invoice.created` and `invoice.paid` reach a merchant endpoint with valid HMAC signatures |
| `access-control` | A payer without the resolver's API key reads its own resolution and receipt, and is refused on every merchant route |
| `network-mismatch` | An offer signed for another network is refused |
| `token-protected-node` | Against a node whose RPC asks for a Biscuit token: a resolver holding the token of [Fiber RPC Access](deployment.md#fiber-rpc-access) registers an offer, has an invoice made that the payer's node verifies, asks after it and lists peers and channels. The node refuses that token every other method, and a token one permission short exactly the method that needs it. A resolver with another key's token, or none, answers `502 FIBER_RPC_UNAUTHORIZED` and shows the refusal in its diagnostics |

A case that cannot run in the current setup is reported as skipped with its
reason: `two-replicas-single-use` without `DATABASE_URL`, the payment half of
`token-invoice` without a token channel, and `token-protected-node` without the
Biscuit CLI. The command exits non-zero if any case fails.

`token-protected-node` pays nothing. It starts
[a node of its own](#a-node-that-asks-for-a-token), from the merchant node's
Fiber release, and stops it when the case ends.

Add `--evidence <path>` to save a transcript of the run: the git commit, each
node's version and identity, and for every case the offer IDs, invoices, payment
hashes and what each side reported. The transcript of the last recorded run is
committed as [`docs/evidence/live-fiber-run.json`](evidence/live-fiber-run.json).

```bash
npm run fiber:e2e-check -- --evidence docs/evidence/live-fiber-run.json
```

Options:

```bash
MERCHANT_FIBER_RPC_URL=http://127.0.0.1:8227   # default
PAYER_FIBER_RPC_URL=http://127.0.0.1:8229      # default
FIBER_E2E_AMOUNT=100000000                     # shannons per payment (1 CKB)
FIBER_E2E_INVOICE_TTL=10                       # seconds; the expiry cases wait this long
FIBER_E2E_DRY_RUN_ONLY=true                    # verify and dry-run every invoice, send nothing
FIBER_E2E_MAX_FEE_AMOUNT=100000
FIBER_E2E_TRAMPOLINE_HOPS=<comma-separated-pubkeys>
```

A full run makes nine payments of `FIBER_E2E_AMOUNT` and takes about a minute.

### What the live run does not cover yet

- **A payer the project does not operate (in the repeatable local run).** Both
  local nodes run on one machine with a direct channel between them, so
  `npm run fiber:e2e-check` does not exercise multi-hop routing through the
  public network. Two live multi-hop testnet payments from an independent
  zero-install browser WASM wallet (`@fiber-pay/react` on
  `fiber-pay-wasm-dual-node.vercel.app`, Fiber `0.10.1`) routed through
  `CkbaNode-1` (`bottle.fiber.channel`) to the hosted merchant are recorded
  separately in
  [`docs/evidence/outside-wallet-hosted-run.json`](evidence/outside-wallet-hosted-run.json).
  Note on testnet peers (`F-070`): the newer WSS bootnodes `onyxia.fiber.channel`
  and `thrall.fiber.channel` add `0` inbound CKB on channels opened to them and
  sit disconnected from the 191-node `CkbaNode-1` component; connect and open
  channels through `bottle.fiber.channel` (`CkbaNode-1`) for multi-hop testnet
  routing.
- **Funded payments in continuous integration.** Paying real invoices needs
  funded nodes, so `npm run fiber:e2e-check` stays a local command with its
  transcript committed. Unfunded RPC contract checks run weekly against the
  latest upstream Fiber release in `.github/workflows/fiber-compatibility.yml`.

The command prints channel, peer, direct-channel, common-counterparty, and `failure` diagnostics if the route or payment fails. `ROUTE_OUTBOUND_LIQUIDITY_UNUSABLE` usually means Fiber could not find an online route from the payer to the merchant invoice, even if the payer has non-zero local channel balances. Check `route_context.payer_offline_channel_counterparties`, `route_context.offline_common_counterparties`, pending TLCs, and whether there is a direct ready channel.

The same route preflight and failure shape is available to app and wallet code through the SDK helpers `FiberPaymentClient.checkPaymentRoute()` and `normalizeFiberPaymentFailure()`.

Failure output keeps the developer-facing Fiber node error under `fiber_error`:

```json
{
  "code": "ROUTE_OUTBOUND_LIQUIDITY_UNUSABLE",
  "summary": "Fiber could not find a route with usable outbound liquidity from the payer to this invoice.",
  "fiber_error": {
    "method": "send_payment",
    "code": -32000,
    "message": "Send payment error: Failed to build route, Insufficient balance: max outbound liquidity 0 is insufficient, required amount: 1000"
  },
  "likely_causes": [],
  "next_actions": [],
  "route_context": {}
}
```

## 9. Check Any Fiber Invoice From A Payer Node

Use this when a wallet, test harness, or merchant support tool already has a Fiber invoice and only needs to know whether the payer node can route it.

```bash
FIBER_INVOICE=fibt1... \
PAYER_FIBER_RPC_URL=http://127.0.0.1:8229 \
npm run fiber:route-check
```

Optional:

```bash
FIBER_INVOICE=fibt1... \
FIBER_ROUTE_TIMEOUT_SECONDS=60 \
FIBER_ROUTE_TRAMPOLINE_HOPS=<comma-separated-pubkeys> \
FIBER_ROUTE_MAX_FEE_AMOUNT=100000 \
PAYER_FIBER_RPC_URL=http://127.0.0.1:8229 \
npm run fiber:route-check
```

The command returns `payable: true` with dry-run route details or `payable: false` with the normalized `failure` object and payer node diagnostics.

## Notes

The RPC response shape is isolated in `apps/resolver/src/invoice-adapter.js`. If the Fiber node returns a different invoice field name, update `extractInvoice()` there instead of changing the protocol or SDK packages.
