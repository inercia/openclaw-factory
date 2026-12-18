<p align="center">
  <img src="assets/icon.png" width="96" alt="OpenClaw Factory icon">
</p>

<h1 align="center">OpenClaw Factory</h1>

<p align="center">
  <strong>A guarded control plane for agent work, powered by the native Beads store.</strong>
</p>

<p align="center">
  Turn a shared delivery queue into a visible, operable workflow for people and agents—without replacing Git, Beads, CI or the OpenClaw runtime.
</p>

## Why Factory?

| | |
| --- | --- |
| **See the work** | Browse boards, ticket hierarchies, readiness, dependencies, assignees and detailed state from the OpenClaw Control UI. |
| **Continue the right work** | Start or resume the session already linked to a ticket, with isolated worktrees preserved for repository-changing tasks. |
| **Make delivery verifiable** | Keep review, handoff, current-HEAD evidence and local or pull-request integration explicit. |
| **Automate with boundaries** | Admit ready work one ticket at a time or continuously, while enforcing assignment, capacity, readiness and isolation checks. |

Factory is a board and orchestration layer, **not another source of truth**. Operators, the plugin and agents all read the same `bd` store. A ticket status, commit, review or pull request is never treated as delivery on its own.

<p align="center">
  <img src="assets/factory-board.png" alt="Factory board showing tickets in Open and In progress, filters, view controls and scheduler actions" width="1200">
</p>

## Feature highlights

### A queue you can actually navigate

- Multiple configured Beads workspaces and boards
- Native ticket statuses, priorities, owners and parent/child hierarchy
- Dependency, readiness and blocked-work views
- Detailed ticket inspection with live or stale snapshot state
- Bounded polling and explicit failure reporting

### Ticket sessions without losing context

- Reuse a valid linked session instead of creating a replacement
- Start, resume, discuss and unblock from the ticket workflow
- Preserve a ticket's primary session and isolated worktree through delivery
- Distinguish primary, reviewer and integrator roles
- Recover archived or interrupted links without silently repointing work

### Delivery that stays honest

- Server-owned delivery policy through `custom.delivery.*`
- Explicit verification and integration requirements
- Current-SHA checks before handoff or closure
- Review and integration evidence associated with the actual source
- Local or pull-request integration, according to policy

### Guarded operator controls

- One-shot **Next** and repeated **Automatic** scheduling
- Capacity, readiness, assignment, delivery-state and worktree-isolation admission checks
- Create, update, assign and move operations behind a workspace allowlist
- Optional deletion behind a separate confirmation gate
- Bounded store discovery with explicit adoption and independent permissions

### Inspect relationships as a graph

- Switch between the board and a lazy-loaded relationship graph without changing the active filters
- Group graph nodes by loaded epic and show directed, labelled relationships only between visible tickets
- Use layout, pan and zoom controls, keyboard ticket navigation and the existing ticket drawer without mutating tracker data

The graph keeps layout and zoom as local presentation state rather than persisting
geometry. Card refreshes that do not change topology retain the current layout.
An accessible, roving-tabindex ticket list mirrors the visual canvas and restores
focus safely when the detail drawer closes. Layout is automatic, and animation is
disabled to keep interaction deterministic across motion preferences.

## How it fits together

```text
OpenClaw Control UI
        |
        v
Factory Gateway RPC  --->  bounded bd CLI / loopback bd serve
        |                               |
        +--- sessions + scheduler       v
                                  Beads store (Dolt server)
```

The browser never opens a store directly. Reads are bounded and non-mutating. Session launch uses OpenClaw host APIs, while agents perform ordinary ticket work through the native `bd` CLI.

See [Architecture](docs/architecture.md) for the shipped boundaries and [Store and runtime](docs/reference/store-runtime.md) for transport and scale details.

## Requirements

- OpenClaw `2026.12.1` or a compatible later version
- `bd` 1.3.4 on the Gateway host
- Dolt 2.6.0 or newer
- An existing direct `<root>/.beads` store using the supported Dolt server layout
- `operator.read`; `operator.write` only when mutation features are enabled

> [!IMPORTANT]
> Keep the store and verified backups outside the plugin directory. Before installation, back up the Dolt database and verify that the configured root contains a direct `.beads` directory with server-mode identity. Keep a tested rollback archive and never restore over a live store.
> Factory rejects redirected stores, unsupported layouts and duplicate store identities.

## Quick start

### 1. Install from ClawHub

Install the reviewed release from ClawHub. OpenClaw uses ClawHub by default for plugin package names:

```bash
openclaw plugins install @inercia/openclaw-factory
openclaw config set plugins.allow '["factory"]' --strict-json
```

