# Architecture

> **Lifecycle: Current architecture.**

This page describes the code that ships today. Retired designs are historical
Git evidence and are not part of the package.

## Boundary model

Factory has four conceptual layers:

| Layer | Ownership | Responsibility |
| --- | --- | --- |
| Shared | Backend-neutral domain data | Contracts, record normalization and small pure rules. Neutral third-party dependencies require an explicit architecture-test allowlist. |
| Application | Backend services | Workspace, delivery, scheduler, snapshots and repositories |
| Adapters | Gateway, CLI/HTTP store and runtime hosts | Authorization, transport and external effects |
| Browser | Control UI | Projection, interaction and presentation |

Source code owns the behavior that it implements. The browser never opens a store directly, and backend production code must not import browser presentation modules. Architecture tests enforce that boundary.

## Entry points

- `index.ts` is the package entry and delegates registration to the plugin composition layer.
- `src/factory/plugin/` owns plugin config, registration and lifecycle composition.
- `src/factory/gateway/` registers read and guarded write RPC methods.
- `src/factory/store/` owns workspace identity, `bd` transport, snapshots, projections and change signals.
- `src/factory/delivery/` owns policy, evidence, transitions, review and integration.
- `src/factory/scheduler/` owns persisted scheduler state, selection, launch, recovery and cleanup.
- `browser/` owns the Solid Control UI and browser-side adapters.
- `skills/factory/` owns the packaged agent workflow guidance.

## Store and snapshot flow

The browser reads through `factory.viewer.*` Gateway methods. `FactoryStoreRepository` validates the requested registered workspace, then a store client invokes either `bd serve` over loopback HTTP or a bounded `bd` CLI process. Reads are non-mutating and never inherit caller environment variables or credentials.

The snapshot service publishes an in-memory board projection. It uses the store events journal when available and a 30-second poll as a safety net. The browser receives only a change hint and rereads the snapshot RPC; file paths, stderr and ticket bodies do not cross the hint seam. Ticket detail and comment reads use request-scoped direct reads rather than the board projection.

The complete transport and write-boundary contract is documented in [Store transport](reference/store-runtime.md).

## Write path

Mutations are disabled by default. When enabled, `factory.write.issue.*` and delivery methods are registered only after workspace and caller authorization. Delivery policy is store truth; the browser is not permission authority. Direct store clients remain read-only unless a narrow guarded write mode is explicitly constructed.

Use [Authorized write surface](reference/security.md) for method-level behavior and [Delivery policy](reference/delivery-sessions.md) for handoff, review, evidence and integration rules.

## Ticket sessions and scheduler

A ticket has one primary regular-session association stored in the session's `factory/ticket` extension. Browser and scheduler callers use one host-owned ticket phase dispatcher. It owns the canonical episode, role/session, checkout, integrator parent, prompt and idempotency; then it reuses an idle live link, restores an archived link when possible, or creates one only when no valid link exists. Active or ambiguous sessions are never replaced by background admission.

The scheduler owns persisted admission state, selection and runtime launch. It does not write ticket status directly and it does not claim policy authority merely because a ticket is selected. See [delivery and ticket sessions](reference/delivery-sessions.md).

Ticket work has three execution modes, selected from the live ticket row:

| Mode | Workspace | Delivery path |
| --- | --- | --- |
| **managed** | An isolated checkout cut from `factory.repo`, under explicit `worktreeMode=managed` or the applicable global managed-worktree policy | Repository-changing CHECK/review/handoff/integration flow |
| **exclusive-direct** | The ticket's primary `factory.repo`, with explicit direct intent and exclusive ownership | Repository-changing delivery, without creating a checkout |
| **no-checkout** | The agent default workspace or optional plain `factory.workdir`; no checkout is created | Non-code task evidence and closure from `in_progress` |

No-checkout is a strict classification, not a fallback for an invalid code
ticket. It requires `factory.integration=none`, no `factory.repo`, absent or
`none` worktree intent, no legacy checkout metadata, no requirement conflict and
no implementation or delivery evidence. It is exempt from `sessions.worktree`
`auto`/`required`. A no-checkout session may not become repository-changing in
place: active or linked tickets reject reclassification; finish or close the
non-code ticket and file a separate code ticket.

## Delivery lifecycle

Repository-changing work records current-HEAD `CHECK` evidence, follows the configured review/handoff policy, and closes only after the source SHA is verified in the target. A dedicated integration role owns integration. The plugin records and reconciles policy; it is not itself permission to merge.

## Package identity

A build binds the backend bundle, manifest, every hashed Control UI asset and all packaged skill references into an artifact revision. Validation fails on a missing path or hash mismatch. This makes plugin, UI and skill activation observable as one generation.

## Verification

Use the commands, coverage map, and reload procedures in
[CONTRIBUTING.md](../CONTRIBUTING.md). Documentation-only changes do not require
a plugin reload.

## Intentional module-size boundaries

The largest remaining modules are retained as coordinators where splitting them
would separate state that must be observed and committed atomically:

- `browser/pages/workboard/view-dashboard-settings.tsx` owns the cross-section
  draft, inheritance and save transaction. Store, delivery and prompt
  presentation are separate section modules; keeping the transaction in one
  coordinator prevents partial saves when settings span more than one backend
  contract.
- `browser/pages/workboard/workboard-page.tsx` is the browser composition root.
  It binds one factory state, transport, routing, host lifecycle and persisted
  view. Pure overlay and persistence-state rules live in focused helpers; the
  composition order remains explicit in the root.
- `src/factory/scheduler/scheduler-service.ts` coordinates one persisted intent,
  timer generation, receipt history and pass lifecycle. Public contracts and
  delivery projection are separate; further splitting the coordinator closure
  would obscure which state is durable and which operation owns a write.
- `src/factory/scheduler/scheduler-recovery-planning.ts` is one pure recovery
  state machine. Moving each phase to a file would duplicate its shared episode,
  role, blocker and prompt invariants and make branch coverage harder to audit.
- `src/factory/delivery/delivery-evidence-validation.ts` implements one schema
  version as a complete diagnostic pass. Its checks intentionally stay together
  so a valid record is normalized once and all diagnostics are emitted in one
  order; the data model and completion rules are separate modules.

These are semantic exceptions, not a size ceiling. A future extraction should
follow a new cohesive lifecycle or schema boundary rather than divide a file at
an arbitrary line count.
