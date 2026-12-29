# Resolver API

The [specification](spec-v1.md) defines the routes every wallet needs from
every resolver: fetching an offer, requesting an invoice, reading a
resolution, revoking, subscription status and Fiber Address lookup. This
document covers what the reference resolver offers beyond that, mostly to the
merchant. None of it is required of another resolver.

For the list of routes and the key scope each needs, see the
[quick reference](api-quick-reference.md). Keys, scopes and sign-in are
described under [Operator keys and sessions](#operator-keys-and-sessions). For
configuration, see [Deployment](deployment.md). The wallet-facing routes are
also described as OpenAPI, with a JSON Schema for each body, in
[`schemas/`](schemas/README.md).

## Request IDs

Every response carries an `x-request-id` header, errors included, and the
resolver logs everything it does for that request under the same ID (see
[Logs](deployment.md#logs)). Quoting it to the resolver's operator identifies
the request exactly. Browsers on other sites may read the header: CORS exposes
it. The SDK puts it on errors as `request_id`, the CLI prints it when a command
fails, and the workspace shows it with server errors.

The resolver makes a new UUID for each request. When a trusted proxy in front
of it, within `RESOLVER_TRUSTED_PROXY_HOPS`, sends `X-Request-Id` with 8 to 128
characters from `A-Z a-z 0-9 . _ : = + / -`, the resolver uses that ID instead,
so the proxy's log and the resolver's share it. The Nginx configurations in
`deploy/` send one.

## HEAD requests

`HEAD` works wherever `GET` does. It needs the same key, counts against the
same rate limit, and answers with the same status and headers, without the
body.

## Registering a hybrid offer

`POST /offers` takes the offer's post-quantum proof beside it when the offer is
hybrid ([specification 2.9 and 4.5](spec-v1.md#29-post-quantum-key)):

```json
{ "encoded_offer": "fbroffer1…", "username": "coffee", "pq_proof": { "alg": "ML-DSA-65", "public_key": "…", "signature": "…" } }
```

A hybrid offer without a valid proof is refused with `400 PQ_PROOF_REQUIRED`,
`INVALID_PQ_PROOF`, `PQ_KEY_MISMATCH` or `INVALID_PQ_SIGNATURE`, so the resolver
never serves a hybrid offer a wallet cannot verify. The proof is stored
(PostgreSQL column `pq_proof`, migration 009) and returned with the offer by
`GET /offers/{offer_id}` and Fiber Address lookups. `GET /offers` lists
summaries without the offer or its proof; an item's `valid` is checked with the
proof. Registering the offer again without a proof is refused and keeps the
stored one. A resolver that predates hybrid offers takes the offer but drops the
proof; the SDK's `registerOffer` and the CLI report that as `PQ_PROOF_NOT_KEPT`,
since such a resolver would let the Ed25519 key alone revoke it. A revocation of
a hybrid offer must carry `pq_signature` (specification 12):
`400 PQ_SIGNATURE_REQUIRED` otherwise. On the demo route, `post_quantum: false`
makes a classical offer; hybrid is the default.

## Lists

Four routes return lists, and all need a key with the `read` scope:

```text
GET /offers
GET /offers/:offer_id/resolutions
GET /offers/:offer_id/webhook-events
GET /offers/:offer_id/reconciliation.json
```

Each answers one page at a time. Three query parameters choose the page:

| Parameter | Meaning |
| --- | --- |
| `limit` | How many items, 1 to 500. 100 when absent |
| `order` | `asc` or `desc`, by time of creation. Offers default to `desc` (newest first); resolutions, events and reconciliation rows to `asc` |
| `cursor` | The `next_cursor` of the page before |

```json
{
  "offer_id": "0x...",
  "resolutions": [ ],
  "next_cursor": "WyIyMDI3LTAxLTE1VDA4OjAzOjEwLjAwMFoiLCJyZXNfLi4uIl0"
}
```

`next_cursor` is present when another page follows, and absent on the last
page. Treat it as opaque and send it back unchanged, with the same `order`. A
cursor names the last item of its page, so something created while a list is
being read never shifts the pages: reading newest first, it is simply not
seen; reading oldest first, it turns up at the end. A `limit`, `order` or
`cursor` the resolver cannot use is refused with `400` and `INVALID_LIMIT`,
`INVALID_ORDER` or `INVALID_CURSOR`.

The SDK's `listOffers`, `getResolutions`, `getWebhookEvents` and
`getReconciliation` take `{ limit, cursor, order }`; `listAllOffers`,
`getAllResolutions` and `getAllWebhookEvents` follow the cursors to the end.

## Readiness check

```text
POST /offers/:offer_id/check
```

Takes the same body as an invoice request and reports whether one would be
issued, without creating it. It applies the same rules as the invoice route,
after bringing the offer's open invoices up to date with the node, so the two
never disagree.

```json
{ "amount": "1200", "asset": { "asset_type": "ckb", "symbol": "CKB" } }
```

```json
{
  "offer_id": "0x...",
  "ready": true,
  "confidence": "medium",
  "amount": "1200",
  "asset": { "asset_type": "ckb", "symbol": "CKB" },
  "invoice_mode": "fiber-rpc",
  "summary": "Request is valid; a fresh Fiber invoice can be created.",
  "checks": [
    { "id": "offer_state", "status": "pass", "message": "Offer is active" },
    { "id": "signature", "status": "pass", "message": "Offer signature is valid" },
    { "id": "request", "status": "pass", "message": "Amount and asset are accepted by this offer" },
    { "id": "single_use", "status": "pass", "message": "Offer can produce another invoice" },
    { "id": "invoice_source", "status": "pass", "message": "Resolver is configured for Fiber RPC invoices" }
  ],
  "blockers": [],
  "warnings": [],
  "next_actions": ["Request a fresh invoice from the resolver."],
  "next_action": "request_invoice"
}
```

Each check has a `status` of `pass`, `warn` or `fail`, and a failing check
carries the error code the invoice route would return. On a recurring offer
there are also `subscription` and `recurrence` checks. A request that carries
an `invoice` it was already issued, or the idempotency key of an earlier
request, is checked as that same payment, not as a new use of the offer.

A route check on a payer node (`topology`, `route_check`) is included only for
callers with a key or session, or for everyone when the resolver runs in demo
mode. A wallet does its own route check on its own node.

## Switching an offer off

```text
POST /offers/:offer_id/disable      (manage)
POST /offers/:offer_id/enable       (manage)
```

`disable` is the merchant's own switch. The offer takes no invoice requests
until `enable` switches it on again. It needs no signature from the offer's
key, so it is the way to stop an offer whose key is lost. It is kept apart from
revocation, which is signed with the offer's key and cannot be undone.

```json
{ "reason": "Out of stock" }
```

`reason` is optional, at most 200 characters; anything else is refused with
`400 INVALID_REASON`. Both routes answer `200` with the offer as
`GET /offers/:offer_id` returns it. While it is off, that includes who switched
it off:

```json
{
  "offer_id": "0x...",
  "disabled": true,
  "operator_disabled": {
    "disabled_at": "2027-01-15T09:00:00.000Z",
    "key_id": "key_abcdefghijklmnop",
    "key_name": "shop backend",
    "reason": "Out of stock"
  }
}
```

Switching off an offer that is already off keeps the first record. Switching
it on removes `operator_disabled`. A revoked offer can be switched neither off
nor on: both answer `409 OFFER_REVOKED`. The offer's key can still revoke an
offer that is switched off, and registering the offer again leaves it off.

While an offer is switched off:

- an invoice request gets `410 OFFER_DISABLED`. A revoked offer still gets
  `410 OFFER_REVOKED`;
- the readiness check fails `offer_state` with the code `OFFER_DISABLED`;
- `GET /offers/:offer_id` shows `disabled: true` and no `revoked_at`.
  `operator_disabled` is shown only to callers with a key or session;
- recurrence status, with or without `approval_id`, shows `disabled: true` and
  `revoked: false`. `revoked` is true only after a signed revocation, which is
  permanent; `disabled` is true while the offer cannot be paid, for either
  reason.

Invoices issued before the switch stay payable until they expire
(`FIBER_INVOICE_TTL_SECONDS`, 900 seconds by default); the switch stops new
ones. A wallet should not retry on its own after `OFFER_DISABLED`: the
merchant can lift it, but only when they choose to.

## Resolutions and settlement

Every invoice request creates a resolution. The specification defines its
statuses and how they move. The resolver learns a status from the merchant
node:

| Fiber invoice status | Resolution status |
| --- | --- |
| `Open` | `invoice_created` |
| `Received` | `invoice_received` |
| `Paid` | `invoice_paid` |
| `Expired` | `invoice_expired` |
| `Cancelled` | `invoice_cancelled` |

Background workers poll the node for open invoices (every three seconds by
default), so a payment is normally recorded within a few seconds without any
call. These routes do the same on demand:

```text
GET  /offers/:offer_id/resolutions                          (read)
POST /offers/:offer_id/resolutions/:resolution_id/sync      (manage)
POST /offers/:offer_id/resolutions/sync                     (manage)
POST /offers/:offer_id/resolutions/:resolution_id/status    (manage)
```

`sync` asks the node about one resolution, or all open ones, and records what
it says. `status` sets a status by hand, for a settlement source other than
the node:

```json
{ "status": "invoice_paid", "source": "backoffice", "settlement_reference": "order-1042" }
```

Setting `invoice_received` or `invoice_paid` by hand needs the `admin` scope,
unless the invoice is a mock. A `manage` key gets `403 INSUFFICIENT_SCOPE`
with `required_scope: "admin"`. `manage` is what a shop's backend holds, and a
"paid" set with it would send a genuine signed `invoice.paid` webhook for money
never received. `invoice_cancelled`, `invoice_failed` and `invoice_expired`
need only `manage`.

The history entry of a change made by hand always says `"source": "manual"`.
A `source` the caller sends is kept as `details.reported_source`: it is the
caller's claim, not the record's source. The body above is recorded as:

```json
{ "status": "invoice_paid", "at": "2027-01-15T08:03:10.000Z", "source": "manual", "details": { "reported_source": "backoffice" } }
```

A change that would move backwards, or out of a final status, is refused with
`409 INVALID_STATUS_TRANSITION`. Setting the status a resolution already has
changes nothing. Each real change is applied once, even when a manual update, a
sync and a background pass race, and produces exactly one webhook event.

A resolution as returned:

```json
{
  "id": "res_...",
  "offer_id": "0x...",
  "status": "invoice_paid",
  "amount": "1200",
  "asset": { "asset_type": "ckb", "symbol": "CKB" },
  "invoice": { "mode": "fiber-rpc", "invoice": "fibt1...", "payment_hash": "0x...", "expires_at": "2027-01-15T08:15:00.000Z" },
  "payment_hash": "0x...",
  "settled_at": "2027-01-15T08:03:10.000Z",
  "recurrence": { "cycle": 2, "approval_id": "sub_...", "interval": "monthly" },
  "status_history": [
    { "status": "invoice_created", "at": "2027-01-15T08:00:00.000Z", "source": "resolver" },
    { "status": "invoice_paid", "at": "2027-01-15T08:03:10.000Z", "source": "fiber-rpc" }
  ]
}
```

`recurrence` is present for a cycle of a recurring offer. The raw request sent
to the node and its raw answer are stored and are not returned.

`status_history` lists every status the resolution has had. Its first entry is
`invoice_pending`: the resolver's own reservation, made before it asks the node
for an invoice so that two requests cannot both be issued one. A request that
is still at that point is the only thing an operator's list shows as
`invoice_pending`; a payer never sees a resolution in that state, because the
resolution ID is handed out with the invoice.

**Invoice lifetime.** The resolver asks the node for an invoice that lasts
`FIBER_INVOICE_TTL_SECONDS` (default 900), shortened so it never outlives the
offer's own `expiry`, and returns the moment it lapses as `expires_at`. The
node enforces it. When that moment passes, the resolver asks the node whether
the invoice expired or was paid at the last moment, records the answer, and
announces it once. A read shows an unpaid invoice as `invoice_expired` from the
moment its expiry passes, even before that is recorded.

## Receipts and reconciliation

```text
GET /offers/:offer_id/resolutions/:resolution_id/receipt.json
GET /offers/:offer_id/reconciliation.json      (read)
GET /offers/:offer_id/reconciliation.csv       (read)
```

A receipt is the resolver's record of one payment attempt, readable by whoever
holds the resolution ID. It is not signed: proof of payment is the node-signed
invoice and its preimage, as the specification explains.

The reconciliation report has totals by status and by asset over every
resolution of the offer, and the resolutions themselves as `rows`, one
[page](#lists) at a time; the totals are the same on every page. The CSV is the
whole history in one download, sent as it is read: one row per resolution with
its ID, status, amount, asset, payment hash, settlement reference, and the
resolution and receipt URLs.

## Webhooks

A merchant registers an HTTPS endpoint per offer and is told about each change
of status. Reading webhooks and their events needs the `read` scope; every
other webhook route needs `manage`.

```text
GET    /offers/:offer_id/webhooks                               (read)
POST   /offers/:offer_id/webhooks                               (manage)
PATCH  /offers/:offer_id/webhooks/:webhook_id                   (manage)
DELETE /offers/:offer_id/webhooks/:webhook_id                   (manage)
POST   /offers/:offer_id/webhooks/:webhook_id/test              (manage)
POST   /offers/:offer_id/webhooks/:webhook_id/rotate-secret     (manage)
GET    /offers/:offer_id/webhook-events                         (read)
POST   /offers/:offer_id/webhook-events/deliver                 (manage)
POST   /offers/:offer_id/webhook-events/:event_id/deliver       (manage)
```

```json
{ "url": "https://merchant.example/webhooks/fiber", "events": ["invoice.created", "invoice.paid"] }
```

| Event | When |
| --- | --- |
| `invoice.created` | An invoice was issued |
| `invoice.received` | The node holds a payment that has not settled yet |
| `invoice.paid` | The payment settled |
| `invoice.expired` | The invoice lapsed unpaid |
| `invoice.failed` | The payment attempt failed |
| `invoice.cancelled` | The invoice was cancelled |
| `webhook.test` | Sent by the `test` route only |

With no `events` given, a webhook receives all six invoice events. The signing
secret is returned once, when the webhook is created or its secret rotated.

Events go into an outbox and are delivered by a background worker, with
retries. Each delivery is a `POST` with the event as JSON:

```json
{
  "id": "evt_...",
  "offer_id": "0x...",
  "type": "invoice.paid",
  "created_at": "2027-01-15T08:03:10.000Z",
  "payload": { "offer_id": "0x...", "resolution": { } }
}
```

and these headers:

| Header | Value |
| --- | --- |
| `x-fiber-offers-event-id` | The event ID. Use it to ignore a repeated delivery |
| `x-fiber-offers-event-type` | The event type |
| `x-fiber-offers-timestamp` | Unix seconds when the delivery was made |
| `x-fiber-offers-delivery-id` | `<event id>:<webhook id>` |
| `x-fiber-offers-signature` | `sha256=` and the hex HMAC-SHA256, under the webhook's secret, of `<timestamp>.<body>` |

A receiver should verify the signature over the exact bytes it received and
refuse a timestamp that is far from its own clock.

A delivery succeeds on a `2xx` answer. A redirect is never followed and counts
as a failure. Only the status code of the answer is recorded. Where a webhook
may be sent is restricted; see
[Webhook Targets](deployment.md#webhook-targets).

### Retries

`GET /offers/:offer_id/webhook-events` shows each event with one delivery per
subscribed webhook. A delivery is in one of four states:

| `status` | Meaning |
| --- | --- |
| `pending` | Not attempted yet |
| `delivered` | The endpoint answered `2xx` |
| `failed` | The last attempt failed. It will be made again at `next_attempt_at` |
| `dead` | Given up on. It is made again only when an operator asks |

After a failure the resolver waits 30 seconds, then twice as long after each
further failure (1, 2, 4, 8, 16, 32 minutes), never more than an hour, with up
to a quarter added at random. After the eighth failed attempt, about an hour
after the first, the delivery is `dead`. A delivery whose webhook was deleted
or disabled goes straight to `dead`.

`POST .../webhook-events/deliver` makes an offer's `pending` deliveries now.
With `{ "retry_failed": true }` it also makes the `failed` and `dead` ones,
whatever their schedule: that is how a merchant replays what was missed while
an endpoint was down. `POST .../webhook-events/:event_id/deliver` does the same
for one event. One call makes at most 50 deliveries and answers
`"has_more": true` when more were waiting.

Deliveries are at-least-once. Two workers never make the same delivery at the
same time, but a worker that dies after sending and before recording the answer
leaves the delivery to be made again. Use `x-fiber-offers-event-id` to ignore
a repeat.

An event is removed 30 days after it was created, once none of its deliveries
is `pending` or `failed`. Resolutions are payment records and are never
removed.

## Diagnostics

```text
GET /health
GET /diagnostics      (read)
GET /topology         (read)
GET /metrics          (read)
```

`/health` answers `200` when the store, the rate limiter and the merchant node
are reachable and `503` otherwise. Anonymous callers get `ok`, `service` and
`invoice_mode`. With any key or session the response adds `auth_required`,
`demo_mode` and `public_operator_access`, and names each dependency.

`/diagnostics` reports the store's counts, the node's reachability, peers and
channel capacity, the tokens the resolver can issue invoices for, and the
state of the background workers.

`/topology` compares the merchant node with a payer node when
`PAYER_FIBER_RPC_URL` is configured: direct channels, shared counterparties,
blockers and next actions. It is for controlled test setups. A merchant's
resolver has no payer node.

`/metrics` serves request counts and times, the Fiber node's invoice latency
and failures, the sync lag and the webhook backlog in the Prometheus text
format (`text/plain; version=0.0.4`), for a scraper with a `read` key. The
metrics and how to scrape them are listed under
[Metrics](deployment.md#metrics).

## Operator keys and sessions

The merchant's own routes need an operator key, sent as
`Authorization: Bearer <key>` or `x-api-key: <key>`, or the session cookie of
the browser workspace.

`RESOLVER_API_KEY` is the root key. It has the `admin` scope, is never stored,
and is compared in memory, so it works while the database is down. Without it
the resolver is open and every caller is the operator, which is for local
development only.

Each key has one scope, and each scope includes the one before it:

| Scope | Allows |
| --- | --- |
| `read` | Every operator read: offer and resolution lists, reconciliation, webhooks and their events, the recurrence summary across subscribers, `/diagnostics` and `/topology`. Also ending its own session |
| `manage` | `read`, plus every change: registering offers, binding Fiber Addresses, switching offers off and on, sync and status, webhooks and their deliveries |
| `admin` | `manage`, plus keys, ending every session, and marking an invoice received or paid by hand |

Give `manage` to the shop's backend, `read` to accounting or monitoring, and
`admin` only to the people who manage keys. The
[quick reference](api-quick-reference.md) gives the scope of every route. Any
key or session, whatever its scope, also gets what only an operator sees: the
details of `/health`, the route check on the payer node, `operator_disabled` on
`GET /offers/:offer_id`, and freedom from the limit on public reads (an offer,
a resolution, a receipt, a Fiber Address lookup).

A request with no credential, or one that does not check out, gets
`401 UNAUTHORIZED`. A valid key whose scope is too low gets
`403 INSUFFICIENT_SCOPE`, with the scope needed and the one it has:

```json
{
  "error": {
    "code": "INSUFFICIENT_SCOPE",
    "message": "this needs a key with the admin scope",
    "details": { "required_scope": "admin", "scope": "manage" }
  }
}
```

A credential that does not check out is remembered for a minute, so sending
it again is refused without a lookup and counts once. Once a client address
has presented more than 20 different bad credentials within one rate-limit
window (`RESOLVER_RATE_LIMIT_WINDOW_MS`, a minute by default), new credentials
from it are not looked up until the window ends, and operator routes answer
`429 RATE_LIMITED`. Keys and sessions the resolver has already seen work are
still served, and still checked each time, so a shop backend sharing an
address with a misbehaving client is not shut out. `RESOLVER_API_KEY` sent in
a header always works, because it is compared in memory. A session cookie
that no longer works is cleared in the response. If the store cannot
check a credential, it grants nothing: operator routes answer
`503 AUTH_UNAVAILABLE`, which can be retried, and public routes treat the
caller as anonymous.

On a demo resolver with `RESOLVER_PUBLIC_OPERATOR_ACCESS=true`, every visitor
has the `manage` scope without signing in. That gives no `admin` route, no
health details and no freedom from the limit on public reads.

Every change an operator makes is logged as one JSON line,
`"event": "operator_action"`, with the route and the ID and name of the key
that made it.

### Named keys

```text
GET    /operator/keys              (admin)
POST   /operator/keys              (admin)
DELETE /operator/keys/:key_id      (admin)
```

An admin makes a named key for each person or system that needs one:

```json
{ "name": "shop backend", "scope": "manage", "expires_at": "2027-06-30T00:00:00Z" }
```

`name` is 1 to 64 letters, numbers, spaces, dots, underscores or dashes,
starting with a letter or number. `scope` is `read`, `manage` or `admin`.
`expires_at` is optional and must be in the future. The answer is `201`:

```json
{
  "key": {
    "id": "key_abcdefghijklmnop",
    "name": "shop backend",
    "scope": "manage",
    "created_by": "key_env",
    "created_at": "2027-01-15T08:00:00.000Z",
    "expires_at": "2027-06-30T00:00:00.000Z"
  },
  "token": "fok_abcdefghijklmnop_..."
}
```

The token is in this answer only. The resolver stores a SHA-256 hash of it and
cannot show it again. It is sent the same way as `RESOLVER_API_KEY`. A value
that does not have the form of a key is refused without a lookup.

`GET` answers `{ "keys": [ ... ] }`. `RESOLVER_API_KEY` comes first, as
`{ "id": "key_env", "name": "RESOLVER_API_KEY", "scope": "admin", "from_environment": true }`,
then every named key, revoked ones included. Each has `id`, `name`, `scope`,
`created_by`, `created_at` and `usable`, and when set `expires_at`,
`revoked_at`, `revoked_by` and `last_used_at`. No answer carries a token or a
hash.

`DELETE` revokes a key and answers `200` with `{ "key": { ... } }`. Revoking a
key twice is not an error. A revoked or expired key stops working on every
replica at its next request, and so do the sessions opened with it.

`last_used_at` is updated at most once a minute. To replace a key, make a new
one with the same name and scope, put it where the old one is used, and revoke
the old one once its `last_used_at` stops moving. There is no rotate route: it
would cut off the old key before the new one is in place.

| Error | When |
| --- | --- |
| `400 INVALID_KEY_NAME` | `name` is missing or not of the form above |
| `400 INVALID_KEY_SCOPE` | `scope` is not `read`, `manage` or `admin` |
| `400 INVALID_KEY_EXPIRY` | `expires_at` is not a date and time in the future |
| `404 KEY_NOT_FOUND` | No key has that ID |
| `409 ENV_KEY_NOT_REVOCABLE` | The ID is `key_env`. `RESOLVER_API_KEY` is replaced by changing it on every replica |
| `409 AUTH_NOT_CONFIGURED` | `RESOLVER_API_KEY` is not set. On an open resolver the first caller would otherwise choose the keys |

### Sessions

```text
GET    /operator/session
POST   /operator/session
DELETE /operator/session       (read)
DELETE /operator/sessions      (admin)
```

The browser workspace signs in with `POST` and `{ "api_key": "..." }`, either
`RESOLVER_API_KEY` or a named key. The answer is `204` with a cookie, and the
session has that key's scope. A wrong key gets `401 UNAUTHORIZED`; more than
10 attempts in one rate-limit window get `429 RATE_LIMITED`. Backends and the
CLI send the key in a header instead.

The resolver stores each session. The cookie holds the session's ID and a
secret, and only a hash of the secret is kept. The cookie is `HttpOnly`,
`SameSite=Strict` and `Path=/`. Over https it is also `Secure` and is named
`__Host-fiber_offers_operator`; over plain http it is `fiber_offers_operator`.
A session lasts `RESOLVER_ADMIN_SESSION_TTL_SECONDS` (8 hours by default). It
ends earlier when it is signed out or ended by an admin, or when its key is
revoked or expires. One opened with `RESOLVER_API_KEY` ends when that variable
changes.

`DELETE /operator/session` ends the caller's own session on the resolver, so a
copy of the cookie stops working too, and clears the cookie.
`DELETE /operator/sessions` ends every open session, the caller's own
included, and answers `200` with how many it ended:

```json
{ "ended": 3 }
```

A change made with the session cookie, that is any method but `GET` and
`HEAD`, must come from the resolver's own pages. It needs
`Sec-Fetch-Site: same-origin` or, from a browser that does not send that
header, an `Origin` equal to the resolver's own. Otherwise it is refused with
`403 CROSS_SITE_REQUEST`. A key sent in a header is not affected.

`GET /operator/session` says who is calling:

```json
{
  "auth_required": true,
  "authenticated": true,
  "scope": "manage",
  "key": { "id": "key_abcdefghijklmnop", "name": "shop backend" },
  "public_operator_access": false,
  "demo_mode": false
}
```

An anonymous caller gets `authenticated: false` and `null` for `scope` and
`key`. On a demo resolver that gives every visitor the `manage` scope, `key`
is `null` and `public_operator_access` is `true`.

## What the reference resolver stores

Offers, Fiber Address bindings, resolutions with their status history,
webhooks with encrypted signing secrets, the webhook outbox, named operator
keys (as hashes) and sign-in sessions. With `DATABASE_URL` set it uses
PostgreSQL, which supports several API replicas and a separate worker; without
it, a JSON file for a single process. Rate limits use Redis when `REDIS_URL`
is set and memory otherwise.
