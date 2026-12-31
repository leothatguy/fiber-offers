# Deployment

## Local Production-Like Run

```bash
RESOLVER_API_KEY=change-me \
RESOLVER_SECRET_ENCRYPTION_KEY=replace-with-a-long-random-secret \
RESOLVER_ALLOW_PRIVATE_WEBHOOKS=false \
RESOLVER_RATE_LIMIT_MAX=120 \
npm run dev
```

When `RESOLVER_API_KEY` is set, operator routes require a key:

```text
Authorization: Bearer change-me
```

or:

```text
x-api-key: change-me
```

`RESOLVER_API_KEY` is the root key and can do everything. Use it to make named
keys, each with one scope, for the people and systems that need access; see
[Operator Keys](#operator-keys). Without `RESOLVER_API_KEY` the resolver is
open and every caller is the operator, which suits local development only.

The browser operator workspace exchanges a key at `POST /operator/session` for
a session cookie ([Sign-in sessions](#sign-in-sessions)). CLI and backend
integrations send the key in one of the headers above.

### After an upgrade: offers that no longer verify

Releases can tighten what a valid offer is. An offer stored before that still
appears in `GET /offers` (and `fiber-offers list`), marked `valid: false` with
an `invalid_code`, and its payment page still loads. Invoice requests for it
are refused with `409 OFFER_INVALID`. Create a replacement with the current
CLI or SDK and share the new link; an offer cannot be repaired, because any
change to it changes its ID and needs a new signature.

### What is public and what needs the key

Open to anyone, because a payer's wallet calls them:

- offer lookup, Fiber Address lookup, the payment page and QR codes;
- `POST /offers/:offer_id/check` and `POST /offers/:offer_id/invoice`;
- one resolution and its receipt, addressed by the resolution ID that only the
  payer who requested that invoice holds;
- one subscription's recurrence status, addressed by the subscription ID that
  is derived from the payer's own key;
- revoking an offer, which is authorised by a signature from the offer's key;
- `GET /health`, which says only whether the resolver is up.

Everything else needs a key or a session with the right
[scope](#scopes): registering and listing offers, Fiber Address binding,
switching an offer off and on, the list of an offer's resolutions,
reconciliation exports, the recurrence summary across subscribers, settlement
sync and status changes, webhooks, named keys, signing out and ending
sessions, `GET /diagnostics` and `GET /topology`. An offer ID is printed in
every payment link, so anything that lists an offer's payments would otherwise
hand the merchant's payment history to anyone holding a link.

Public responses carry the invoice and its payment hash, never the raw request
sent to the Fiber node or its raw answer. `POST /offers/:offer_id/check` runs a
route check on the payer node only for a caller with a key or a session.

The full table, with the scope of each route, is `EXPECTED_ACCESS` in
`apps/resolver/test/route-access.test.js`; that test fails if a route is added
without stating who may call it.

### Demo mode

`RESOLVER_DEMO_MODE=true` switches on what exists for a public demo and has no
place on a merchant's resolver. It is off by default, and the resolver prints a
warning at startup when it is on.

| With demo mode on | Why it is off by default |
| --- | --- |
| `POST /demo/offers` creates an offer with a key generated on the server and returns the private key | An offer's key should never be held by the resolver |
| `POST` and `GET /demo/webhook-receiver`, a sample webhook inbox (last 50 deliveries, 64 KiB each, no request headers kept) | Unauthenticated writes |
| `RESOLVER_PUBLIC_OPERATOR_ACCESS=true` gives every visitor the `manage` scope, with no sign-in | It makes every `read` and `manage` route public |
| Anonymous `POST /offers/:offer_id/check` calls run route checks on `PAYER_FIBER_RPC_URL` | They run on the operator's own payer node and report its channels |

`RESOLVER_PUBLIC_OPERATOR_ACCESS` is ignored, with a warning in the log, unless
demo mode is on. Visitors given the `manage` scope this way get no cookie and
nothing is stored for them. They get no `admin` route (keys, ending sessions,
marking a real invoice paid), and none of what only a key or session sees:
health details and freedom from the read limit.

## Operator Keys

`RESOLVER_API_KEY` is the root key. It has the `admin` scope, is never stored,
and is compared in memory, so sent in a header it still works while the
database is down. Use it to make a named key for each person or system that
needs access, with the lowest scope that does the job.

Named keys are for one merchant's own people and systems. One resolver serves
one merchant node ([Live Fiber RPC](#live-fiber-rpc)); a named key is not a
tenant account.

### Scopes

| Scope | What it allows | Give it to |
| --- | --- | --- |
| `read` | Every operator read: offer lists, resolutions, reconciliation exports, webhooks and their events, the recurrence summary, `GET /diagnostics`, `GET /topology` | Accounting and monitoring |
| `manage` | `read`, plus every change: registering offers, Fiber Addresses, switching offers off and on, settlement sync, status changes, webhooks and deliveries | The shop's backend |
| `admin` | `manage`, plus making, listing and revoking keys, ending every session, and marking a real invoice received or paid by hand | The people who manage keys |

Setting a resolution to `invoice_received` or `invoice_paid` by hand needs
`admin`, unless the invoice is a mock (the demo's "Mark paid"). A `manage` key
is what a shop's backend holds, and a "paid" set with it would send a genuine
signed `invoice.paid` webhook for money that never arrived. The other manual
outcomes (cancelled, failed, expired) need `manage`.

A missing or bad key or cookie answers `401 UNAUTHORIZED`. A valid one with too
low a scope answers `403 INSUFFICIENT_SCOPE`, with `required_scope` and `scope`
in `details`. A key or cookie that does not check out is remembered for a
minute: sending it again costs no lookup and counts once, and a dead session
cookie is cleared in the response. Once an address has sent more than 20
different bad keys or cookies within one rate-limit window, new ones from it
get `429 RATE_LIMITED` on operator routes, without a lookup, until the window
ends. Keys and sessions already seen working from that address are still
served and still checked, so a shop backend behind the same NAT as a
misbehaving client keeps working. If the
database cannot check a named key or a session, nothing is granted: operator
routes answer `503 AUTH_UNAVAILABLE`, which can be retried.

### Making, listing and revoking keys

Each of these needs an admin key, which at first is `RESOLVER_API_KEY`. Over
HTTP:

```bash
curl -sS -X POST https://offers.merchant.example/operator/keys \
  -H "authorization: Bearer $RESOLVER_API_KEY" \
  -H 'content-type: application/json' \
  --data '{"name":"shop backend","scope":"manage"}'
```

With the CLI, which takes the key from `RESOLVER_API_KEY` or `--api-key`:

```bash
fiber-offers keys create --name "shop backend" --scope manage
fiber-offers keys create --name accounting --scope read --expires-at 2027-06-30T00:00:00Z
fiber-offers keys list
fiber-offers keys revoke KEY_ID
```

- `name` is 1 to 64 letters, numbers, spaces, dots, underscores or dashes,
  starting with a letter or number. `scope` is `read`, `manage` or `admin`.
  `expires_at` is optional and must be in the future; the key stops working by
  itself then.
- The answer, `201 { key, token }`, is the only place the token appears. The
  resolver keeps a SHA-256 hash of it, never the token, and cannot show it
  again. Store it straight away where it will be used. It is sent exactly like
  `RESOLVER_API_KEY`, as `Authorization: Bearer` or `x-api-key`.
- `GET /operator/keys` lists `RESOLVER_API_KEY` first (`id: "key_env"`,
  `from_environment: true`), then every named key, revoked ones included, with
  who made it, when, its expiry, when it was revoked and by whom, when it was
  last used, and whether it is `usable`. It never shows a token or a hash.
- `DELETE /operator/keys/:key_id` revokes a key. Revoking it again is not an
  error. `key_env` cannot be revoked (`409 ENV_KEY_NOT_REVOCABLE`): change
  `RESOLVER_API_KEY` instead, as below.

A revoked or expired key stops working on every replica at its next request,
because nothing is cached, and the sessions opened with it end with it.

Keys can be made only once `RESOLVER_API_KEY` is set. On an open resolver
`POST /operator/keys` answers `409 AUTH_NOT_CONFIGURED`, so the first caller
cannot choose the keys.

### Rotating a key

There is no rotate endpoint, because one would cut the old key off before the
new one is in place. Rotate in three steps:

1. Make a new key with the same name and scope.
2. Deploy it everywhere the old one is used.
3. Watch the old key's `last_used_at` in `fiber-offers keys list`. When it
   stops moving, revoke the old key.

`last_used_at` is updated at most once a minute, so give it a few minutes
before deciding it has stopped.

### Changing RESOLVER_API_KEY

Set the new value on every replica and restart them together. Sessions opened
with the old value end: each one carries a fingerprint of the value it was
opened with, so a replica with a different value refuses it. Replicas that
restart at different times would refuse each other's sessions until they all
have the new value. Named keys, and the sessions opened with them, are not
affected.

Anything that still sends the old value is refused once its replica restarts.
Give backends and scripts named keys, so a change of `RESOLVER_API_KEY` touches
only the people who hold it.

### Sign-in sessions

The browser workspace signs in with `POST /operator/session` and
`{ "api_key": "..." }`, either `RESOLVER_API_KEY` or a named key. The session
has that key's scope. The key is held only in the login form long enough for
that exchange and is never written to browser storage. Each client may try 10
times per rate-limit window.

The resolver stores sessions, in PostgreSQL or in the file store. The cookie
holds a session ID and a secret, and only a hash of the secret is kept. A
session lasts `RESOLVER_ADMIN_SESSION_TTL_SECONDS` from sign-in (default
`28800`, eight hours) and is valid only while it has not been ended and its key
still works. Any replica accepts a session opened on another. Expired sessions
are removed when a new one is opened.

The cookie is `HttpOnly; SameSite=Strict; Path=/`. On an `https` resolver it is
also `Secure` and named `__Host-fiber_offers_operator`, so a page on a sibling
subdomain cannot set it; on plain `http` it is `fiber_offers_operator`.

A change (any method but `GET` and `HEAD`) made with the cookie must come from
the resolver's own pages. The browser's `Sec-Fetch-Site` header must say
`same-origin`, or, from a browser that does not send it, `Origin` must equal
the resolver's origin (`RESOLVER_PUBLIC_URL` when set). Otherwise the answer is
`403 CROSS_SITE_REQUEST`. Requests that carry a key in a header are not
affected.

Signing out (`DELETE /operator/session`) ends the session on the resolver, so a
copied cookie stops working too. An admin can end every open session at once
with `DELETE /operator/sessions`, which answers `200 { ended }` with how many.
An ended session stops working on every replica at its next request.

### The operator log

Every change an operator makes is written to the resolver's log as one JSON
line (see [Logs](#logs)):

```text
{"at":"2026-11-30T10:15:00.000Z","level":"info","event":"operator_action","request_id":"6f1c...","action":"POST /offers/:offerId/disable","key_id":"key_...","key_name":"shop backend","via":"key","client":"203.0.113.7","params":{"offerId":"0x..."},"status":200}
```

`via` is `key`, `session`, `public` (a demo visitor) or `open` (no
`RESOLVER_API_KEY`). `client` is the client address, read as for rate limits.
Signing in is logged with `action: "session.opened"`. Reads and refused
requests are not logged. These lines are the audit trail of who changed what:
keep the resolver's logs (`docker compose logs` shows them) for as long as you
need to answer that.

### Upgrading from a single API key

- Migration `008_operator_keys_sessions_and_offer_disable.sql` adds the tables
  for keys and sessions and the record of an offer switched off. Compose runs
  it in its `migrate` service. A single process on PostgreSQL runs
  `npm run db:migrate` before it starts. The JSON file store needs nothing: a
  file written by an earlier version still loads.
- Session cookies issued before the upgrade no longer verify. Everyone signs in
  once more.
- `RESOLVER_API_KEY` works as before, in the same headers, and the production
  checks are unchanged.
- Setting a resolution to `invoice_received` or `invoice_paid` by hand now
  needs `admin`, except for mock invoices. `RESOLVER_API_KEY` has it; a backend
  moved to a `manage` key is refused with `403 INSUFFICIENT_SCOPE`.
- The status history records every manual change with `source: "manual"`. A
  `source` the caller sends is kept as `details.reported_source`.
- Recurrence status says `revoked: true` only for a signed revocation. The new
  `disabled` is true while the offer cannot be paid, for either reason.
- On a demo resolver with public operator access, visitors get the `manage`
  scope instead of a cookie with full access.

## Switching an Offer Off

A key or session with the `manage` scope can switch an offer off, so that it
takes no invoice requests, and on again:

```bash
fiber-offers disable OFFER_ID --reason "price changed"
fiber-offers enable OFFER_ID
```

Over HTTP these are `POST /offers/:offer_id/disable`, with an optional
`{ "reason" }` of up to 200 characters, and `POST /offers/:offer_id/enable`.

| | Switching off | Revoking |
| --- | --- | --- |
| Authorised by | A key or session with the `manage` scope | A signature from the offer's own lifecycle key |
| Undone | With `enable` | Never |
| Recorded as | `operator_disabled`: when, by which key, and the reason | `revoked_at` and the signed `revocation` |
| A payer's invoice request gets | `410 OFFER_DISABLED` | `410 OFFER_REVOKED` |

Switching off needs no lifecycle key, so it is the way to stop an offer whose
key is lost. Switching off an offer that is already off keeps the first
record. The offer's key can still revoke an offer that is switched off; a
revoked offer cannot be switched off or on (`409 OFFER_REVOKED`).

Neither cancels an invoice already issued. One issued before the switch stays
payable until it expires, at most `FIBER_INVOICE_TTL_SECONDS` after it was
issued (default `900`); the switch stops new ones.

Payers see `disabled: true` on the offer and an `offer_state` check that fails
with `OFFER_DISABLED`. `GET /offers/:offer_id` adds who switched it off and why
(`operator_disabled`) only for a caller with a key or session.

## Docker

The Compose stack needs Docker Engine 25 or newer, with its Compose plugin.
While a service starts, its health check runs every second
(`start_interval`), so the services waiting for it start sooner and the stack
serves in about 5 seconds instead of 20. An older engine has no such setting
and refuses to start the stack: `can't set healthcheck.start_interval as
feature require Docker Engine v25 or later`. `docker version` shows which one
you have. Running the image on its own has no such requirement.

For a local stack, with the example secrets:

```bash
NODE_ENV=development docker compose up --build
```

For production, supply real secrets (`fiber-offers init` writes them to `.env`)
and add the production overrides:

```bash
docker compose -f docker-compose.yml -f docker-compose.production.yml up -d --build
```

### Published images

`.github/workflows/image.yml` builds the image from a commit, when started by
hand, and publishes it to `ghcr.io/leothatguy/fiber-offers`, tagged with that
commit's SHA. GitHub signs a build provenance attestation for it, saying which
workflow built it from which commit. To use a published image instead of
building one, pin its digest, never a tag, and check where it came from first:

```bash
gh attestation verify oci://ghcr.io/leothatguy/fiber-offers@sha256:<digest> --repo leothatguy/fiber-offers
```

The public demo at <https://fiber-offers.leothatguy.me> runs a published image,
pulled by digest.

### Production startup checks

With `NODE_ENV=production` the resolver and the queue worker refuse to start,
and say why, unless all of these hold:

| Setting | Requirement |
| --- | --- |
| `RESOLVER_API_KEY` | Set, at least 24 characters, not an example value. Without it every operator endpoint is open. |
| `RESOLVER_SECRET_ENCRYPTION_KEY` | Set, at least 32 characters, not an example value. Without it webhook secrets are stored in plaintext. |
| `RESOLVER_PUBLIC_URL` | Set, and `https` unless it is a localhost address. |
| `DATABASE_URL` | Set, without an example password. To run a single process on the JSON file store instead, set `RESOLVER_ALLOW_JSON_STORE=true`. |

`docker-compose.production.yml` also makes Compose itself stop when one of the
secrets is missing. The base file keeps example values so a local stack starts
with no setup; they are refused in production.

Open:

```text
http://localhost:8787
```

The Compose stack runs two resolver API replicas behind Nginx, one PostgreSQL
instance, one Redis instance, a one-shot migration service, and a BullMQ worker.
PostgreSQL and Redis data use separate named volumes.

`RESOLVER_SECRET_ENCRYPTION_KEY` must be identical on every API and worker
replica and remain stable across restarts. Simply changing the value makes
existing webhook secrets undecryptable; change it with the procedure below.

### The container user

Every process in the image runs as the unprivileged `node` user (uid 1000),
not as root. It can write in two places: the directory of the file store
(`/app/apps/resolver/data`) and the directory in which the RPC relay keeps its
socket (`/run/fiber-rpc`). A new volume mounted at either gets the right owner
by itself.

Upgrading from an image that ran as root:

- **The Compose stack** needs nothing done. The relay's socket now lives in a
  new volume, `fiber-rpc-relay`. The old one, `fiber-rpc-socket`, held only a
  socket, is no longer used, and can be removed with `docker volume rm`.
- **A file store kept in a volume or a bind mount** still belongs to root, and
  the resolver stops at start with a permission error. Hand it over once:

  ```bash
  docker run --rm --user root -v YOUR_VOLUME:/app/apps/resolver/data IMAGE \
    chown -R node:node /app/apps/resolver/data
  ```

### Checking a running resolver

`npm run resolver:check -- --url URL [--api-key KEY]` uses a resolver from the
outside, as a merchant and a wallet would: it registers an offer signed on the
spot, finds it by Fiber Address, requests invoices, repeats a request with the
same idempotency key, revokes the offer, and confirms that operator routes are
closed without the key. It needs a resolver that issues mock invoices
(`FIBER_INVOICE_MODE=mock`), so it suits a staging stack, not a resolver with a
real node. Without `--api-key` it uses `RESOLVER_API_KEY` from its
environment, which keeps the key off the command line. The script is in the
image too, where that variable is already set:

```bash
docker compose exec fiber-offers node scripts/running-resolver-check.js \
  --url http://127.0.0.1:8787
```

CI runs it against the image on its own and against the whole Compose stack
(`.github/workflows/docker.yml`).

### Secret encryption and key rotation

Webhook signing secrets are stored as `enc:v2:<salt>:<iv>:<tag>:<ciphertext>`:
AES-256-GCM under a key derived from `RESOLVER_SECRET_ENCRYPTION_KEY` with
scrypt and the salt stored beside the value. Someone holding a copy of the
database cannot test guesses at the configured key cheaply.

To change the key:

1. Set `RESOLVER_SECRET_ENCRYPTION_KEY` to the new key and
   `RESOLVER_SECRET_ENCRYPTION_KEY_PREVIOUS` to the old one on every API and
   worker replica, and restart them together. They now read secrets under
   either key and write under the new one.
2. Run `npm run secrets:rotate` with the same two variables (and
   `DATABASE_URL`). It rewrites every stored secret under the new key, checks
   that each one reads back with the new key alone, and prints how many it
   rewrote. With PostgreSQL this is one transaction: on any failure nothing is
   changed.
3. Remove `RESOLVER_SECRET_ENCRYPTION_KEY_PREVIOUS` and restart.

Restart replicas together in step 1: a replica still on the old key alone
cannot read a secret another replica has already written under the new one, and
its webhook deliveries for that secret fail until it restarts (they are retried).

Upgrading from a version that wrote `enc:v1:` values: those are still read, and
new values are written as `enc:v2:`. Upgrade every replica together (an older
replica cannot read `enc:v2:`), then run `npm run secrets:rotate` once, with no
previous key, to rewrite the old values. The same command encrypts secrets that
were stored as plaintext before a key was configured.

Compose defaults to live Fiber RPC mode. `fiber-rpc-host-relay` reaches the host's
loopback FNN at `127.0.0.1:8227` and writes through a private shared Unix socket;
`fiber-rpc-proxy` exposes the other side only inside the Compose network. This
preserves the node's loopback-only RPC listener without opening a host RPC port.
Override `FIBER_RPC_URL` for a different private endpoint, or set
`FIBER_RPC_HOST` and `FIBER_RPC_PORT` for another host-local address.

Start the merchant Fiber node before the resolver stack. The default relay expects
its JSON-RPC endpoint on host loopback at `127.0.0.1:8227`; verify `node_info`
first, then start Fiber Offers:

```bash
curl -sS -X POST http://127.0.0.1:8227 \
  -H 'content-type: application/json' \
  --data '{"jsonrpc":"2.0","id":1,"method":"node_info","params":[]}'

docker compose up -d --build
```

A payer node is not part of the merchant deployment. Configure a separate payer
RPC only for controlled topology and end-to-end tests.

`GET /health` checks PostgreSQL, Redis, and the configured invoice source, and
returns `503` when one of them is down (in live mode, when FNN cannot be
reached). Anonymous callers get `ok`, `service` and `invoice_mode` only; with
a key or session the response also names the failing dependency and the node.
One probe answers health checks for five seconds, so they cannot be used to
load the node. An uptime monitor may ask with `HEAD` instead: the status is the
same, without the body. `GET /diagnostics` (the `read` scope) has the detailed
peer and channel report.

Scale API or worker processes independently:

```bash
docker compose up --build --scale fiber-offers=4 --scale worker=2
```

All API replicas are stateless. PostgreSQL owns offer, address, resolution,
idempotency, recurrence-cycle, webhook, outbox, operator key and sign-in session
state. Redis owns distributed rate-limit counters and BullMQ scheduling state.

## TLS and post-quantum key exchange

Serve the resolver over HTTPS. The included host configuration,
[`deploy/nginx-host-https.conf`](../deploy/nginx-host-https.conf), terminates
TLS in front of the Compose gateway with a Let's Encrypt certificate.

It also prefers the hybrid post-quantum key exchange X25519MLKEM768
([RFC 10024](https://www.rfc-editor.org/rfc/rfc10024)): an X25519 exchange and
an ML-KEM-768 encapsulation, combined, so the session keys stay secret unless
both are broken. Anyone can record encrypted traffic today and keep it until a
quantum computer can break X25519; what a resolver's traffic reveals (who asks
to pay which offer, how much, and when) should not become readable then.

```nginx
ssl_ecdh_curve X25519MLKEM768:X25519:prime256v1:secp384r1;
```

- **It needs OpenSSL 3.5 or newer** on the host. Check with `openssl version`.
  With an older OpenSSL, `nginx -t` refuses the line; upgrade, or remove
  `X25519MLKEM768:` until you can. Amazon Linux 2023 ships OpenSSL 3.5 from
  release 2023.10.20260330. If a check below still shows X25519 there, apply
  the system's post-quantum policy, `sudo update-crypto-policies --set DEFAULT:PQ`,
  as [AWS describes](https://docs.aws.amazon.com/linux/al2023/ug/crypto-policies-pq.html).
- **Clients pick it on their own.** Chrome 131, Firefox 132, Safari 26, and
  Node.js 22.20 and 24.5 or newer (the versions this project supports) offer it
  by default. A client without it falls back to X25519, so nothing breaks.
- **Check what a client gets.** `openssl s_client -connect offers.merchant.example:443 -groups X25519MLKEM768 </dev/null`
  should show `Negotiated TLS1.3 group: X25519MLKEM768`. In nginx's access log
  the variable `$ssl_curve` names the group of each connection.
- **The resolver's own connections** (webhooks to merchants, a remote Fiber RPC
  over HTTPS) go out through Node.js, which offers the hybrid group by default.
  The image runs Node.js 24, and CI checks that it does.
- **Certificates are still classical.** No public certificate authority issues
  post-quantum certificates yet. A certificate only has to resist forgery while
  it is valid, so this matters once quantum computers exist, not before;
  [Let's Encrypt plans](https://letsencrypt.org/2026/06/03/pq-certs) are the
  thing to follow.

## Public URL and reverse proxies

Set `RESOLVER_PUBLIC_URL` to the address others reach the resolver at. Every link
it returns (payment links, Fiber Addresses, QR payloads, webhook payloads) uses
that value, and no request header can change it. Without it, links follow the
`Host` header of each request, which is only suitable for local development.

Rate limits are per client address. Behind reverse proxies the resolver reads
that address from `X-Forwarded-For`, counting `RESOLVER_TRUSTED_PROXY_HOPS`
entries from the right, because each proxy appends the address it received the
request from and anything further left is whatever the client chose to send:

| Deployment | `RESOLVER_TRUSTED_PROXY_HOPS` |
| --- | --- |
| Clients connect straight to the resolver | `0` (default; the header is ignored) |
| The bundled Compose gateway only | `1` (Compose default) |
| Host Nginx in front of the Compose gateway | `2` (set by `docker-compose.production.yml`) |

A value that is too high lets a client choose its own address and evade the
limits; a value that is too low limits your proxy instead of your clients.

Operator login, offer revocation and QR rendering are rate limited along with
readiness checks and invoice creation: `RESOLVER_RATE_LIMIT_MAX` requests
(default 120) per client and kind of request in each
`RESOLVER_RATE_LIMIT_WINDOW_MS` (default one minute). Public reads (an offer,
a resolution, a receipt, a Fiber Address lookup) get a looser limit of their
own, `RESOLVER_READ_RATE_LIMIT_MAX`, five times the other by default. A caller
with any valid key or session is not held to the read limit, so a merchant's
backend can read resolutions as fast as webhooks announce them. If the
limiter's Redis is unreachable, requests are served unlimited and the failure
is logged; set `RESOLVER_RATE_LIMIT_FAIL_OPEN=false` to answer `503` instead.

## Fallback resolvers

An offer can name up to four more resolvers besides its resolver URL, signed into
it as `extensions.fallback_resolvers` (specification 2.8). A wallet using the
SDK tries them in order when the resolver URL cannot be reached, does not answer
in time, or answers with a `5xx`. An offer then no longer depends on one host,
one domain or one proxy.

A fallback resolver is another copy of this resolver that payers can use in
place of the first. The specification (7.6) requires the same node and the
same records; in this resolver that means these settings:

| Setting | On every resolver of the merchant |
| --- | --- |
| `DATABASE_URL` | The same PostgreSQL database. The JSON file store cannot be shared |
| `FIBER_RPC_URL` and its credentials | The same Fiber node. Never run a second copy of the node itself |
| `FIBER_UDT_SCRIPTS` or `FIBER_UDT_SCRIPTS_FILE` | The same token scripts. Otherwise a fallback answers `422 ASSET_SCRIPT_NOT_CONFIGURED` for a token offer, and wallets do not move on from a `4xx` |
| `RESOLVER_SECRET_ENCRYPTION_KEY` | The same key, so each can read the webhook secrets the others stored |
| `RESOLVER_API_KEY` | The same key, so operator sign-ins work at each |
| `RESOLVER_PUBLIC_URL` | Its own address, the one listed in offers |
| `RESOLVER_FALLBACK_URLS` | The same list of all of them |

Shared records are what make failover safe. An invoice request repeated at a
second resolver with the same idempotency key returns the invoice the first one
issued; a single-use offer paid through one resolver is used up at all of them;
a revocation or a switch-off at one is in force at all. A resolver with its own
database must not be listed: payers could pay a single-use offer once at each.

Put each resolver on a different host, and preferably behind a different domain
and network, or the list protects against little. What it cannot protect
against: every resolver needs the shared database and the merchant's node, so
an outage of either stops all of them (`503 RECIPIENT_UNAVAILABLE` from each).

```bash
# On the first resolver
RESOLVER_PUBLIC_URL=https://offers.merchant.example
RESOLVER_FALLBACK_URLS=https://offers.merchant.example,https://offers.merchant-backup.example

# On the second
RESOLVER_PUBLIC_URL=https://offers.merchant-backup.example
RESOLVER_FALLBACK_URLS=https://offers.merchant.example,https://offers.merchant-backup.example
```

The bundled Compose files start their own PostgreSQL container and give the
resolver its address; they do not read `DATABASE_URL` from `.env`. A second
stack started with them on another host therefore gets a new, empty database,
and payers who fail over to it are told the offer does not exist. Run a
fallback resolver from the image, or with `npm start`, with `DATABASE_URL` set
to the shared database (the first host's, reachable over a private network or
a tunnel, or a managed PostgreSQL that both use), and without the
`fiber-node` service of `docker-compose.production.yml`: the merchant's node
must run once.

Offers a resolver makes itself list the others from `RESOLVER_FALLBACK_URLS`,
leaving its own address out, and `fiber-offers create` reads the same variable
(or `--fallback-resolver`). Register each offer once; the others read it from
the database.

Keep the background workers running on every resolver. Webhooks are delivered
and invoices settled only by worker passes, so a worker on one host alone would
leave payments taken through the others unannounced while that host is down.
Several workers on one PostgreSQL database never claim the same work
([What a pass does](#what-a-pass-does)). With `REDIS_URL`, run the shared worker
of [Redis and BullMQ](#redis-and-bullmq) on more than one host for the same
reason. Rate limits are per resolver unless the resolvers share `REDIS_URL`.

The list is fixed when an offer is signed. A resolver added later appears only
in offers made after it; to move existing offers to it, make new ones and revoke
the old. Check each resolver from the outside with
`npm run resolver:check -- --url URL` on a staging stack.

## PostgreSQL

Set `DATABASE_URL` to select the PostgreSQL store. Without it, the resolver uses
the local JSON adapter for single-process development.

```bash
DATABASE_URL=postgresql://fiber_offers:secret@127.0.0.1:54320/fiber_offers \
npm run db:migrate
```

Migrations are ordered SQL files in `apps/resolver/migrations`. The migration
runner takes a PostgreSQL advisory lock, records applied filenames, and runs each
migration transactionally. Run migrations once before starting new API or worker
releases.

Invoice creation first reserves a resolution in a row-locked transaction. This
makes single-use enforcement, recurrence sequencing, and idempotency consistent
across replicas. Abandoned pending reservations expire after two minutes.

Size `DATABASE_POOL_MAX` per process so the total across API and worker replicas
stays below the database connection limit. Use PgBouncer when replica counts make
direct pools impractical.

## Backup and Restore

`scripts/database-backup.sh` backs up the resolver's PostgreSQL database and
restores it. A backup is one `pg_dump` archive streamed straight into
[age](https://age-encryption.org) and encrypted to a post-quantum key. The
plain dump never touches the disk, and a copy kept anywhere stays unreadable,
also to someone who stores it until quantum computers can break today's
public-key encryption. The test suite runs this procedure against PostgreSQL,
and the image workflow runs it against the Compose stack's database.

### What to keep, and where

| What | Where it is | How to keep it |
| --- | --- | --- |
| Offers, payment history, subscriptions, webhooks and their events, operator keys (hashed) and sessions | PostgreSQL | This script |
| `RESOLVER_SECRET_ENCRYPTION_KEY` | `.env` | Apart from the backups, for example in a password manager. Without it, the webhook signing secrets in a backup cannot be read, and every webhook needs a new secret |
| `RESOLVER_API_KEY`, `POSTGRES_PASSWORD` and the other settings | `.env` | With the encryption key |
| Rate-limit counters and job schedules | Redis | Nothing: they rebuild themselves |
| Each offer's own private key | The merchant's CLI, `.fiber-offers/keys` | See [Local files and backup](cli.md#local-files-and-backup) |
| The Fiber node's key and channels | `./fiber-node` | Not with this script; see below |

Never put back an old copy of the Fiber node once the node has run since it was
taken: a node that resumes from older channel states than its peers have seen
can lose those channels' funds. A copy of `./fiber-node` taken while the node is
stopped is safe to put back only before the node runs again, as in
[Upgrading the Fiber node](#upgrading-the-fiber-node).

### Keys

age 1.3 or newer makes hybrid post-quantum keys, ML-KEM-768 with X25519. Make
one on a machine you trust, not on the server:

```bash
age-keygen -pq -o fiber-offers-backup.key          # the identity: keep it offline, with a second copy apart
age-keygen -y fiber-offers-backup.key > backup-recipients.txt
```

Copy only `backup-recipients.txt` to the server. With it the server can
encrypt backups but cannot read them. age refuses to encrypt one file to both
post-quantum and classical recipients, so add only post-quantum ones.

### Making backups

From the repository's directory, with the Compose stack running:

```bash
BACKUP_DIR=/var/backups/fiber-offers \
BACKUP_RECIPIENTS_FILE=/etc/fiber-offers/backup-recipients.txt \
scripts/database-backup.sh backup
```

It uses `pg_dump` inside the `postgres` container, whose version always matches
the server's, and writes `fiber-offers-<UTC time>.dump.age`, readable by its
owner only. A backup that fails part way leaves nothing behind. After a good
one, backups older than `BACKUP_KEEP_DAYS` (default 14; `0` keeps them all) are
removed. For a database outside Compose, such as a managed one, set
`DATABASE_URL`; `pg_dump` and `pg_restore` on the machine must then be at least
the server's major version.

Run it daily, and copy the backups off the server. Encrypted, they can go
anywhere:

```cron
17 3 * * * cd /srv/fiber-offers && BACKUP_DIR=/var/backups/fiber-offers BACKUP_RECIPIENTS_FILE=/etc/fiber-offers/backup-recipients.txt scripts/database-backup.sh backup >> /var/log/fiber-offers-backup.log 2>&1
47 3 * * * rclone copy /var/backups/fiber-offers offsite:fiber-offers-backups
```

`--unencrypted` writes a plain `.dump` instead, for a copy that never leaves
the server, such as one taken just before an upgrade.

A backup holds what the resolver knew when it was taken. After a restore, the
settlement pass asks the node about every invoice that was still open then, and
records the payments made since. Invoices issued after the backup are not in
it; their payments are in the Fiber node's own records.

### Restoring

1. Stop what writes to the database:
   `docker compose -f docker-compose.yml -f docker-compose.production.yml stop fiber-offers worker`.
2. With the identity on the machine, restore:

   ```bash
   BACKUP_IDENTITY_FILE=fiber-offers-backup.key \
   scripts/database-backup.sh restore --yes /var/backups/fiber-offers/fiber-offers-20261205T031700Z.dump.age
   ```

   The restore is one transaction: afterwards the database holds exactly what
   the backup holds, or, if anything failed, what it held before.
3. Start again: `docker compose -f docker-compose.yml -f docker-compose.production.yml up -d`.
   Compose runs the migrations first, so a backup from an earlier release is
   brought up to date.
4. Check the resolver as in [Checking a running resolver](#checking-a-running-resolver).

A backup restores cleanly over a database of the same release, or into an
empty one. To go back to a backup from an earlier release, empty the database
first (drop and create it), then restore and start.

### Restore drills

A backup that has never been restored cannot be relied on. Once a month, on a
machine with the identity, restore the latest backup into a scratch database
and look at it:

```bash
createdb fiber_offers_drill
DATABASE_URL=postgresql:///fiber_offers_drill BACKUP_IDENTITY_FILE=fiber-offers-backup.key \
  scripts/database-backup.sh restore --yes fiber-offers-20261205T031700Z.dump.age
psql fiber_offers_drill -c "SELECT count(*) FROM fiber_offers" -c "SELECT max(created_at) FROM fiber_resolutions"
dropdb fiber_offers_drill
```

The newest resolution should date from shortly before the backup.

## Redis and BullMQ

Set `REDIS_URL` to enable distributed rate limiting. API processes then leave
in-process polling disabled by default; run the shared worker separately:

```bash
DATABASE_URL=postgresql://fiber_offers:secret@127.0.0.1:54320/fiber_offers \
REDIS_URL=redis://127.0.0.1:63790 \
npm run worker
```

The Compose development ports default to loopback-only `54320` and `63790`.
Override them with `POSTGRES_PORT` and `REDIS_PORT`; managed deployments should
not publish either service publicly.

Run the cross-instance store checks against the Compose dependencies with:

```bash
TEST_DATABASE_URL=postgresql://fiber_offers:fiber_offers_dev@127.0.0.1:54320/fiber_offers \
TEST_REDIS_URL=redis://127.0.0.1:63790 \
npm run test:infra
```

These tests use independent PostgreSQL pools and Redis clients, and remove their
fixtures after completion.

BullMQ Job Schedulers enqueue settlement synchronization and webhook delivery
passes. Multiple workers may run for availability; BullMQ coordinates job claims,
and the underlying store operations remain retry-safe.

Recurring payment execution remains in the payer trust boundary through
`FiberRecurringPaymentScheduler`: the merchant resolver must never hold payer
payment authority. A wallet service that needs horizontal recurrence scheduling
should run that SDK scheduler with its own durable approval store and BullMQ queue.

## Upgrading the Fiber node

`docker-compose.production.yml` runs Fiber `0.10.1`, the release the live
end-to-end checks run against, pinned by image digest. Earlier versions of this
file ran `0.9.0-rc1`, a release candidate. To move a running node:

1. Stop the node: `docker compose -f docker-compose.yml -f docker-compose.production.yml stop fiber-node`.
2. Back up its directory, `./fiber-node`, which holds the key and the channel
   store. Keep the copy until the node has run on the new version for a while.
3. Take the new `docker-compose.production.yml` and `deploy/fiber/config.yml`.
   The config now finds the channel scripts by type ID, as the `0.10.1`
   release's own testnet config does, and lists RUSD in `udt_whitelist` so the
   node can take token payments. Copy it over the node's `config.yml`, keeping
   any address you changed in `announced_addrs`.
4. Start it: `... up -d fiber-node`, and read the first minutes of its log. Since
   `0.9.0`, Fiber migrates its own store between versions; if it refuses to
   start, restore the backup and follow the release notes.
5. Check it from the resolver's side: `npm run fiber:check` and the readiness
   route.

Channels: `0.10` speaks a new peer protocol. Channels opened before the upgrade
keep working, but a `0.10` node cannot open a new channel with a node older
than `0.10`, and Fiber asks for old channels to be closed and reopened, because
the next major release drops them. Plan that for any channel the node depends
on.

## Live Fiber RPC

```bash
FIBER_RPC_URL=http://127.0.0.1:8227 npm run fiber:check
FIBER_RPC_URL=http://127.0.0.1:8227 npm run dev
```

`FIBER_RPC_URL` is the merchant/payee node. It can use any port or a hosted private endpoint:

```bash
FIBER_RPC_URL=https://fiber-rpc.merchant.example \
FIBER_RPC_USERNAME=resolver \
FIBER_RPC_PASSWORD=secret \
npm run dev
```

The resolver reads the node's network from `node_info` on mainnet and testnet and refuses offers signed for a different one. On a private chain, set `FIBER_NETWORK=dev` so the same check applies. `FIBER_RPC_TIMEOUT_MS` (default `15000`) bounds every call to the node. The node's identity, chain and token list are read from `node_info` and reused for `FIBER_NODE_INFO_TTL_MS` (default `30000`; `0` asks every time), so an invoice request costs the node one call, not two; registering an offer always asks the node afresh. `FIBER_INVOICE_TTL_SECONDS` (default `900`) is how long each issued invoice stays payable.

One resolver serves one merchant node. The resolver is part of the merchant's own node stack, and its node is set in its configuration, never in a request. Hosting several merchants on one resolver is not a goal: it would put RPC access to each merchant's node in the hands of one operator. [Named keys](#operator-keys) are for the people and systems of that one merchant, not for tenants.

### Inbound liquidity

A payment reaches the merchant only if one of its node's channel partners
holds enough on its side of a channel. That balance is the node's inbound
liquidity, and every payment received uses some of it up. When it runs out,
the resolver still issues invoices, but no payer can complete them.

Set `FIBER_MIN_INBOUND_CKB` to the CKB the node should always be able to
receive, such as `200`. Below it, counting the node's ready, enabled CKB
channels, the resolver:

- reports `LOW_INBOUND_LIQUIDITY` in its health check and in
  `GET /diagnostics`;
- logs `inbound_liquidity_low` once, and `inbound_liquidity_restored` once
  when the node is back at the minimum ([Logs](#logs));
- exports the figures beside the minimum as [Metrics](#metrics), for the
  `FiberOffersInboundLiquidityLow` alert.

The resolver looks at the node's channels when `GET /health` is asked or the
metrics are scraped, at most every five seconds. To be alerted without
Prometheus, run the check from a timer or a cron job, where the resolver runs,
so it uses the resolver's own settings:

```bash
docker compose exec -T fiber-offers node scripts/inbound-liquidity-check.js
```

It prints one line of JSON and exits `0` when the node can receive the
minimum, `1` when it cannot, and `2` when it could not tell: no minimum set,
mock invoices, or a node or channel list that could not be read. With systemd,
for example:

```ini
# /etc/systemd/system/fiber-offers-inbound-check.service
[Service]
Type=oneshot
WorkingDirectory=/srv/fiber-offers
ExecStart=/usr/bin/docker compose exec -T fiber-offers node scripts/inbound-liquidity-check.js

# /etc/systemd/system/fiber-offers-inbound-check.timer
[Timer]
OnCalendar=hourly
Persistent=true

[Install]
WantedBy=timers.target
```

A run that exits non-zero leaves the service failed, which
`systemctl --failed` and any unit monitor show.

Only CKB has a minimum. Token channels are measured too, per token, in the
metrics and in `GET /diagnostics`.

To add inbound liquidity, have another node open a channel to the merchant's
node; the node accepts channels funded with at least its
`open_channel_auto_accept_min_ckb_funding_amount`. Or open a channel to a
public node that adds funds of its own: Fiber's official testnet nodes add
250 CKB. Paying out through the node also frees inbound on the channels it
pays through.

### Token (UDT and RGB++) offers

An offer names a token by `type_script_hash`. To mint a token invoice the
resolver needs the token's full CKB type script, which it sends to the node as
`udt_type_script`. It finds scripts in three places:

- `FIBER_UDT_SCRIPTS`, a JSON array of `{ "name", "code_hash", "hash_type", "args" }`;
- `FIBER_UDT_SCRIPTS_FILE`, a path to a file with the same array;
- the node's own UDT whitelist (`node_info.udt_cfg_infos`), for entries that
  give one exact script rather than an `args` pattern.

Every script is hashed when it is loaded, so a mistyped entry cannot serve a
different token than the one an offer signed. A configuration error stops the
resolver at startup. The node must also whitelist the token (`udt_whitelist` in
its own configuration) and hold a channel in it.

Registering an offer for a token the resolver has no script for fails with
`422 ASSET_SCRIPT_NOT_CONFIGURED`. `GET /diagnostics` lists the tokens it can
serve under `invoice_source.assets.udt`.

With Docker, point `FIBER_RPC_URL` at the host or service address reachable from the container. The payer node is not resolver configuration: each payer wallet uses its own node to dry-run and send the invoice. Set `PAYER_FIBER_RPC_URL` only in controlled topology or E2E test environments.

## The File Store

Without `DATABASE_URL` the resolver keeps everything in one JSON file, at
`RESOLVER_DATA_PATH` (by default `apps/resolver/data/offers.json`). It suits a
single process on one machine. In production it must be asked for with
`RESOLVER_ALLOW_JSON_STORE=true`; use PostgreSQL for more than one replica or a
separate worker.

- Each change replaces the file in one step: the new contents are written to a
  temporary file beside it, flushed to disk, then renamed over it. A crash or a
  full disk leaves the previous file whole.
- The file is readable only by the resolver's user (mode `0600`).
- A file that is not valid JSON stops the resolver with `STORE_FILE_CORRUPT`
  instead of being replaced by an empty store. Restore it from a backup.
- Back the file up by copying it; a copy is always a complete, consistent store.

## Stopping and Restarting

On `SIGTERM` or `SIGINT` the resolver and the worker stop taking new
connections, answer the requests already in progress, let a background pass
that is running finish, flush pending writes, close the database and Redis
connections, and exit with status 0. Requests still unanswered after
`RESOLVER_SHUTDOWN_TIMEOUT_MS` (default 8000) are cut off, so the process is
gone before Docker's ten-second kill. The image starts Node directly so the
signal reaches it.

A payer whose request was cut off can retry it with the same idempotency key
and gets the same invoice.

## Logs

The resolver and the worker write their logs to standard output, and errors to
standard error, as one JSON object per line. `docker compose logs fiber-offers
worker` shows them. Every line starts with the same fields:

| Field | Meaning |
| --- | --- |
| `at` | When, as an ISO time |
| `level` | `info`, `warn` or `error` |
| `event` | What happened; see the table below |
| `request_id` | The request the line was written for. Absent from background passes and from the process's own messages |

The event's own fields follow. A line about an error has an `error` object:
its `name`, `code`, `kind` (for Fiber RPC failures), `message` and `stack`,
and the `cause` when there is one.

| Event | Level | Written when |
| --- | --- | --- |
| `http_request` | info | A request was answered: `method`, `route` (the pattern, such as `POST /offers/:offerId/invoice`, or `unmatched`), `status`, `duration_ms`, and `aborted` when the client left first |
| `fiber_offer_resolution` | info | An invoice request was served or failed: `outcome`, `offer_id`, the amount and asset, `duration_ms` |
| `operator_action` | info | An operator changed something; see [The operator log](#the-operator-log) |
| `request_failed` | error | A request failed with a `5xx` the resolver did not expect |
| `invoice_request_failed` | error | The Fiber node failed an invoice request in a way the resolver could not classify |
| `background_pass_failed` | error | A settlement or webhook pass failed: `worker` names it |
| `rate_limiter_unavailable` | error | Redis could not be asked; `fail_open` says whether requests went on unlimited or were refused |
| `credential_lookup_failed` | error | The store could not check a key or session, so the request was treated as signed out |
| `api_key_touch_failed` | error | A key's last-use time could not be recorded; the request itself went on |
| `inbound_liquidity_low`, `inbound_liquidity_restored` | warn, info | The node's CKB inbound liquidity fell under `FIBER_MIN_INBOUND_CKB`, or is back at it: `inbound_ckb`, `minimum_ckb`. Each is written once per change ([Inbound liquidity](#inbound-liquidity)) |
| `resolver_started`, `demo_mode_enabled`, `setting_ignored`, `startup_refused`, `shutdown_started`, `shutdown_failed` | | The resolver process started, warned about its settings, refused unsafe production settings, or stopped |
| `queue_worker_started`, `maintenance_job_completed`, `maintenance_job_failed`, `queue_worker_error`, `queue_worker_stopping` | | The worker's own life and each job it ran |

### Request IDs

Each request is logged under one ID, which the resolver also returns in the
`x-request-id` response header (see [Request IDs](resolver-api.md#request-ids)).
Wallets built on the SDK, the CLI and the workspace show it when a request
fails, so a report that quotes it leads to the request's lines:

```bash
docker compose logs --no-log-prefix fiber-offers | jq -c 'select(.request_id == "6f1c...")'
```

The resolver makes its own IDs, unless a trusted proxy sets `X-Request-Id`
(believed within `RESOLVER_TRUSTED_PROXY_HOPS`, like the forwarding headers).
The configurations in `deploy/` do: the host Nginx sets a new `$request_id` on
every request, replacing any the client sent, and the gateway passes it on. To
see the same ID in the host Nginx's access log, define a format with it in the
`http` block and use it in the server block:

```nginx
log_format fiber_offers '$remote_addr [$time_local] "$request" $status $request_time $request_id';
access_log /var/log/nginx/fiber-offers.access.log fiber_offers;
```

### What the log leaves out

- The access line names the route's pattern, never the path or query: a
  resolution ID in a path works as a password for that resolution and its
  receipt. It holds no body, no key and no client address. The proxy in front
  can log the address under the same request ID, if you want it.
- Pages, CORS preflights and health checks are left out unless they fail.
- `RESOLVER_ACCESS_LOG=false` turns the access line off, for example when the
  proxy's log is enough. The other lines are always written.

### Keeping logs

The Compose files rotate each container's log: at most five files of 10 MB.
To keep more, for instance the operator audit trail, forward the containers'
logs to a log store with a Docker logging driver or a collector that reads
JSON lines.

## Metrics

`GET /metrics` serves the resolver's metrics in the Prometheus text format,
which Prometheus, VictoriaMetrics, Grafana Alloy and the OpenTelemetry
collector scrape. It needs a key with the `read` scope, because request and
invoice counts are the merchant's business. Make a key for the scraper alone
([Operator Keys](#operator-keys)) and give it as a bearer token.

Counters and histograms belong to the process that serves them, since it
started. With several replicas, scrape each one, not the gateway, which would
answer from a different replica each time. Inside the Compose network the
service name resolves to every replica:

```yaml
scrape_configs:
  - job_name: fiber-offers
    metrics_path: /metrics
    authorization:
      type: Bearer
      credentials_file: /etc/prometheus/fiber-offers-read-key
    dns_sd_configs:
      - names: [fiber-offers]
        type: A
        port: 8787
```

The gauges read from the store (open invoices, webhook deliveries and their
lags) are the same on every replica; aggregate them with `max`.

| Metric | Type | What it measures |
| --- | --- | --- |
| `fiber_offers_resolver_info{version, invoice_mode}` | gauge | Always 1; the version and invoice mode in labels |
| `process_start_time_seconds` | gauge | When the process started |
| `fiber_offers_http_requests_total{route, code}` | counter | Requests answered, by route pattern (as in the access log) and status code, or `aborted` |
| `fiber_offers_http_request_duration_seconds{route}` | histogram | Time to answer, by route pattern |
| `fiber_offers_fiber_rpc_duration_seconds{operation}` | histogram | Time the merchant's Fiber node took: `create_invoice` is the invoice latency; `sync_invoice` is the settlement pass asking about an invoice; `probe` is the health check |
| `fiber_offers_fiber_rpc_errors_total{operation, kind}` | counter | Failed calls to the node, by `kind`: `timeout`, `transport`, `http`, `rpc`, `invalid_response`, or `other` for a failure outside the call |
| `fiber_offers_dependency_up{dependency}` | gauge | 1 or 0 for `store`, `rate_limiter` and `invoice_source` (the node), from the last health check. A scrape waits at most two seconds for a fresh one |
| `fiber_offers_open_invoices` | gauge | Invoices issued and still awaiting an outcome |
| `fiber_offers_settlement_lag_seconds` | gauge | The sync lag: how long the open invoice asked about longest ago has gone without the node being asked. Stays under a few settlement intervals while the pass keeps up |
| `fiber_offers_webhook_deliveries{state}` | gauge | The webhook backlog: deliveries `due` now, waiting for a retry (`retry_scheduled`), or given up on (`dead`) |
| `fiber_offers_webhook_delivery_lag_seconds` | gauge | How long the delivery due longest has been due |
| `fiber_offers_background_passes_total{worker, outcome}` | counter | Settlement and webhook passes this process ran, `ok` or `failed`. With `npm run worker`, the passes run in the worker, which serves no metrics; the lag gauges show whether it keeps up |
| `fiber_offers_rate_limiter_errors_total` | counter | Times Redis could not be asked, so requests went on unlimited or were refused (`RESOLVER_RATE_LIMIT_FAIL_OPEN`) |
| `fiber_offers_fiber_ready_channels{asset}` | gauge | The node's ready, enabled channels, by asset: `CKB`, or a token's name from `FIBER_UDT_SCRIPTS` or the node's whitelist, otherwise its type script hash |
| `fiber_offers_fiber_inbound_liquidity{asset}` | gauge | What the node can receive over those channels, in the asset's smallest unit (shannons for CKB); see [Inbound liquidity](#inbound-liquidity) |
| `fiber_offers_fiber_inbound_liquidity_largest_channel{asset}` | gauge | What the node's best single channel can receive: the largest payment one path can bring |
| `fiber_offers_fiber_inbound_liquidity_minimum{asset}` | gauge | `FIBER_MIN_INBOUND_CKB` in shannons, when it is set (`asset="CKB"`) |

No label holds a path, an ID or a client address, so the number of series
stays fixed however many offers and payers there are. The `asset` label takes
only the assets the node has channels in, which its token whitelist bounds.
Every replica reports the same node's channels; aggregate them with `max`. If the store cannot be
read, its gauges are left out of that scrape rather than kept at old values,
and the resolver logs `metrics_collect_failed`.

### Alerts

A starting point for Prometheus alerting rules. Adjust the thresholds to your
own intervals and traffic:

```yaml
groups:
  - name: fiber-offers
    rules:
      - alert: FiberOffersResolverDown
        expr: up{job="fiber-offers"} == 0
        for: 2m
      - alert: FiberOffersNodeUnreachable
        expr: max(fiber_offers_dependency_up{dependency="invoice_source"}) == 0
        for: 2m
        annotations:
          summary: The resolver cannot reach its Fiber node, so no invoice can be issued.
      - alert: FiberOffersStoreUnreachable
        expr: max(fiber_offers_dependency_up{dependency="store"}) == 0
        for: 1m
      - alert: FiberOffersInvoiceFailures
        expr: >
          sum(rate(fiber_offers_fiber_rpc_errors_total{operation="create_invoice"}[10m]))
            / sum(rate(fiber_offers_fiber_rpc_duration_seconds_count{operation="create_invoice"}[10m])) > 0.1
        for: 10m
      - alert: FiberOffersSlowInvoices
        expr: >
          histogram_quantile(0.95,
            sum by (le) (rate(fiber_offers_fiber_rpc_duration_seconds_bucket{operation="create_invoice"}[10m]))) > 5
        for: 10m
      - alert: FiberOffersSettlementBehind
        expr: max(fiber_offers_settlement_lag_seconds) > 300
        for: 5m
        annotations:
          summary: Payments are not being recognised; check the settlement pass or the worker.
      - alert: FiberOffersWebhooksBehind
        expr: max(fiber_offers_webhook_delivery_lag_seconds) > 900
        for: 5m
      - alert: FiberOffersWebhooksGivenUp
        expr: max(fiber_offers_webhook_deliveries{state="dead"}) > 0
        annotations:
          summary: Webhook deliveries were given up on; fix the endpoint, then deliver them again.
      - alert: FiberOffersRateLimiterFailing
        expr: increase(fiber_offers_rate_limiter_errors_total[5m]) > 0
      - alert: FiberOffersServerErrors
        expr: sum(rate(fiber_offers_http_requests_total{code=~"5.."}[5m])) > 0.05
        for: 10m
      - alert: FiberOffersInboundLiquidityLow
        expr: >
          max(fiber_offers_fiber_inbound_liquidity{asset="CKB"})
            < max(fiber_offers_fiber_inbound_liquidity_minimum{asset="CKB"})
        for: 15m
        annotations:
          summary: The merchant's node can receive less CKB than FIBER_MIN_INBOUND_CKB, so payments will soon fail.
      - alert: FiberOffersNoReadyChannels
        expr: max(fiber_offers_fiber_ready_channels{asset="CKB"}) == 0
        for: 15m
        annotations:
          summary: The merchant's node has no ready CKB channel, so it cannot be paid.
```

## Response Headers

The resolver sets these on every response itself, so they do not depend on the
proxy in front of it:

| Header | Value | Why |
| --- | --- | --- |
| `X-Content-Type-Options` | `nosniff` | A response is never treated as a type it did not declare |
| `Referrer-Policy` | `no-referrer` | Resolution and receipt URLs are readable by whoever holds them, so they must not reach other sites |
| `X-Frame-Options` | `DENY` | The operator console cannot be framed by another site |
| `Content-Security-Policy` | `default-src 'none'; frame-ancestors 'none'` on API responses; pages allow only their own scripts, styles and images | Nothing inline and nothing from another origin runs |
| `Strict-Transport-Security` | `max-age=31536000`, when the public URL is `https` | Browsers keep using HTTPS |
| `X-Request-Id` | The request's ID | Quoting it finds the request in the resolver's log; see [Logs](#logs) |

The pages contain no inline script or style, and a test keeps it that way. To
report a vulnerability, see [SECURITY.md](../SECURITY.md).

## Fiber RPC Access

The resolver calls five methods on the merchant node: `node_info`,
`new_invoice`, `get_invoice`, `list_peers` and `list_channels`. It never needs
to send a payment or manage a channel, so it should not hold credentials that
can.

Fiber checks RPC calls against a [Biscuit](https://www.biscuitsec.org/) token
when the node is started with `rpc.biscuit_public_key`; the token names what
its holder may do. Give the resolver a token with exactly this:

```datalog
read("node");
read("invoices");
write("invoices");
read("peers");
read("channels");
```

1. Create a key pair with `biscuit keypair` (see Fiber's
   `docs/biscuit-auth.md`). Keep the private key off the resolver host.
2. Put the public key in the node's `config.yml` and restart the node:

   ```yaml
   rpc:
     biscuit_public_key: "ed25519/<public key>"
   ```

3. Sign the token: `biscuit generate --private-key <private key> resolver.bc`,
   where `resolver.bc` holds the five lines above.
4. Set `FIBER_RPC_TOKEN=<token>` for the resolver and the worker.

With this token the resolver creates and tracks invoices and reports
diagnostics, while `send_payment`, `get_payment`, `open_channel`,
`shutdown_channel`, `connect_peer` and `graph_nodes` are refused with JSON-RPC
error `-32999 Unauthorized`. Each of the five permissions is needed: without
one, the node refuses the method that asks for it. `write("invoices")` also
covers `cancel_invoice` and `settle_invoice`; Fiber has no narrower permission.

This section is checked against a real node, on Fiber `v0.10.1` and then on
each new release. The live end-to-end run and `npm run fiber:compat-check`
each start a node with `rpc.biscuit_public_key`, sign tokens as above, and
hold the node and the resolver to what is written here
([Live Fiber Testing](live-fiber-testing.md#a-node-that-asks-for-a-token)).
The compatibility check runs weekly against the newest Fiber release.

If the node refuses the resolver's token, the request that needed the node
fails with `502 FIBER_RPC_UNAUTHORIZED` (not retryable): an invoice request, or
registering an offer, which asks the node who it is. That is so whether the
token is missing, signed with another key, or lacks the one permission the
call needs. A token refused outright also shows in `GET /diagnostics`, as a
node that is unreachable with cause `-32999`.

A node can also refuse a good token because it was too slow to check it. Fiber
allows a check 10 ms and has no setting for that (seen on `v0.10.1`), so a node
held up for a moment, as a container at its CPU limit is, answers `-32999
Unauthorized: Biscuit authorization timed out`. It has not run the call, so the
resolver, the worker and the SDK send it again, up to three times within
`FIBER_RPC_TIMEOUT_MS`. The node logs each refusal as `run_limit: Timeout`; a
few a day do no harm. If the node keeps refusing, an invoice request fails with
`503 RECIPIENT_UNAVAILABLE` (retryable) and `/health` answers `503`: give the
node more CPU.

`FIBER_RPC_USERNAME` and `FIBER_RPC_PASSWORD` send HTTP Basic credentials
instead, for a node behind a proxy that checks them. A Fiber node itself does
not understand them, and they cannot limit which methods are called. When a
token is set it is the one sent.

A payer node used for the optional topology checks takes its own token in
`PAYER_FIBER_RPC_TOKEN`. That one needs `write("payments")` for route dry-runs,
which is one more reason not to configure a payer node on a merchant's resolver.

## Webhook Targets

A webhook URL makes the resolver send requests from inside your network, so
with `RESOLVER_ALLOW_PRIVATE_WEBHOOKS=false` (the default in production) a
delivery can reach only a public address:

- When a webhook is registered, a URL that names a private target is refused
  with `400 INVALID_WEBHOOK_URL`: a loopback, private, link-local, carrier-NAT
  or unspecified address in any spelling (`0x7f.1`, `[::ffff:127.0.0.1]`), a
  single-label name such as `redis`, or `localhost`, `.local`, `.internal`.
- At every delivery the host name is resolved and each address it returns is
  checked again. If any of them is not public the delivery fails with
  `WEBHOOK_TARGET_PRIVATE`, and the connection can only be opened to an address
  that passed, so a name cannot resolve one way for the check and another way
  for the request.
- A redirect is never followed. It is recorded as a failed delivery
  (`WEBHOOK_REDIRECT_REFUSED`); register the final URL instead.
- Only the status code of the answer is recorded. The response body is not
  read, stored or returned. Migration `005` clears bodies stored by earlier
  versions.

Set `RESOLVER_ALLOW_PRIVATE_WEBHOOKS=true` only for local development, where
the receiver is on the same machine.

## Background Workers

Background workers are enabled in the standard live runtime. They poll Fiber invoice status and retry webhook deliveries without manual API calls:

```bash
RESOLVER_WORKERS_ENABLED=true \
RESOLVER_PUBLIC_URL=https://resolver.example.com \
FIBER_RPC_URL=http://127.0.0.1:8227 \
npm run dev
```

Useful controls, with their defaults:

```text
RESOLVER_WORKERS_RUN_ON_START=true
RESOLVER_SETTLEMENT_SYNC_INTERVAL_MS=3000
RESOLVER_SETTLEMENT_SYNC_BATCH_SIZE=200
RESOLVER_SETTLEMENT_SYNC_CONCURRENCY=8
RESOLVER_WEBHOOK_RETRY_INTERVAL_MS=30000
RESOLVER_WEBHOOK_BATCH_SIZE=50
RESOLVER_WEBHOOK_CONCURRENCY=5
RESOLVER_WEBHOOK_MAX_ATTEMPTS=8
RESOLVER_WEBHOOK_RETRY_MIN_AGE_MS=30000
RESOLVER_WEBHOOK_RETRY_MAX_DELAY_MS=3600000
RESOLVER_WEBHOOK_EVENT_RETENTION_DAYS=30
RESOLVER_WEBHOOK_TIMEOUT_MS=10000
RESOLVER_RATE_LIMIT_WINDOW_MS=60000
RESOLVER_RATE_LIMIT_MAX=120
```

Worker status is exposed in `GET /diagnostics`.

### What a pass does

Neither pass reads every offer. Each asks the store for what is due, a bounded
batch at a time, and goes on to the next batch while batches come back full and
it has time left, which is 80% of its interval. A pass that runs out of time
reports `has_more: true` and the next one carries on.

- **The settlement pass** (every `RESOLVER_SETTLEMENT_SYNC_INTERVAL_MS`) takes
  the invoices that still await an outcome, the ones it asked about longest ago
  first, `RESOLVER_SETTLEMENT_SYNC_BATCH_SIZE` at a time, and asks the node
  about `RESOLVER_SETTLEMENT_SYNC_CONCURRENCY` of them at once. An invoice with
  an outcome is never read again. With more invoices open than the node can
  answer for within one interval, each is simply asked about less often.
- **The delivery pass** (every `RESOLVER_WEBHOOK_RETRY_INTERVAL_MS`) takes the
  webhook deliveries that are due, `RESOLVER_WEBHOOK_BATCH_SIZE` at a time, and
  makes `RESOLVER_WEBHOOK_CONCURRENCY` at once. A failed delivery waits
  `RESOLVER_WEBHOOK_RETRY_MIN_AGE_MS`, then twice as long after each further
  failure, up to `RESOLVER_WEBHOOK_RETRY_MAX_DELAY_MS`. After
  `RESOLVER_WEBHOOK_MAX_ATTEMPTS` attempts it is marked `dead` and left for an
  operator ([Retries](resolver-api.md#retries)). The pass also removes events
  older than `RESOLVER_WEBHOOK_EVENT_RETENTION_DAYS` that have nothing left to
  deliver; `0` keeps them for ever.

With PostgreSQL, work is claimed: a worker takes rows with
`FOR UPDATE SKIP LOCKED`, an invoice it has asked about is not due again for
most of an interval, and a delivery is held under a lease until its answer is
recorded. Two workers, or the passes of two replicas, therefore never ask about
the same invoice twice in an interval or send the same delivery at once. If a
worker dies, its deliveries become due again when the lease runs out.

The interval-based workers inside the resolver are the no-Redis arrangement.
With several API replicas, prefer `npm run worker`: one place to look for the
passes' logs and status. Running the in-process workers on each replica is safe
with PostgreSQL, for the reason above, but each replica then spends connections
and time on passes.

A new event waits for the next delivery pass, so a webhook can arrive up to
`RESOLVER_WEBHOOK_RETRY_INTERVAL_MS` after the payment it reports. Lower the
interval if that matters.

## Hosted Demo Notes

For a public demo:

- deploy behind HTTPS;
- set `RESOLVER_DEMO_MODE=true` (see [Demo mode](#demo-mode)), and
  `RESOLVER_PUBLIC_OPERATOR_ACCESS=true` only if every visitor should get the
  `manage` scope in the operator workspace;
- use a testnet node with no funds you care about: demo mode lets visitors
  create offers and read the node's diagnostics;
- set `RESOLVER_API_KEY`, and give each person or system its own named key
  ([Operator Keys](#operator-keys));
- enter keys only in the workspace's unlock dialog or a trusted CLI/backend;
- set `RESOLVER_SECRET_ENCRYPTION_KEY` so webhook secrets are encrypted with AES-256-GCM on disk;
- keep `RESOLVER_ALLOW_PRIVATE_WEBHOOKS=false` so webhooks can reach public addresses only (see [Webhook Targets](#webhook-targets));
- keep the Fiber RPC endpoint private and continuously monitored;
- set `FIBER_MIN_INBOUND_CKB` and watch it ([Inbound liquidity](#inbound-liquidity)), so the demo does not quietly become unpayable;
- treat an unreachable Fiber node as an operational failure rather than silently switching to mock invoices;
- use managed PostgreSQL, or back up the database daily ([Backup and Restore](#backup-and-restore)); Redis holds nothing that needs a backup;
- terminate TLS at the ingress and restrict direct database, Redis, and Fiber RPC access.

## Production Hardening Still Needed

- Distributed tracing across the resolver, the worker and the Fiber node. Request IDs ([Logs](#logs)) and [Metrics](#metrics) cover correlation and health.
- Keys held in a secret manager rather than in `.env` files. Rotating them by hand is supported; see [Secret encryption and key rotation](#secret-encryption-and-key-rotation).
- Post-quantum TLS certificates, once public certificate authorities issue them (see [TLS and post-quantum key exchange](#tls-and-post-quantum-key-exchange)).
