# Fiber Offers CLI Guide

This guide documents the public `@fiber-offers/cli` package and the installed
`fiber-offers` command.

## Install

```bash
npm install --global @fiber-offers/cli
fiber-offers --help
```

The CLI requires Node.js 22.20 or newer (24.5 or newer on Node 24). It produces JSON on standard output so
commands can be inspected by humans or piped into scripts.

You can also run a pinned version without a global install:

```bash
npx @fiber-offers/cli@0.2.0 --help
```

## What the CLI controls

The CLI is an independent merchant tool. It connects to:

1. the merchant's private Fiber node RPC;
2. the merchant's Fiber Offers resolver;
3. local protected lifecycle-key storage.

The CLI does not run a Fiber node or resolver by itself. A merchant using the
complete open-source deployment runs the resolver from this repository and
connects it to the same Fiber node that the CLI checks.

## Self-hosted merchant quick start

Clone the repository on the resolver host because Docker Compose, PostgreSQL,
Redis, the worker, and the dashboard are deployment applications rather than npm
libraries. Then generate the deployment configuration:

```bash
fiber-offers init \
  --resolver-url https://offers.merchant.example \
  --fiber-rpc-url http://127.0.0.1:8227
```

From the repository directory:

```bash
docker compose up -d --build
fiber-offers doctor
```

Create the first offer:

```bash
fiber-offers create \
  --description "Merchant checkout" \
  --amount 100000000 \
  --username merchant
```

One CKB is `100000000` shannons. CLI amount flags always use integer asset base
units, not decimal CKB.

## Configuration

Configuration precedence is:

1. command-line option;
2. value loaded from `--env-file` (default `.env`);
3. built-in local default.

| CLI option | Environment variable | Default |
| --- | --- | --- |
| `--resolver-url` | `RESOLVER_PUBLIC_URL` | `http://127.0.0.1:8787` |
| `--fiber-rpc-url` | `FIBER_HOST_RPC_URL` | `http://127.0.0.1:8227` or `FIBER_RPC_HOST`/`FIBER_RPC_PORT` |
| `--api-key` | `RESOLVER_API_KEY` | none |
| `--fallback-resolver`, repeated | `RESOLVER_FALLBACK_URLS`, separated by commas | none |
| `--env-file` | n/a | `.env` |
| `--keys-dir` | n/a | `.fiber-offers/keys` |

Prefer environment files over `--api-key` because command-line arguments may be
visible in process listings and shell history.

