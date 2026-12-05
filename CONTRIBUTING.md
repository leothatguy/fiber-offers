# Contributing

Thank you for helping. Fiber Offers moves real value, so changes are held to
the specification, the conformance vectors and tests that run against real
services. This guide says where things are, how to run the checks, and how
commits and pull requests are laid out.

To report a vulnerability, do not open an issue or a pull request: see
[SECURITY.md](SECURITY.md).

## Where things are

- [`docs/spec-v1.md`](docs/spec-v1.md) is the normative specification. The code
  follows it; when they disagree, the specification is changed first, on
  purpose, or the code is wrong.
- [`docs/test-vectors/`](docs/test-vectors/README.md) holds the conformance
  vectors and `verify.py`, a second implementation in Python that shares no
  code with this one. Both must pass every vector.
- [`docs/schemas/`](docs/schemas/README.md) holds the JSON Schemas and the
  OpenAPI description of the routes wallets use.
- [`docs/remediation-plan.md`](docs/remediation-plan.md) is the plan: what is
  being worked on, the decisions taken, the findings log and a change log.
  Start there to see what is open, and record new findings in it.
- `packages/protocol` (the format), `packages/sdk` (wallets and merchants),
  `apps/resolver` (the server), `apps/cli` (the merchant's CLI) and
  `apps/demo` (the pages the resolver serves).

## Setting up

Node.js 22.20 or newer (24.5 or newer on Node 24), then:

```bash
npm ci
npm test
```

Without the services below, the tests that need them are skipped. CI runs
every test and fails if any is skipped, so run the full suite before opening a
pull request:

| Variable | What it is |
| --- | --- |
| `TEST_DATABASE_URL` | A PostgreSQL 16 database, as a role that may create databases (the backup tests make their own) |
| `TEST_REDIS_URL` | A Redis database the tests may empty, such as `redis://127.0.0.1:6379/15` |
| `FIBER_OFFERS_PYTHON` | A Python with `cryptography` 48 or newer, for `verify.py` |
| `FIBER_OFFERS_AGE_DIR` | A directory holding `age` and `age-keygen` 1.3 or newer, for the backup tests |

```bash
DATABASE_URL="$TEST_DATABASE_URL" npm run db:migrate   # once, as CI does
npm test
npm run smoke
```

PostgreSQL and Redis can come from the Compose file:
`docker compose up -d postgres redis` serves them on `127.0.0.1:54320` and
`127.0.0.1:63790`, as
`TEST_DATABASE_URL=postgresql://fiber_offers:fiber_offers_dev@127.0.0.1:54320/fiber_offers`
and `TEST_REDIS_URL=redis://127.0.0.1:63790/15`. For the Python verifier, a virtual environment with
`pip install --require-hashes -r .github/python-requirements.txt` matches CI
on Linux x86_64 with CPython 3.12; elsewhere, `pip install "cryptography>=48"`.
For age, take a [release](https://github.com/FiloSottile/age/releases) of 1.3
or newer; distribution packages may be older.

Changes to the payment path should also pass the live run between two funded
Fiber testnet nodes, which CI cannot do:
[Run the live end-to-end check](docs/live-fiber-testing.md#8-run-the-live-end-to-end-check).
A release is published only if the committed evidence of that run passed.

## Making changes

- **The format.** Change the specification first. The vectors are frozen: a
  change to an existing case is a change to the format. New cases go in a new
  revision (`vectors_version`), made with `node scripts/generate-test-vectors.js`,
  and both implementations must pass them. Update the schemas if a shape
  changes.
- **Resolver routes.** Each route states who may call it, and
  `apps/resolver/test/route-access.test.js` holds the expected list, so a
  route cannot be added without saying so there. A route wallets call must
  also be in the OpenAPI description.
- **Logs.** Write through `apps/resolver/src/log.js`. Never log a path or a
  query (a resolution ID in one works as a password), a key, or a payer's
  address.
- **Pages.** No inline script or style; a test checks it.
- **Dependencies.** Add one only when it earns its place. Dependabot proposes
  updates once a month, two weeks after a release. GitHub Actions are pinned to
  a commit, and the Python verifier's packages and age in `ci.yml` to a hash.
  To move age, change its URL and SHA-256 together, after
  `gh attestation verify --repo FiloSottile/age` on the new file.
- **Post-quantum cryptography.** New keys, signatures and key exchanges use a
  post-quantum or hybrid algorithm wherever one applies.

## Commits and pull requests

- **Branches** are named `prefix/what-the-change-does`, such as
  `feat/encrypted-database-backups-with-tested-restore`. No plan labels.
- **Commits** are small and cover one area each: the resolver, the store, the
  SDK, the CLI, the web pages, deployment files, CI, each guide, the plan.
  Their subject is `prefix(area): what was done`, about seven words, such as
  `feat(resolver): serve the metrics at GET /metrics to read-scoped keys`.
  Tests go in their own `test(area): ...` commit after the change they cover.
- **Pull requests** use the template in
  [`.github/pull_request_template.md`](.github/pull_request_template.md). Say
  what you ran, and what you could not run. Checks run when a pull request is
  opened or updated, not on pushes to a branch, so open it when the work is
  ready to be checked.
- **The record.** Update the plan's item and change log, and `CHANGELOG.md`
  for anything a user of the packages or an operator of a resolver will
  notice.

By contributing, you agree that your contribution is licensed under the
project's [MIT License](LICENSE).
