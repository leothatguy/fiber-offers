# Architecture

## Components

```text
Browser Demo
  -> HTTP Gateway
      -> Resolver HTTP API replicas
      -> Protocol package
      -> PostgreSQL store
      -> Redis rate limits
      -> Invoice Adapter
          -> Fiber RPC invoices (standard runtime)
          -> Explicit mock invoices (automated tests)
      -> QR generator
      -> Webhook outbox and delivery
      -> Operator keys, scopes and sessions

BullMQ worker replicas
  -> Redis job schedulers
  -> PostgreSQL outbox and resolution state
  -> Fiber settlement polling / webhook delivery

SDK
  -> Resolver HTTP API
  -> Protocol package
```

## Request Flow

1. Merchant creates a signed offer.
2. Resolver checks `node_info`, binds the offer to its configured merchant node, and stores the encoded offer.
3. Payer opens payment link, scans QR, or resolves Fiber Address.
4. Wallet checks readiness.
5. Wallet requests a fresh invoice.
6. Resolver validates offer and request.
7. Resolver atomically reserves an invoice attempt in PostgreSQL.
8. Resolver creates the invoice through Fiber RPC and finalizes the reservation.
9. Background workers poll Fiber settlement state and emit webhook events into the outbox.
10. Merchant tracks status, receipts, and reconciliation exports.

## Node Ownership Boundary

- The resolver connects to one merchant/payee Fiber node through server-controlled configuration.
- The merchant node may be local, on a custom port, or hosted behind a private HTTPS endpoint.
- The payer uses its own wallet or Fiber node to dry-run and send the returned invoice. Its RPC endpoint is never required by the merchant resolver.
- `PAYER_FIBER_RPC_URL` is only for controlled topology and E2E fixtures where the operator owns both endpoints.
- A payment link contains the resolver and offer identity, not a node RPC URL or credential.
- The offer lifecycle key signs portable offer data and revocations. The resolver attests its binding to the Fiber node identity because FNN does not expose arbitrary message signing.
- An offer may list up to four fallback resolvers beside `resolver_url`. They are more copies of the same merchant's resolver, on the same node and the same PostgreSQL database, so a payer can move to the next one when a host or domain is down. They share the database and the node, so an outage of either stops all of them. See [Deployment](deployment.md#fallback-resolvers).
- One resolver serves one merchant node. The resolver is part of the merchant's own node stack, and each merchant runs their own. Hosting several merchants on one resolver is a non-goal: the resolver holds access to its node's invoice RPC, so a shared resolver would put RPC access to every merchant's node in the hands of one operator. Per-request arbitrary RPC URLs are intentionally unsupported.

## Operator Access

The operator is the merchant who runs the resolver. Three kinds of credential identify the operator, and each carries one of three scopes: `read` for the merchant's records, `manage` to change them as well, and `admin` to manage keys and sessions too.

- **Root key.** `RESOLVER_API_KEY` is set in the environment of every replica and has the `admin` scope. It is never stored and is compared in memory, so it works while the database is down. Production refuses to start without it. A resolver without it is open, as in local development: every caller is the operator.
- **Named keys.** An admin makes them for the merchant's people and systems, each with a name, a scope and an optional expiry. The resolver stores a SHA-256 hash of each key, never the key. Each request made with a named key checks the store, so a revoked or expired key stops working on every replica at the next request.
- **Sessions.** The dashboard exchanges a key for a session with that key's scope. The resolver stores the session; the browser's `HttpOnly` cookie holds its ID and a secret, and only a hash of the secret is stored. A session is valid while it is not ended, not expired, and its key still works. One opened with `RESOLVER_API_KEY` ends when that variable changes. A change made with the cookie must come from the resolver's own pages.

Each route states the scope it needs, and the dispatcher checks it before the handler runs. A credential the store cannot check grants nothing (`503 AUTH_UNAVAILABLE`). Every change an operator makes is logged as one JSON line naming the key. A demo resolver with public operator access gives each visitor the `manage` scope, never `admin`, and stores nothing per visitor.

Named keys separate the people and systems of one merchant, such as a shop backend with `manage` and accounting with `read`. They are not tenants.

## Data Model

### Offer

- `offer_id`
- signed offer payload
- encoded offer
- verified node-ownership record
- optional signed revocation record
- optional operator switch-off record (`operator_disabled`): when, which key, and why. Unlike the signed revocation it needs no offer key and can be undone
- created/updated timestamps

### Resolution

- `resolution_id`
- `offer_id`
- amount and asset
- invoice object
- status
- status history
- settlement metadata
- optional recurrence cycle and approval identifier

### Webhook

- `webhook_id`
- `offer_id`
- URL
- subscribed event types
- secret hint
- active or paused state
- created and updated timestamps

### Webhook Event

- `event_id`
- event type
- payload
- delivery records

### Operator Key

- `key_id`
- name and scope
- SHA-256 hash of the key
- the key that created it
- created, expiry, revocation and last-used timestamps

### Operator Session

- session ID
- the key it was opened with, and for `RESOLVER_API_KEY` a fingerprint of its value
- hash of the session secret
- expiry and end timestamps

## Production Hardening

The repository includes a PostgreSQL store, Redis distributed rate limits, BullMQ
maintenance workers, migrations, dependency health checks, and a horizontally
scaled Compose topology. A public production service should still add:

- centralized log aggregation and metrics;
- managed PostgreSQL/Redis backups;
- queue failure alerting and a dead-letter review process.

One resolver serves one merchant node, by design (see
[Node Ownership Boundary](#node-ownership-boundary)). The live
end-to-end check is `npm run fiber:e2e-check`
([Live Fiber testing](live-fiber-testing.md)); the specification is
[Fiber Offers v1](spec-v1.md).
