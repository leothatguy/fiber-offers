# Releasing

`@fiber-offers/protocol`, `@fiber-offers/sdk` and `@fiber-offers/cli` are
published from GitHub Actions by [`release.yml`](../.github/workflows/release.yml),
with npm's [trusted publishing](https://docs.npmjs.com/trusted-publishers): no
npm token is stored in the repository or in GitHub, and npm attaches a
provenance statement to each version saying which commit and workflow built
it.

## Once: let GitHub publish the packages

On [npmjs.com](https://www.npmjs.com), signed in as the packages' owner, for
each of the three packages:

1. Open the package, then **Settings**, then **Trusted publishing**.
2. Choose **GitHub Actions** and enter, exactly:
   - Organization or user: `leothatguy`
   - Repository: `fiber-offers`
   - Workflow filename: `release.yml`
   - Environment: leave empty
3. Allow **npm publish**, and save.

npm does not check these when you save. A mistake shows up as a failed
publish. Do this shortly before the first release: npm drops a configuration
that goes unused for two days.

## Each release

1. Record a live run on the code to be released, on a clean tree, with the
   local Fiber nodes ([live Fiber testing](live-fiber-testing.md)), and commit
   the evidence:

   ```bash
   npm run fiber:local -- start
   npm run fiber:e2e-check -- --evidence docs/evidence/live-fiber-run.json
   ```

   The release refuses to publish unless `docs/evidence/live-fiber-run.json`
   shows every case passing, recorded without uncommitted changes, at a commit
   the release contains.
2. Merge a pull request that sets the new version in `packages/protocol`,
   `packages/sdk` and `apps/cli` (and the versions they require of each other),
   adds the release to [`CHANGELOG.md`](../CHANGELOG.md) and
   [`docs/releases/`](releases/), and passes CI.
3. Start the release on `main`, giving the version as a check:

   ```bash
   gh workflow run release.yml --ref main -f version=0.2.0
   ```

   It refuses a version that does not match the packages, checks the live
   evidence, runs the packages' tests, and publishes protocol, then the SDK,
   then the CLI. A package whose version is already on npm is skipped, so a run
   that stopped part way can be started again.
4. Check what was published:

   ```bash
   npm view @fiber-offers/protocol version
   npm audit signatures   # in a project that installs them
   ```

## Deprecating an old version

Deprecation is not part of trusted publishing. It needs the owner signed in to
npm (`npm login`) on their own machine:

```bash
npm deprecate @fiber-offers/protocol@0.1.0 "Has defects fixed in 0.2.0; see CHANGELOG.md"
npm deprecate @fiber-offers/sdk@0.1.0 "Has defects fixed in 0.2.0; see CHANGELOG.md"
npm deprecate @fiber-offers/cli@0.1.0 "Has defects fixed in 0.2.0; see CHANGELOG.md"
```