For development, testing or recovery from a previously verified archive, follow
[Build and install a local archive](CONTRIBUTING.md#build-and-install-a-local-archive)
instead. The package is deliberately not published to npm.

### 2. Create or configure a store

On a fresh installation with no configured workspace, open Factory and choose
**Create default store**. This administrator-only action requires the pinned
`bd` and a supported Dolt binary. It creates the deterministic `default`
workspace below `<OpenClaw state>/plugins/factory/stores`, or below an explicitly
configured `store.defaultRoot`, then verifies server-mode identity and a board
read before persisting the workspace configuration. An existing valid store is
adopted; retries never reinitialize it.

To use an existing store instead:

```json5
{
  plugins: {
    entries: {
      factory: {
        enabled: true,
        config: {
          executable: "/usr/local/bin/bd",
          workspaces: {
            myproject: "/srv/beads/myproject"
          },
          pollIntervalMs: 30000,
        },
      },
    },
  },
}
```

The configured root must own its direct `.beads` directory. A repository checkout is also valid when the checkout itself owns the store; redirects are rejected.

| Layout | Store root | Requirement |
| --- | --- | --- |
| **Store root** | Dedicated store | Owns `<root>/.beads`; Factory's first-use action initializes the supported server layout. Manual stores use `bd init --prefix ops --non-interactive --skip-agents --skip-hooks --server`. |
| **Repository checkout** | Git checkout | The checkout itself owns the direct `<root>/.beads` directory; redirects are rejected. |

The store root and ticket repository are separate ownership facts.
`factory.workdir` is an optional plain working directory for no-checkout work,
not a checkout. Values are not copied between ownership levels, and managed
worktrees must be cut from the correct ticket repository.

Factory manages one loopback `bd serve` endpoint per configured workspace. The bounded CLI remains available as a fallback, so no fresh-install HTTP endpoint needs to be configured manually.

For a dedicated store fleet, `store.defaultRoot` is the parent used to resolve bare workspace identifiers and the parent of the first-use `default` store. Keep `store.discovery` off unless bounded local discovery is explicitly authorized. Every adopted store still needs its own workspace and write/scheduler permission; discovery does not alter `custom.openclaw.store.schemaVersion` or `metadata.openclawFactory.board.icon`.

### 3. Reload and verify

Reload or restart the Gateway using the procedure for your installation, then verify the read path:

```bash
openclaw gateway health --json
openclaw gateway call factory.viewer.workspaces.list --json
openclaw gateway call factory.viewer.snapshot.read \
  --params '{"workspaceId":"myproject"}' --json
openclaw skills list --agent <id> --json
bd -C /srv/beads/myproject where --json
```

A healthy installation loads `factory`, exposes the configured workspace and marks each snapshot explicitly as healthy or stale. The packaged `factory` skill should also be eligible for the selected agent.

## Opt-in controls

Writes and scheduling are independent and disabled by default. The write RPC methods are registered only when `writes.enabled` is true.

```json5
writes: {
  enabled: true,
  allowDelete: false,
  workspaces: ["myproject"],
}
```

When enabled, mutations require `operator.write`, an allowlisted `bd` invocation and optimistic status or assignee guards. Delete requires a repeated ticket ID and is not reversible.

Scheduler admission also requires `scheduler.enabled`. It selects only ready, eligible, assigned tickets and follows the same linked-session resolution as manual Start. It never claims arbitrary work or interrupts an active session. Concurrent implementation work requires isolated workspaces.

See [Security and write authorization](docs/reference/security.md) and [Delivery and ticket sessions](docs/reference/delivery-sessions.md) before enabling these controls.

## Operations and limits

- **Diagnostics:** use `openclaw plugins lint` and Factory's documented Gateway read calls.
- **Scheduling:** **Automatic scheduling without a browser** uses persisted `factory:scheduler` automation state. An open board is not scheduler authority; use `fire: false` for an explicitly paused automation.
- **Scale:** Factory supports 5,000 issues per workspace, 16 MiB payloads and a bounded 15-second command budget.
- **Failure behavior:** unreadable or overflowing readiness fails visibly. A failed refresh retains the last successful snapshot and marks it stale.
- **Removal:** run `openclaw plugins uninstall factory`, then verify the allowlist and reload or restart the Gateway. The external store and its backups are not plugin data.

## Security boundaries

- Board membership controls presentation, not data access: every authorized viewer and bound agent can read the shared store.
- Reads require `operator.read`; writes additionally require `operator.write` and a workspace allowlist.
- Factory does not expose host paths, arbitrary ticket metadata, CLI stderr or revision internals to the browser.
- Ticket text is rendered as text, with no secret storage or direct browser-to-store connection.
- Factory is not Git hosting, CI, release management, a remote sandbox or a backup system.
- Delivery evidence does not grant permission to merge, push or publish.

## Documentation

Start with the [documentation index](docs/README.md).

- [Architecture](docs/architecture.md)
- [Store and runtime](docs/reference/store-runtime.md)
- [Delivery and ticket sessions](docs/reference/delivery-sessions.md)
- [Security and write authorization](docs/reference/security.md)
- [Integration testing](docs/reference/integration-testing.md)
- [Contributing](CONTRIBUTING.md)
- [Security policy](SECURITY.md)

## License and attribution

MIT. UI components are adapted from OpenClaw Workboard; source paths, hashes and upstream license details are recorded in [`UPSTREAM.json`](UPSTREAM.json).