The key may be the resolver's root key, `RESOLVER_API_KEY`, or a named key made
with [`keys create`](#keys). Do not put a named key in the resolver's own
`.env`: Compose reads `RESOLVER_API_KEY` from there as the root key. A named key
works only within its scope:

| Commands | Scope needed |
| --- | --- |
| `list` | `read` |
| `create`, `register`, `disable`, `enable` | `manage` |
| `keys` | `admin` |

`RESOLVER_API_KEY` has the `admin` scope, which covers the other two. `revoke`
needs no resolver key at all: it is signed with the offer's own key.

## `init`

```bash
fiber-offers init \
  --resolver-url https://offers.merchant.example \
  --fiber-rpc-url http://127.0.0.1:8227
```

`init` creates:

- `.env` with a random PostgreSQL password, root resolver key
  (`RESOLVER_API_KEY`), and encryption key;
- Fiber RPC and public resolver configuration;
- `.fiber-offers/keys/` for lifecycle records;
- `.fiber-offers/.gitignore` to prevent key commits.

The environment file is written with mode `0600`; the key directory uses
`0700`. Existing `.env` files are not overwritten unless `--force` is supplied.
Do not use `--force` casually on an active deployment: rotating database and
encryption values requires a coordinated migration.

## `doctor`

```bash
fiber-offers doctor
```

The command checks:

- resolver health;
- direct `node_info` access to the merchant Fiber node;
- the node ID reported by the resolver;
- whether the CLI and resolver are connected to the same merchant node;
- peer and channel counts.

A healthy HTTP resolver is not enough. `same_node` must be true before creating
merchant offers.

If the node's RPC requires a Biscuit token, set `FIBER_RPC_TOKEN` in the
environment (or the `.env` file the CLI loads). `doctor` and `create` send it
to the node, and only to the node. `create` needs `read("node")`.

The resolver names the node behind it to operators only, so `doctor` sends the
resolver key (`RESOLVER_API_KEY` or `--api-key`) with its health request. A key
of any scope will do. Without a valid key `same_node` is `null` and a `note`
says the two nodes could not be compared.

Example output shape:

```json
{
  "ok": true,
  "resolver_healthy": true,
  "fiber_node_id": "03...",
  "resolver_node_id": "03...",
  "same_node": true,
  "peers": 2,
  "channels": 3
}
```

## `create`

`create` makes a hybrid offer key, Ed25519 and ML-DSA-65
([specification 2.9](spec-v1.md#29-post-quantum-key)): the offer is signed with
both, its post-quantum proof is kept in the key file and registered with it,
and only both keys together can revoke it. The output says `post_quantum: true`.
Add `--classical` for an Ed25519-only key. `register` and `revoke` use whatever
the key file holds.

A resolver older than hybrid offers takes the offer but drops its proof, and
would let the Ed25519 key alone revoke it. `create` then fails with
`PQ_PROOF_NOT_KEPT`, keeping the key file: upgrade the resolver (every replica
and fallback) and run `register` with the offer ID, or revoke the offer and
make a classical one with `--classical`.

Fixed CKB amount:

```bash
fiber-offers create \
  --description "Coffee" \
  --amount 100000000 \
  --username coffee
```

Flexible range:

```bash
fiber-offers create \
  --description "Tip jar" \
  --amount-min 100000 \
  --amount-max 10000000000 \
  --username tips
```

Single-use offer:

```bash
fiber-offers create \
  --description "Order 1042" \
  --amount 250000000 \
  --single-use
```

Useful creation options:

| Option | Meaning |
| --- | --- |
| `--description TEXT` | Required human-readable description |
| `--amount N` | Fixed amount; sets equal min/max |
| `--amount-min N` | Minimum for a flexible offer |
| `--amount-max N` | Optional maximum for a flexible offer |
| `--asset-type TYPE` | `ckb` (default), `udt`, or `rgbpp` |
| `--symbol SYMBOL` | Display symbol. Defaults to `CKB` for CKB; required for tokens |
| `--type-script JSON` | The token's CKB type script, `{"code_hash":"0x…","hash_type":"type","args":"0x…"}`. The CLI computes the hash the offer carries |
| `--type-script-hash HASH` | The token's type-script hash, if you already have it. Given with `--type-script`, the two must agree |
| `--recurrence-interval INTERVAL` | Makes the offer recurring: `daily`, `weekly`, `monthly`, or `custom_seconds` |
| `--recurrence-amount N` | Amount per cycle. Defaults to `--amount` on a fixed-price offer |
| `--cap-cycles N` | Maximum number of cycles |
| `--spending-cap-total N` | Maximum total across all cycles. A recurring offer needs this or `--cap-cycles` |
| `--custom-seconds N` | Cycle length for `custom_seconds` |
| `--network NETWORK` | `mainnet`, `testnet`, or `dev`. Defaults to the Fiber node's own network when it follows a public CKB chain, otherwise `testnet`. A value that contradicts the node is refused with `OFFER_NETWORK_MISMATCH`. |
| `--expiry UNIX_SECONDS` | Optional offer expiry |
| `--single-use` | The offer can be paid once. An unpaid invoice holds it until that invoice expires |
| `--username NAME` | Bind a Fiber Address username during registration |
| `--local-only` | Create and save without registering |

A token offer names its token by type script. Pass the script and let the CLI
hash it:

```bash
fiber-offers create \
  --description "USDI checkout" \
  --amount 1000000 \
  --asset-type udt \
  --symbol USDI \
  --type-script '{"code_hash":"0x…","hash_type":"type","args":"0x…"}'
```

The resolver must know the same script to mint the invoice. It takes scripts
from `FIBER_UDT_SCRIPTS` (a JSON array of scripts), `FIBER_UDT_SCRIPTS_FILE`, and
the exact scripts in the node's own UDT whitelist. Registration is refused with
`ASSET_SCRIPT_NOT_CONFIGURED` when it knows none for the token.

A recurring offer signs its cycle terms, and always carries a cap:

```bash
fiber-offers create \
  --description "Monthly plan" \
  --amount 500000000 \
  --recurrence-interval monthly \
  --cap-cycles 12
```

If you run more than one resolver, name the others with `--fallback-resolver`,
once for each, in order of preference (at most four):

```bash
fiber-offers create \
  --description "Coffee" \
  --amount 100000000 \
  --fallback-resolver https://offers-2.merchant.example \
  --fallback-resolver https://pay.other-host.example/fiber
```

They are signed into the offer as `extensions.fallback_resolvers`, and a payer's
wallet tries them when the resolver URL cannot be reached. Without the option,
`create` uses `RESOLVER_FALLBACK_URLS`, the variable the resolvers themselves
read, and leaves out the resolver URL if the list contains it. List only
resolvers that use the same Fiber node and the same database: see
[Fallback resolvers](deployment.md#fallback-resolvers). The offer is registered
once, with the resolver URL.

The command:

1. calls `node_info` on the merchant node;
2. generates an Ed25519 lifecycle key locally;
3. creates and signs the offer;
4. saves the complete lifecycle record before network registration;
5. registers through the resolver unless `--local-only` is set;
6. prints only public identifiers and links.

The private key is never printed.

## `register`

Register a locally saved offer or recover after a failed registration:

```bash
fiber-offers register 0x<offer-id>
```

The CLI loads the original signed offer and optional username from its lifecycle
record. It does not create a new identity or signature.

If `create` saved the offer but registration failed, its error includes the
preserved key-file path and retry command. Fix the resolver URL or key, then
run `register`.

## `list`

```bash
fiber-offers list
```

This returns the resolver's authoritative merchant inventory. Offers created by
the CLI and registered with the resolver appear in the same dashboard inventory.

## `revoke`

```bash
fiber-offers revoke 0x<offer-id> --reason "Product retired"
```

The CLI reads the saved lifecycle private key, creates a short-lived signed
revocation proof, and sends it to the resolver. Possession of a resolver key
alone is not enough to forge this proof.

Revocation is permanent for that offer ID. Create a new signed offer to resume a
retired product.

## `disable` and `enable`

```bash
fiber-offers disable 0x<offer-id> --reason "Lifecycle key lost"
fiber-offers enable 0x<offer-id>
```

`disable` switches the offer off on the resolver: payers get
`410 OFFER_DISABLED` and no new invoices until `enable` switches it back on.
`--reason` is optional, up to 200 characters. Invoices issued before the switch
stay payable until they expire.

The two ways to stop an offer differ:

| | `revoke` | `disable` |
| --- | --- | --- |
| Needs | the offer's lifecycle key | a resolver key with the `manage` scope |
| Undone by | nothing: it is permanent | `enable` |
| Recorded as | the signed revocation proof | `operator_disabled`: when, which key, and the reason |

Use `revoke` to retire an offer for good. Use `disable` to pause one, or to stop
an offer whose lifecycle key is lost. An offer that is switched off can still be
revoked later. A revoked offer cannot be switched off or on
(`409 OFFER_REVOKED`).

The output carries `disabled` and, for `disable`, the `operator_disabled`
record.

## `keys`

Named resolver keys let each person or system use its own key, with its own
scope, instead of sharing `RESOLVER_API_KEY`. Each `keys` command needs a key
with the `admin` scope, such as `RESOLVER_API_KEY`.

```bash
fiber-offers keys create --name "shop backend" --scope manage
fiber-offers keys create --name accounting --scope read --expires-at 2027-06-30T00:00:00Z
fiber-offers keys list
fiber-offers keys revoke key_<id>
```

| Scope | Allows |
| --- | --- |
| `read` | the merchant's offers, payments, reconciliation, webhooks and diagnostics |
| `manage` | `read`, plus changes: registering offers, `disable`/`enable`, settlement sync, webhooks |
| `admin` | `manage`, plus keys, ending browser sessions, and marking a real invoice received or paid by hand |

Give the shop's backend a `manage` key and accounting or monitoring a `read`
key. Keep `admin` for the people who manage keys.

`keys create` prints the new key once, as `token`. The resolver keeps only a
hash of it and cannot show it again, so store it straight away. `--name` is 1-64
letters, numbers, spaces, dots, underscores or dashes, starting with a letter or
number. `--expires-at` is an optional ISO 8601 time in the future. The resolver
makes no keys until `RESOLVER_API_KEY` is set (`409 AUTH_NOT_CONFIGURED`).

`keys list` shows `RESOLVER_API_KEY` first, as `key_env`, then every named key,
revoked ones too, with `usable`, `expires_at` and `last_used_at`. It never shows
a token.

`keys revoke` stops the key, and the dashboard sessions opened with it, at the
next request on every replica. `RESOLVER_API_KEY` cannot be revoked this way
(`409 ENV_KEY_NOT_REVOCABLE`): change it on every replica instead.

To rotate a key, create a new one with the same name and scope, deploy it where
the old one was used, then revoke the old one once its `last_used_at` stops
moving. `last_used_at` is updated at most once a minute.

## Use an existing hosted resolver

The CLI can use a remote resolver only when that resolver is configured for the
same merchant Fiber node and its operator gives you a key for it. A named key
with the `manage` scope is enough to create and register offers:

```bash
export RESOLVER_PUBLIC_URL=https://offers.merchant.example
export RESOLVER_API_KEY=replace-with-the-key-you-were-given
export FIBER_HOST_RPC_URL=http://127.0.0.1:8227

fiber-offers doctor
fiber-offers create --description "Coffee" --amount 100000000
```

One resolver serves one merchant node, by design. The public demo resolver is
not a multi-merchant registry, and named keys are for the people and systems of
one merchant, not for tenants. A new independent merchant self-hosts the
resolver and connects its own Fiber node.

## Local files and backup

Default layout:

```text
.env
.fiber-offers/
  .gitignore
  keys/
    0x<offer-id>.json
```

Each key record contains the signed offer, encoded offer, lifecycle private key,
username, resolver URL, and creation time. Back up these records together with
the resolver database and deployment secrets. The database's backups are made
and restored with `scripts/database-backup.sh`; see
[Backup and Restore](deployment.md#backup-and-restore).

Losing a lifecycle record does not lose received Fiber funds, but it removes the
merchant's ability to produce the signed revocation proof for that offer. The
offer can still be stopped on the resolver with
[`disable`](#disable-and-enable).

## Script-friendly usage

```bash
OFFER_ID=$(fiber-offers create \
  --description "Coffee" \
  --amount 100000000 \
  --username coffee | jq -r .offer_id)

fiber-offers revoke "$OFFER_ID" --reason "Demo complete"
```

Errors are JSON on standard error and use stable codes such as
`CONNECTION_FAILED`, `DOCTOR_CHECK_FAILED`, `INVALID_AMOUNT`,
`OFFER_KEY_NOT_FOUND`, and resolver-provided API codes. When a resolver refused
the request, the error also has its `request_id`, which finds the request in
that resolver's log:

```json
{
  "ok": false,
  "error": {
    "code": "INTERNAL_ERROR",
    "message": "internal server error",
    "request_id": "0f9e8d7c-6b5a-4c3d-8e1f-2a3b4c5d6e7f"
  }
}
```

## Troubleshooting

### `valid API key is required`

The CLI is reaching a protected resolver with no key, the wrong key, or a named
key that was revoked or has expired. Load the same `RESOLVER_API_KEY` used by
that resolver, or a named key that `keys list` shows as `usable`. Do not create
another offer; use the preserved `register 0x<offer-id>` command after
correcting configuration.

### `INSUFFICIENT_SCOPE`

The key is valid but its scope is too low for the command. The message names
the scope the command needs, such as `this needs a key with the manage scope`.
Use a key with that scope; see the table under [Configuration](#configuration).

### `resolver and Fiber node are not ready`

Inspect the `doctor` JSON. Confirm the resolver is healthy, the node RPC is
reachable, and `fiber_node_id` equals `resolver_node_id`.

### `lifecycle key was not found`

Use the original `--keys-dir`, restore the `.fiber-offers/keys` backup, or run
the command from the directory containing the original key store.

### Offer exists locally but not in the dashboard

Run `register 0x<offer-id>`, then `list`. The dashboard shows registered resolver
inventory, not unregistered local key records.

## Security checklist

- Never commit `.env` or `.fiber-offers/keys`.
- Do not paste lifecycle private keys into the dashboard or resolver.
- Prefer an environment file to `--api-key`.
- Give each person or system its own named key with the lowest scope it needs,
  and revoke a key as soon as it is no longer used.
- Keep Fiber RPC on loopback, a private network, or behind strong authentication.
- Back up database state ([Backup and Restore](deployment.md#backup-and-restore)), resolver secrets, and lifecycle keys together.
- Run `doctor` after changing node, resolver, proxy, or deployment configuration.
- Review amount base units before signing an offer.

## Related documentation

- [Independent merchant setup](independent-merchant.md)
- [Deployment guide](deployment.md)
- [SDK guide](sdk.md)
- [Protocol guide](protocol.md)
- [Resolver API quick reference](api-quick-reference.md)
