# Contributing to OpenClaw Factory

Thanks for helping improve Factory. Keep changes focused, preserve the shipped
architecture boundaries and do not treat a ticket, commit, review or pull
request alone as verified delivery.

## Development setup

Use a supported Node.js version and npm version from `package.json`:

```sh
npm ci --include=dev --ignore-scripts
npm run check
```

Read [the architecture map](docs/architecture.md) before changing ownership,
entry points or dependency direction. Start with the
[documentation index](docs/README.md) when a change needs an existing reference.

## Build and install a local archive

The supported end-user installation path is the reviewed ClawHub package
described in the [README quick start](README.md#quick-start). Build a local
archive only for development, testing or recovery, and never install an archive
without first verifying its checksum.

```sh
npm ci --include=dev --ignore-scripts
npm run plugin:pack
version="$(node -p "require('./package.json').version")"
archive="openclaw-factory-$version.tgz"
(cd artifacts && sha256sum -c "$archive.sha256")
openclaw plugins install "$PWD/artifacts/$archive"
openclaw config set plugins.allow '["factory"]' --strict-json
```

The package remains private and is not published to npm. `npm run plugin:pack`
builds the backend and Control UI, writes artifact revision metadata, validates
the reviewed package surface and creates the checksum. A locally built archive
may report `provenance-invalid`; the explicit `plugins.allow` entry is the
local-install gate, not a substitute for checksum verification.

## Making a change

1. Reproduce the behavior or describe the metadata/documentation gap.
2. Make the smallest maintainable source change.
3. Add or update focused tests and public documentation when behavior or operator
   guidance changes.
4. Run the smallest relevant checks, then the broader gates below when required.
5. Do not commit generated build output or package archives by hand. Change the
   source and regenerate artifacts with the project scripts.
6. Do not include secrets, private host paths, private ticket data or real
   store contents in tests or fixtures.

For source changes, the baseline gates are:

```sh
npm run check
npm test
npm run test:browser
npm run plugin:validate
```

UI, backend, package-layout, dependency and reload-sensitive changes have
additional steps below and in the package checks.

The OpenClaw + Factory integration bootstrap uses only an ephemeral state and
config directory, a loopback port and the package built from the tested
checkout. Run it with:

```sh
npm run test:integration
```

The command stages an immutable copy of the tested package before starting
OpenClaw, so unrelated checkout or build writes cannot invalidate plugin-source
preparation. It verifies that the live Gateway backend artifact revision and
the served Control UI assets match the tested build. The real Chromium scenario
uses Playwright to observe and act on the mounted UI, while bd and Gateway reads
remain authoritative for scheduler timing and state. It captures a trace,
full-page screenshot and bounded browser/Gateway diagnostics under
`.factory-integration-artifacts/` on failure. Install the matching browser once
with `npx playwright-core install chromium` (add `--with-deps` on a fresh Linux
host). The harness always terminates its owned process group and checks that the
loopback port is released. Never point the fixture at a production OpenClaw
state directory or Factory store.

Use `npm run test:integration:smoke` for the bounded representative CI matrix,
or `npm run test:integration -- --scenario <bootstrap|scheduler|chromium>` for a
focused surface. `npm run test:integration:debug` retains bounded, sanitized
artifacts on success as well as failure; add `--headed` to a focused Chromium
run for local visual inspection. See [integration testing](docs/reference/integration-testing.md)
for architecture, state-driven assertion rules, fixture substitutions, artifact
handling and limitations.

## Reproduce CI locally

Run the sequence below from a clean checkout with the Node and npm versions
declared in `package.json` and the composite action at
`.github/actions/npm-install/action.yml`:

```bash
npm ci --include=dev --ignore-scripts
npm run check
npm run plugin:build
npx vitest run --config ./vitest.config.ts
NODE_ENV=development npm run test:browser
npm run plugin:pack
git diff --exit-code
package_name="$(node -p "require('./package.json').name")"
package_version="$(node -p "require('./package.json').version")"
(cd artifacts && sha256sum --check "$package_name-$package_version.tgz.sha256")
npm pack --dry-run --json --ignore-scripts
npm audit --omit=dev --audit-level=high
```

For a pull request, also run the dependency-drift check against its actual base:

```bash
node scripts/dependency-review.mjs origin/<base-ref>
```

CI runs the build-heavy commands in separate clean jobs, so repeat a failed job
from a fresh checkout when generated or ignored state could affect the result.
Re-run from a clean checkout if ignored or generated state could affect a
failure. Never rely on a local package build to represent an independent CI job.
Dependency audit and pull-request dependency review require registry access.
The current private-repository plan cannot enforce required checks through
GitHub branch protection; the workflow still runs on every pull request and
push to `main`. Enabling protection is an operator action, not a contributor or
CI-side change.

## Maintain the repository

Use one owner per topic and link to it; do not copy a canonical page into root
files or another guide.

- Update an existing canonical document when its audience, task and lifecycle
  still match. Add a document only for a distinct active topic, procedure or
  bounded decision, and add it to `docs/README.md` in the same change.
- Use lower-case kebab-case for new Markdown filenames. Keep only conventional
  root files such as `README.md` in their conventional case.
- Remove a page when it is retired or primarily dated evidence. Preserve any
  unique operational rule in the current owner before deleting it.
- `docs/README.md` owns navigation; `docs/architecture.md` owns shipped layer
  boundaries; `src/factory/support/layer-boundary.test.ts` enforces them; and
  This file owns local build, test, packaging, reload and CI parity commands.
- `package.json` and `scripts/package-files.mjs` own the reviewed public package
  allowlist. Source owns generated `dist/` files, artifact revision metadata and
  archives; regenerate them with project scripts and never edit them by hand.
- `assets/factory-board.png` is a cropped, sanitized view from the deterministic
  Chromium convergence fixture, not an operator board capture. Regenerate it by
  running `npm run test:integration -- --scenario chromium --debug`, then crop the
  `factory-chromium-convergence-*` screenshot to the Factory content. Keep
  ticket text synthetic, remove surrounding browser or host UI, and review the
  image for private data before updating the package allowlist.
- `UPSTREAM.json` is the vendored-source ledger. Keep each path's disposition
  and the embedded transform rules current. Run `npm run upstream:check` after
  provenance changes; `npm run upstream:sync` is the opt-in network comparison
  against the pinned source.

For browser assets, run `npm run test:browser` and `node scripts/build-ui.mjs`.
For backend, dependency, contract or registration changes, run the relevant
tests and `npm run plugin:build`. Measure Gateway and container memory before
and after any backend reload. Use the supported Gateway restart path rather than
killing or replacing the process, and verify health plus the active revision
afterward.

## Pull requests

- Explain the user-visible behavior and the verification performed.
- Keep package contents limited to the reviewed allowlist in `package.json` and
  `scripts/package-files.mjs`.
- Do not publish to a registry, merge into a protected branch or change
  repository visibility as part of a routine contribution.
- Do not close security reports in public issues; follow [SECURITY.md](SECURITY.md).

## Build a release candidate

Run verification from a clean source checkout, then produce the installable
archive locally:

```sh
npm ci --include=dev --ignore-scripts
npm run check
npm test
npm run test:browser
npm run plugin:pack
package_version="$(node -p "require('./package.json').version")"
(cd artifacts && sha256sum -c "openclaw-factory-$package_version.tgz.sha256")
```

`npm run plugin:pack` builds the backend and Control UI, writes artifact
revision metadata, validates the reviewed package surface and creates the
checksum. The package remains `private`; building an archive does not publish
it to npm.

## Publish a ClawHub release

ClawHub releases are published by
`.github/workflows/package-publish.yml` when a stable semantic-version tag is
pushed. The tag, `package.json` version and `openclaw.plugin.json` version must
all match; for example, tag `v0.2.0` requires version `0.2.0` in both files.

Before tagging, update and review the two version fields, then run the release
candidate checks above from a clean checkout. Push the commit to `main` and let
the normal CI workflow succeed. Then create and push the matching tag:

```sh
git tag -a v0.2.0 -m "v0.2.0"
git push origin v0.2.0
```

The release workflow rebuilds and verifies the package without a publishing
secret, then the `publish` job runs in the GitHub environment named `Default`.
That environment must contain the `CLAWHUB_TOKEN` secret. The workflow uses the
official ClawHub CLI to publish the exact verified `.tgz`, retains source commit
and tag attribution, waits for ClawHub security checks and fails unless the
release reaches `published` state.

The publishing token is consumed only by the `publish` job. Do not copy it into
repository variables, workflow inputs or logs. Rotate the token in the GitHub
environment if it is exposed or the ClawHub publisher access changes.
