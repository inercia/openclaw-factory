# Integration testing

> **Lifecycle: Current reference.**

Use this guide to run and debug the isolated OpenClaw, Factory, `bd`, scheduler,
session, worktree and Chromium integration matrix. The harness is test-owned and
never uses the operator's Gateway state, credentials, Factory store, scheduler,
sessions or worktrees.

## Architecture and isolation

The integration entrypoint builds one tested plugin revision, then starts Vitest
with one worker. Each scenario creates a fresh directory below the system
temporary directory and gives every process an isolated home, OpenClaw config
and state directory. The Factory workspace points only at a synthetic Git and
Beads repository in that directory.

The OpenClaw bootstrap copies the backend, Control UI, manifest and packaged
skill into an immutable fixture plugin directory and links only the locked
runtime dependencies. It verifies the built artifact hashes and compares the
live backend revision and served Control UI assets with the staged revision.
The Gateway, provider, Dolt server, Chromium browser, worktrees and loopback
ports are fixture-owned. Teardown checks each owned resource, removes the
temporary root and fails instead of silently leaving a listener or child
process behind.

`bd` and Gateway state are authoritative. Playwright drives Chromium as a real
browser observer and actor; it is not a scheduler clock and does not substitute
for store or RPC assertions.

## State-driven rules

Wait for bounded eventual-state predicates rather than fixed sleeps. A failed
predicate should report the last authoritative ticket, scheduler, session and
Gateway state available to the runner. Explicit RPC scheduler passes provide
the test clock, while the long automatic polling interval prevents an unrelated
background pass from choosing a winner.

Equal-priority candidates are a valid nondeterministic outcome. Scenarios define
the accepted set of winners and then assert exactly one selected ticket,
capacity accounting, retained session and worktree ownership, and no duplicate
launch. Do not assert a tie-break order unless the scenario is specifically
testing an order controlled by a deterministic input.

## Fixture substitutions

The matrix deliberately substitutes external or expensive dependencies:

- A fresh synthetic `bd` store and Git repository replace the operator's board
  and repository for every scenario.
- A loopback deterministic OpenAI-compatible provider replaces configured model
  credentials and controls tool calls, response counts and injected failures.
- A synthetic agent ID and session target exercise the production session and
  worktree ownership rules without using a real agent.
- Real Chromium exercises the built Control UI, but the UI write path and all
  observations still converge on `bd` and Gateway responses.

No integration path is allowed to call GitHub, external model providers, public
services or production credentials.

## Local commands

Install the matching Chromium once on the host:

```bash
npx playwright-core install chromium
```

Run the complete matrix from the source checkout:

```bash
npm run test:integration
```

Run the bounded representative matrix used by CI:

```bash
npm run test:integration:smoke
```

Run one focused surface while retaining the same build and cleanup checks:

```bash
npm run test:integration -- --scenario bootstrap
npm run test:integration -- --scenario scheduler
npm run test:integration -- --scenario chromium
```

Retain sanitized diagnostics after a successful run as well as a failure:

```bash
npm run test:integration -- --scenario chromium --debug
```

Use `--headed` only when a local display is available. It implies debug mode and
opens the test-owned Playwright Chromium so an operator can observe the same
mounted UI and actions:

```bash
npm run test:integration -- --scenario chromium --headed
```

`npm run test:integration:debug` is a shortcut for the full matrix in debug mode.
Artifacts default to `.factory-integration-artifacts/`; set
`FACTORY_INTEGRATION_ARTIFACTS_DIR` to move them. They are created only for a
failure or explicit debug run and contain bounded, redacted diagnostics. CI
uploads that directory from failed or completed jobs for seven days.

## Debugging with the OpenClaw internal browser

The integration Gateway is ephemeral and the OpenClaw internal browser cannot
attach after the test exits. For live inspection, use the `--headed` Playwright
run. To correlate a CI or headless failure with the mounted UI, inspect the
full-page screenshot and Playwright trace from the artifact directory. The trace
starts only after the bootstrap token has been consumed and removed from the
page URL.

When reproducing a product bug in the operator's OpenClaw instance, start from
the internal browser and the same data-card, scheduler and session states shown
in the artifact. Do not point the integration harness at that instance: the
internal browser observes real state, while the harness intentionally owns a
synthetic state directory.

## Failure diagnostics and cleanup

Scheduler failures retain the error, synthetic ticket and session state,
scheduler status and bounded Gateway log. Chromium failures additionally retain
a trace and full-page screenshot. Bootstrap failures retain the startup log.
Diagnostic writers redact sensitive keys, bearer credentials, URL credentials,
query strings and fragments and bound text payloads.

Cleanup runs after failures. It verifies that the Gateway process group,
provider listener, Dolt server, synthetic temporary root and Chromium connection
do not survive. Cleanup errors are aggregated with the original test failure;
the harness never broad-scans or terminates resources that are not identified
as fixture-owned.

## Known limitations

- The deterministic provider validates bounded OpenClaw and scheduler behavior,
  not the current policies, latency or failure modes of a commercial model.
- Chromium covers the shipped Control UI build, not every browser, operating
  system, accessibility mode or plugin combination supported by OpenClaw.
- Synthetic Git and `bd` repositories cover delivery ownership and persistence
  invariants, but not network remotes or an operator's historical data.
- The headless smoke matrix selects representative bootstrap, scheduler and UI
  scenarios. Run the full matrix before handoff when integration support changes.

The full scheduler matrix also covers archived no-checkout recovery. It archives
the linked primary, dispatches completion recovery, and requires the result to
restore the exact same session identity with `resolution=restored`, one session
row, no repository metadata and no worktree. The scenario does not treat
successful archival recovery as permission to create a replacement session.
