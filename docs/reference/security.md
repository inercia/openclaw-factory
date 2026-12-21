# Security and write authorization

> **Lifecycle: Current reference.**

Understand the trust boundary, guarded write surface, permissions, audit, conflict handling, and operator approval controls.


## Authorized write surface

Factory exposes a guarded mutation surface for operators and keeps ordinary
reads read-only. Create, update, assignment, status and delete operations are
available only behind the permission and workspace gates described below.

### 1. Why this exists

The Control UI needs to create, edit, assign, move, archive and delete tickets
without bypassing the same guards used by command-line clients. This document
defines one audited implementation instead of allowing each action to invent
its own write path.

Beads stays the only source of truth. The UI becomes a second, audited client of
the same store; agents keep writing with `bd`.

### 2. Supported bd behavior (1.3.4 or newer)

| Fact | Evidence |
| --- | --- |
| Statuses | `bd statuses --json`: open(active), in_progress(wip), blocked(wip), deferred(frozen), closed(done), pinned(frozen), hooked(wip) |
| Optimistic guard | `bd update <id> --if-status <expected>`; a mismatch writes nothing and exits **13**, with `status mismatch: <id> has status "open", expected "closed"` |
| Assignee guard | `bd update <id> --if-assignee <expected>`; the empty string means "currently unassigned" |
| Claim protection | `bd assign` refuses to overwrite another actor's live `in_progress` claim unless `--force` |
| Closing with open children | `bd update --status closed` refuses with open children or a live blocker unless `--force` |
| Delete is preview-first | `bd delete <id>` without `--force` only previews; `--dry-run` previews explicitly; `--cascade` deletes dependents; `--force` performs it |
| Reopen | `bd reopen <id> --reason` sets status open and clears `closed_at`; no guard flag |
| Text input | `bd update --body-file -`, `--design-file -`, `bd comment --stdin`, `bd note --stdin` accept stdin |
| Audit | Global `--actor` (default `$BEADS_ACTOR`); every change appears in `bd history <id>` |
| No-op writes | A guarded update that changes nothing exits 0 and leaves `updated_at` untouched |

### 3. Surface

New namespace `factory.write.*`. Reads keep `factory.viewer.*` unchanged.

| Method | Params | bd command |
| --- | --- | --- |
| `factory.write.issue.create` | workspaceId, title, description?, type?, priority?, labels?, assignee?, board? | `bd create` |
| `factory.write.issue.update` | workspaceId, issueId, expectedStatus, title?/description?/acceptance?/design?/priority?/type?/labels?/notes? | `bd update` |
| `factory.write.issue.assign` | workspaceId, issueId, expectedAssignee?, assignee | `bd update --assignee` |
| `factory.write.issue.assignCascade` | workspaceId, issueId, assignee, expectedAssignee, reassignExisting?, maxDepth?, maxDescendants? | the assign command once per ticket |
| `factory.viewer.issues.assignCascadePlan` | workspaceId, issueId, assignee, reassignExisting?, maxDepth?, maxDescendants? | read-only `bd show` + `bd children` |
| `factory.write.issue.status` | workspaceId, issueId, expectedStatus, status, reason? | `bd update --status` or `bd reopen` |
| `factory.write.issue.delete` | workspaceId, issueId, confirmation, allowOpenEpicChildren? | `bd delete --force` after the ancestry guard |
| `factory.write.issue.comment` | workspaceId, issueId, body, idempotencyKey? | `bd comment --stdin` |
| `factory.write.delivery.review` | workspaceId, issueId, expectedSha, expectedStatus, expectedReadinessRevision, result, text? | Revalidates admitted operator identity and fresh readiness, writes an operator REVIEW comment, then registers the authentic human decision and a primary-session notification intent |
| `factory.write.delivery.publication` | workspaceId, issueId, expectedStatus, expectedAssignee, expectedEvidenceRevision, publishingSession, requestId, pullRequestUrl, repositoryId, workspacePath, branch, sourceSha, boundAt | Verifies the clean publication checkout and atomically records the broker binding without replacing the implementation worktree |
| `factory.write.delivery.integration` | workspaceId, issueId, expectedStatus, expectedAssignee, expectedEvidenceRevision, expectedPolicyRevision, title, body | Host-preflighted guarded metadata write; closes only after verified integration |
| `factory.write.delivery.recover` | workspaceId, issueId, action, blockerCode?, expectedStatus, expectedAssignee, expectedReadinessRevision, expectedPolicyRevision | Revalidates fresh status, assignee, requirements and readiness, then authorizes one blocker-specific prompt or a safe readiness re-read; it writes no ticket data |
| `factory.stores.bootstrap` | none | administrator-only, one bounded `bd init --server`, identity and board read-back, then a locked Gateway config mutation |

Bootstrap is intentionally outside `writes.enabled`: it creates the first store
and therefore requires `operator.admin`, not ordinary ticket-write authority.
It accepts no path or executable from the caller, does not overwrite configured
workspaces, and exposes only typed status data rather than filesystem paths.

Implementation CHECK and agent reviewer REVIEW records use the ordinary
`factory.write.issue.comment` surface. The operator review path is deliberately
separate: `factory.write.delivery.review` derives the operator actor from the
Gateway's admitted request authority, never from params. Its keyed registry is
the authentication boundary for human REVIEW comments; an operator-looking
comment written through another path remains an unregistered diagnostic.
| `factory.boards.upsert` | workspaceId, id (stable key), create?, name?, icon?, color?, clearAppearance? | one `bd create` or `bd update` on a board epic |
| `factory.boards.delete` | workspaceId, id (stable key) | `bd delete --force` after a fresh member check |

Board operations use the same `writes.enabled`, per-workspace allowlist and
`operator.write` scope as issue mutations. Board deletion additionally requires
`writes.allowDelete`. The `create` flag distinguishes a new board from an edit:
when it is true and the key already exists, the response names the existing
board and performs no write. Creation writes an epic plus the
`metadata.openclawFactory` board marker; `openclawBeads` is accepted when editing
boards created by older builds. Presentation fields are patched by replacing the
one marker object, never by writing unrelated dotted metadata keys. A board's
native title is its display name, while the marker key remains stable.

Deletion is a fresh, non-cascading operation. The gateway refreshes the store,
finds the marked epic, and refuses if the projection reports any members. The
error tells the caller to move those tickets to another board or unfile them. Only
a member-free board reaches `bd delete --force`; `--cascade` is never accepted.

Rules that apply to all of them:

- The caller sends a workspace **id**, never a path. The server resolves the root.
- The caller never sends flags. Every flag is composed server-side from an
  allowlisted field set; unknown fields are rejected, not ignored.
- Text travels over stdin (`--body-file -`, `--design-file -`, `--stdin`), never
  through argv, so length limits and quoting cannot become shell or argv problems.
- No mutating command may ever include `--force`, `--cascade`, `--global`,
  `--database` or `--db`. A test asserts this on every composed command.

### 4. Command mapping in detail

#### Create

```bash
bd -C <root> create --title <title> --body-file - --json
   [--type <type>] [-p <priority>] [--labels <csv>] [-a <assignee>]
   [--parent <board-epic>] [--external-ref ui:<token>]
```

`description` goes to `--body-file -`. `--external-ref ui:<token>` carries a
client-generated ULID so a retried create can be reconciled instead of
duplicated: before creating, the server looks for an existing issue with that
external ref and returns it.

#### Update

```bash
bd -C <root> update <id> --if-status <expectedStatus> [--if-assignee <expected>] <fields>
```

Field mapping: `title` → `--title`; `description` → `--body-file -`;
`acceptance` → `--acceptance`; `design` → `--design-file -`; `priority` →
`-p`; `type` → `-t`; `labels` → `--add-label` / `--remove-label` (never
`--set-labels`, which would silently drop labels another writer added);
`notes` → `--append-notes`.

#### Assign

```bash
bd -C <root> update <id> --assignee <assignee> [--if-assignee <expected>]
```

Unassign uses an explicit empty `--assignee` value. The `bd assign` shorthand
does not accept `--if-assignee` in the minimum supported bd 1.3.4; use `update` to apply the
holder check and assignment atomically. A stale guard exits 13 without writing.
`--force` is never passed: an unguarded overwrite of another actor's live claim
is surfaced as `CLAIM_HELD`; the operator recovers it with `bd reclaim`.

#### Assign cascade

Assigning an epic also assigns its descendants, because dispatch, filters and
the scheduler read the assignee of the ticket they act on. The cascade is not a
transaction: it is one guarded assign per ticket, and its report says what
actually landed.

- **Only epics cascade.** The plan reads the ticket and refuses a non-epic; a
  plain ticket keeps the single-ticket assign.
- **Order.** The epic is written first, guarded by the caller's
  `expectedAssignee`. If that write is refused the operation stops: the
  visible intent could not be stored.
- **Traversal.** Descendants are read with `bd children` (which includes
  every status), breadth first, recursing into nested epics. Bounds are 4
  levels and 100 descendants; a caller may lower them, never raise them. A
  bound that was hit, an unreadable subtree and malformed rows are reported
  instead of being silently truncated.
- **Existing assignments.** Unassigned descendants are assigned. Descendants
  already held by the same agent are no-ops. Descendants held by another agent
  are listed in the confirmation and skipped unless the caller explicitly opts
  into `reassignExisting`.
- **Guards.** Every descendant write carries the assignee observed for that
  ticket in the plan. A concurrent change exits 13 for that ticket and is reported
  as a conflict; it is never retried with `--force`.
- **Archived work.** A `deferred` descendant is skipped as archived and
  reported. Closed descendants are assigned like any other ticket.
- **Partial results.** The outcome lists assigned, reassigned, unchanged,
  skipped, blocked and failed ids. Failures stay visible in the UI; a failed
  write never hides the ones that succeeded.
- **Clearing an epic's assignee does not cascade.** Unassigning the epic leaves
  every descendant as it was.
- **Bulk edits do not cascade.** A bulk assignment writes one ticket per selected
  card; the cascade is an action on the epic card itself, where its plan is
  confirmed.

#### Status

```bash
status != closed:  bd -C <root> update <id> --status <status> --if-status <expected>
status == closed:  bd -C <root> update <id> --status closed --if-status <expected> --append-notes <reason>
status == open from closed:  bd -C <root> reopen <id> --reason <reason>
```

Closing goes through `bd update` rather than `bd close` because only `update`
supports the guard; the price is that `close_reason` stays empty, so a caller
reason is appended to notes in the same command. `reopen` has no guard: the
server reads the status first and rejects unless it is `closed`, which bounds the
race to one command and is documented as best effort.

An explicit operator close is not a delivery handoff: the status RPC preserves
the observed `expectedStatus` guard but deliberately does not require delivery
policy, source, review or integration readiness. The command therefore reaches
Beads as the authority. Its genuine refusal for open children, a live blocker or
a changed status is surfaced unchanged as a conflict/error; no `--force` is used.

Refusals that must reach the user, never be bypassed: closing with open children
or a live blocker.

#### Delete

Two steps, both server-side:

1. `bd delete <id> --dry-run --json` returns dependents and what would go.
2. `bd delete <id> --force` after the caller echoes the exact issue id in
   `confirmation`, and only when `writes.allowDelete` is true.

`--cascade` is never used. If dependents exist, the call fails with
`HAS_DEPENDENTS` and lists them; resolving the graph is an operator decision.

#### Comment

```bash
bd -C <root> comment <id> --stdin
```

Append-only. `idempotencyKey` maps to a `--append-notes` marker check plus a
re-read, so a retried request does not duplicate text; if reconciliation is
ambiguous the server reports `INDETERMINATE` instead of writing twice.

#### Delivery policy config (internal)

The delivery policy persistence path writes one allowlisted key at a time:

```bash
bd -C <root> --sandbox config set <custom.delivery.* key> <value> --json
bd -C <root> --sandbox config unset <custom.delivery.* key> --json
```

Only the keys listed in the [delivery policy reference](delivery-sessions.md) are accepted;
the value syntax is deliberately narrow (no whitespace, quotes, control
characters or leading flag-like text). This path is not exposed as an RPC method
yet. It is used by the policy module, which validates enums, booleans and
combinations before composing a command and re-reads the policy after writing.
`bd config set` has no compare-and-swap in the pinned CLI, so the module's
pre-read guard and read-back are optimistic checks, not a fence.

#### Pull-request publication and landing

Pull-request production writes use the OpenClaw publication broker, not `git`
or `gh` calls from the Factory backend. The retained primary ticket session owns
the publication. Factory first reads broker readiness; an observed `published`
receipt is persisted through `factory.write.delivery.publication`, while a
missing, requested, publishing or uncertain receipt is routed back to that exact
session for reconciliation. The production coordinator refuses to invoke the
legacy `gh pr create/edit` compatibility transport.

Factory's reconcile adapter remains authoritative for GitHub `open`, `closed`
and `merged` state. When broker evidence exists, reconciliation filters to the
exact recorded PR URL so another PR on the same head/base pair cannot be adopted.

Landing is an explicit operator action in the Control UI. It inspects the exact
publication binding and current head, then submits `ready`, `close` or `merge`
through the broker with the observed request ID and head. Merge additionally
requires an explicit `merge`, `squash` or `rebase` method. The broker rechecks
operator authority; GitHub remains authoritative for repository permissions,
checks, mergeability and branch protection. ClawSweeper requests are not part
of this flow or Factory's review state machine.

### 5. Concurrency and conflicts

- Every mutating call carries the state the caller rendered from
  (`expectedStatus`, and `expectedAssignee` where it matters).
- Exit code 13 becomes `CONFLICT`, with the current values re-read and returned
  so the UI can reload the card and explain who won.
- One queue per store shared by reads and writes: a write never runs while a
  snapshot read is in flight, so one store never answers two `bd` processes at
  once. A queued write that waits too long fails as `BUSY`.
- The UI never applies an optimistic change that a failed write must undo
  silently: it shows the pending state, then either the confirmed value or the
  conflict.

### 6. Audit

- The server sets `--actor openclaw-beads-ui:<callerProfileId>`; the caller
  cannot supply or override it.
- One structured log line per mutation: method, workspace id, issue id, changed
  fields (names only), result code, duration, caller profile. Never the body
  text.
- `bd history <id>` must name the actor for every change, and the acceptance
  test for each mutation ticket checks exactly that.

### 7. Runner

A second runner mode, not a second implementation: the existing bounded runner
gains a write mode that drops `--readonly`, keeps `--sandbox`, keeps the
timeouts, output caps and kill escalation, and reads text from stdin.

Reads keep `--readonly --sandbox`, because a read path that cannot write is a
property worth keeping.

### 8. Validation and limits

| Field | Rule |
| --- | --- |
| workspaceId | Configured id; unknown ids fail `unknown_workspace` |
| issueId | `^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$` |
| title | 1–200 characters after trimming, no newlines |
| description, design, notes, comment | ≤ 64 KiB utf-8, control characters stripped except newline and tab |
| type | One of bug, feature, task, epic, chore, decision, spike, story, milestone |
| priority | Integer 0–4 |
| labels | ≤ 32 entries, each ≤ 64 characters, no commas |
| status | One of the seven bd statuses |
| assignee | Gateway agent id, or empty to unassign; ≤ 128 characters |
| confirmation | Exact issue id, case-sensitive |

### 9. Threat model delta

| Risk | Mitigation |
| --- | --- |
| A read-only caller mutates a store | Separate scope `operator.write`; every method checks it server-side; tests cover the read-only caller path |
| Actor spoofing | Actor is server-composed; the client has no field for it |
| Flag or argument injection | No caller value becomes a flag; ids and enums are validated against closed sets; text goes over stdin |
| Destructive delete | Off by default, preview required, exact-id confirmation, no cascade, `bd delete` history retained |
| Prompt injection through issue text | Issue content is data; the surface never interprets it. Mutating methods log field names only |
| Write storms from a stuck client | 60 writes/minute per caller, one in flight per store |
| Partial failure across multiple fields | One bd invocation per logical change, so a change is all-or-nothing per command; multi-command sequences (delete preview then delete, create then reconcile) are documented as such |
| A write against the wrong store | Root comes from config by workspace id; store identity is verified as today (project_id, schema, server mode, not redirected) before the first write in a session |

### 10. Config

```json5
{
  plugins: {
    entries: {
      factory: {
        config: {
          executable: "/usr/local/bin/bd",
          workspaces: { myproject: "/srv/beads/myproject" },
          pollIntervalMs: 30000,
          writes: {
            enabled: false,        // master switch, default off
            workspaces: [],        // explicit list; empty means none; ["*"] means every configured one
            allowCreate: true,
            allowUpdate: true,
            allowAssign: true,
            allowStatus: true,
            allowComment: true,
            allowDelete: false,    // destructive, default off
            maxWritesPerMinute: 60,
            maxTextBytes: 65536,
          },
        },
      },
    },
  },
}
```

Fail-closed rules: without `writes.enabled` no write method is registered at all,
so a stale client gets `UNKNOWN_METHOD` rather than a refusal. The same switch
also wraps the composed store client in a read-only guard, so a background
service or replay cannot mutate the store even when the transport advertises
writes; see [store transports](store-runtime.md#writes-and-the-read-only-boundary).
With more than one
configured workspace the per-workspace list must name them explicitly, matching
the read authorizer's fail-closed default.

#### Durable outbox (`writes.outboxFile`, opt-in)

Absent by default. When `writes.enabled` is true and `writes.outboxFile` names an
absolute path, the repository wraps writes in a durable JSONL outbox:

- Before a replayable write (status, assign, update, comment) it appends an
  `intent` record and fsyncs it; after bd answers it appends `confirmed`,
  `rejected` or `reconcile` and fsyncs that too.
- On startup, intents without a terminal record are verified against the store.
  A write that landed becomes `confirmed`; one that did not is replayed only when
  its precondition still holds; anything partial or ambiguous becomes `reconcile`
  and is never reapplied blindly.
- Creates (bd assigns the id), deletes and scheduler actions are not replayed;
  they pass through without a WAL record.
- The file is compacted to unresolved records, bounded by `maxEntries` (256) and
  `maxBytes` (1 MiB), and written with mode `0600`. It holds write payloads, not
  secrets or CLI stderr.

The outbox does not make writes asynchronous: the UI still shows pending until bd
answers, and a returned failure still rolls the card back. Its guarantee is the
crash window between an accepted write and its confirmation.

### 11. Verification invariants

- `scripts/validate.mjs`: accept the declared write methods, keep rejecting SQL,
  workers, dispatch and legacy assets, and reject any method with no declared
  scope.
- `src/factory/support/ui-hygiene.test.ts`: keep the no-write rule for the read path; add
  positive assertions for the declared controls.
- `src/factory/plugin/cutover.test.ts` and the runtime surface test: assert the exact
  method list and the scope per method.
- Config schema and plugin tests: the `writes` block and its defaults.
- Docs: README, `docs/README.md` and the skill description. Reads must still never
  write; the docs must state
  exactly which operations exist and who may call them.

### 12. Test strategy

- Contract tests per method against a fake `bd` fixture: exact argv, stdin
  payload, and the parsed result.
- Guard tests: exit 13 becomes `CONFLICT` with current values; the caller's
  rendered state is echoed back.
- Refusal tests: claim held by another actor, close with open children, delete
  with dependents, create with an invalid type.
- Prohibition tests: no composed command contains `--force`, `--cascade`,
  `--global`, `--db` or `--database`; no caller value appears as a flag name.
- Gate tests: disabled config yields no methods; per-workspace list excludes a
  workspace; `allowDelete` false blocks delete but not update.
- Audit tests: the actor is server-composed and appears in the logged line.

### 13. Decisions

1. **Archive is `deferred`.** bd has no archive concept. `deferred` is a real
   status, reversible, and visible as its own column, so the UI keeps the
   Archive wording and maps it there. Rejected for v1: a label or metadata
   convention, because an invisible convention is worse than a column.
2. **Never `--force`.** Not for claims, not for closing parents, not for delete
   dependents. Every refusal is surfaced with the command an operator can run.
3. **Guarded close over `bd close`.** Loses the free-text `close_reason`, gains a
   real conflict guard; the reason is appended to notes in the same command.
4. **Reads stay read-only.** The write path is a second runner mode; the read
   path keeps `--readonly`.
5. **One namespace per concern.** `factory.viewer.*` reads, `factory.write.*`
   mutations, so a scope audit is a prefix match.
6. **The CLI is the write transport unless HTTP is explicitly selected.**
   `store.writeTransport` defaults to `cli`, so bd hooks and the per-command
   auto-commit keep running. `store.writeTransport: "http"` prefers `bd serve`
   for the mutations it advertises and completes the rest (delivery evidence,
   metadata, config, scheduler, delete, boards) through the CLI; a mutation is
   never retried after an ambiguous answer. See
   [store transports](store-runtime.md#writes-and-the-read-only-boundary).

### 14. Current limitations

- Comment editing or deletion: not exposed, `bd` does not offer it.
- Field-level history in the drawer: needs `bd history`, tracked separately.
- A background retry queue for writes made while the store is unreachable:
  deliberately absent. The outbox exists for crash safety, not for offline
  write-behind; replaying an unknown outcome would risk overwriting newer data.

### Explicit assignee repair

`writes.repairAssignees` defaults to false. With writes enabled for the requested
workspace, it registers `factory.write.issue.repairAssignee` (`operator.write`).
Params are `workspaceId`, `issueId`, `expectedAssignee`, and `confirmation` equal
to the issue ID. With either gate off, no method is registered. The capability
appears as `writes.repairAssignees` in the workspace listing.

The server, not the browser, resolves strict run actors against `agents.list` and
checks bounded full `sessions.list` pages for links in the `factory/ticket` namespace.
Every matching session must have `hasActiveRun === false`; unlinked tickets require
a complete listing. Unknown facts fail closed. Native in-progress and hooked
claims are refused. The bd write also guards status and assignee, without force.

An audit-intent comment must succeed before assignment. A successful assignment
is logged, then receives a completion comment. `audit_failed` means assignment
changed but completion commenting failed; the intent remains. Failed guards and
uncertain effects are not retried or rolled back over concurrent work. Bulk is a
bounded UI sequence of these independent calls, not an atomic transaction.


## Configure agent access, writes and permissions

### 5. Agent access

Agents use `bd -C <root>`; the plugin is not in that path.

| Context | Access |
| --- | --- |
| Unsandboxed | Host root directly |
| Docker/Podman, writer | `binds: ["/srv/beads/myproject:/beads:rw"]` + `dangerouslyAllowExternalBindSources: true` |
| Docker/Podman, reviewer | Same mount with `:ro` |
| Role-required guest | Capped at `ro`; reads, cannot claim/close |
| Remote SSH/OpenShell/Crabbox | Unsupported in v1 (no bind) |

Mount only the store, never `~/.openclaw`, and never copy the store into a
workspace. Verify the same identity from the agent: `bd -C /beads context --json`
must show the same `project_id` as the host. Full examples:
[development guide](../../CONTRIBUTING.md).

### 6. Writing (opt-in)

The read path never writes. Mutations exist only when the operator enables them
for explicit workspaces:

```json5
{
  plugins: {
    entries: {
      factory: {
        config: {
          writes: {
            enabled: true,          // master switch, default false
            allowDelete: false,     // destructive, default false
            workspaces: ["myproject"], // ["*"] for every configured workspace
          },
        },
      },
    },
  },
}
```

| Operation | Method | `bd` command | Notes |
| --- | --- | --- | --- |
| Create | `factory.write.issue.create` | `bd create --status` | Status from the chosen column; `ui:` external ref reconciles retries |
| Update | `factory.write.issue.update` | `bd update` | Title, priority, type, acceptance, labels as a difference, notes; description and design over stdin |
| Assign | `factory.write.issue.assign` | `bd assign` | Never forces a claim; a held claim returns CONFLICT |
| Assign epic cascade | `factory.write.issue.assignCascade` | guarded `bd update --assignee` per ticket | Confirmed against `factory.viewer.issues.assignCascadePlan`; bounded to 4 levels / 100 descendants; conflicts are listed, not overwritten |
| Status | `factory.write.issue.status` | `bd update --status` | Guarded by the status the caller rendered from; exit 13 becomes CONFLICT |
| Delete | `factory.write.issue.delete` | `bd delete --force` | Requires `allowDelete` and repeats the issue id as confirmation |
| Store metadata | `factory.write.store.update` | one `bd config set` or `unset` per changed key | Only known store keys; cleared values are unset and unknown keys are preserved |

Rules that always hold: caller values never become flags, no composed command
carries `--cascade`, `--global` or a database override, the actor is composed
server-side (`bd history` shows it), and every change is one `bd` invocation.
Archive is `deferred`; restoring reopens. Delete is not reversible.
Status here is for explicit human moves and close/archive actions; launching a
session for an agent is not one of them. Start, Resume, Unblock and the
scheduler create or wake a session and send the prompt, and the assigned agent
performs the lifecycle `bd` write itself.

After enabling, restart the Gateway and confirm:

```bash
openclaw gateway call factory.viewer.workspaces.list --json
## writes: { enabled: true, allowDelete: false, create: true }
```

### 6.1. Delivery settings, handoff and recovery

Delivery is an opt-in **store-wide** workflow, independent of board presentation
and ordinary issue writes. `delivery.defaults` supplies plugin settings that are
seeded into missing `custom.delivery.*` keys when a verified writable store is
first opened. Existing store values win; subsequent settings changes do not
rewrite an initialized store. The built-in defaults enable linked-session
automatic execution while keeping review off and cleanup manual. Seeding merges
the two custom statuses into `status.custom` and writes `initialized=true` only
after verification. With writes disabled, the board remains readable and the
scheduler reports that defaults were not seeded. Operators can still explicitly
save a complete policy through the Delivery section of Dashboard settings. Never
edit the live store policy as a test fixture.

Dashboard settings are a store (workspace) surface, not an individual board
surface. Future sections use one store settings seam for reads and writes:

- Store metadata uses the `custom.openclaw.dashboard.*` namespace. An
  established domain namespace such as `custom.delivery.*` remains unchanged.
- Each setting resolves as **store value > plugin config default > built-in
  default**. Plugin configuration supplies defaults for stores without their
  own value and never rewrites an existing store override.
- Opening a section or resolving its values performs no write. Each section
  exposes its own loaded value, load error and `canSave` state.
- A section is read-only when the page lacks write capability or its loaded
  state cannot be saved. Read-only sections keep fields disabled and omit Save;
  an unloaded section shows its loading or existing load-error state instead
  of inventing defaults.

Read policy with the same configured workspace/store an agent will use:

```bash
bd -C <store-root> config list --json
bd -C <store-root> show <ticket-id> --json
```

The supported choices are:

- `integration_mode=direct_merge` for verified local-target ancestry, with no
  push or deployment required by the current contract, or `pull_request` for
  authoritative merged-PR evidence.
- review `required` and reviewer `agent`, `human` or `either`, independently or
  non-independently. Saving these values requests no review.
- integration `execution=manual` with `trigger=explicit`, or linked-session
  execution with an explicit or separately authorized automatic trigger.
- `cleanup.after_integration=manual` or guarded `automatic` cleanup only after
  verified integration. Pre-completion retention is never optional.

The operational sequence for code is:

1. The primary agent commits, runs verification and posts exactly one
   `PROGRESS: CHECK: <sha>: OK: <verification>` comment for that HEAD, then
   keeps the primary session and worktree linked.
2. With review required, the ticket moves to `in_review`; the agent reviewer
   posts a `PROGRESS: REVIEW: <sha>: OK|FAILED: <findings>` comment for the
   exact SHA. An implementer never writes its own agent review. Human decisions
   use the authenticated UI flow below, not an ordinary comment written in the
   ticket composer.
3. The verified handoff is `ready_to_integrate`. A new commit makes old CHECK
   and REVIEW records stale automatically.
4. Reconcile existing effects first. A direct merge is verified in the local
   target; PR publication alone remains pending until provider-confirmed merge.
5. Record one validated `PROGRESS: DELIVERY: INTEGRATED:` comment for the
   resulting commit/merge, then close. A commit, review, push, created PR or
   ended agent run is not delivery.

For research and other non-code work, closure uses explicit rationale and
verification evidence instead of inventing a merge. Containers close only when
their children close. Every implemented ticket must still retain concrete
evidence of what was checked.

If an implementation is already present but not yet marked delivered, repair
that one ticket in place: re-read policy and progress records, verify checkout and target
ancestry, reconcile the existing merge or PR, and only then record completion.
Do not publish again on an uncertain response and do not bulk-reopen historical
tickets. A conflict, dirty tree, target advance, missing authority, unsupported
policy or unusable primary session is a visible blocker with retained work, not
a cue to create a replacement session or discard the branch.

Verified delivery closes post one append-only `PROGRESS: DELIVERY:` comment,
then use one guarded `bd update`: preserve the freshly observed assignee and
status, set `closed`, and re-read the ticket. New final delivery evidence is
never appended to notes.
The dedicated integrator actor is attribution only; it does not replace the
stable Gateway assignee. Stale assignee/status guards and genuine Beads
refusals remain visible. Never repair a stale or refused close with `--force`.

Human reviews, explicit integration and unavailable capabilities stay pending
without a model wake-up. A phase prompt may resume work that was already
authorized; it is not authority for a new review, merge, push or PR. Native
`bd update --status` and `bd close` bypass plugin transition guards, so agent
guidance and operator discipline must enforce this contract themselves.

The exact policy, status categories, evidence schema, matrix, limitations and
recovery procedure are normative in
[delivery reference](delivery-sessions.md). The disposable regression matrix and
fixture-only verification commands are indexed in
[development guide](../../CONTRIBUTING.md).

#### 6.2. Approve, reject or override a human review

Human and agent decisions remain separate facts. In `reviewer=human`, only a
registered human decision can satisfy the normal review gate. In `both`, agent
OK plus human OK is required unless an explicit human override is registered.
A human FAILED is authoritative over agent OK. A human OK can override a
missing, pending or failed agent decision only when the backend records the
override authority and its rationale.

Use the delivery detail panel while the ticket is in `in_review`:

1. Verify the displayed current source SHA and CHECK result. A stale dialog,
   failed CHECK, dirty checkout or unavailable readiness cannot submit.
2. To approve normally, choose **Approve revision**. Notes are optional when the
   agent review is already OK. Confirm the dialog's exact SHA and submit.
3. To reject, choose **Reject revision**, enter the correction reason and
   submit. The reason is required. The decision moves through the guarded
   reconciler to `in_progress`, and the retained primary prompt quotes the
   operator reason as untrusted data so the implementation can be corrected.
4. To approve despite a missing, pending or FAILED agent review, choose
   **Approve anyway**, enter the override rationale and submit. The dialog uses
   the current exact SHA and `in_review` readiness revision. The resulting
   human override can satisfy review gating and proceed to handoff, but it does
   not become an agent approval.
5. Check the receipt. **Sent** means the retained primary session accepted the
   notification; **pending/needs recovery** preserves the human decision. Use
   the offered retry for the same decision. Stable readiness, decision and
   notification identifiers prevent duplicate REVIEW comments and duplicate
   prompts after a lost or partial response.

The backend derives `openclaw-operator:<profileId>` from admitted request
authority. It is not a value the browser supplies. The ordinary ticket comment
RPC, a pasted `PROGRESS: REVIEW:` comment, or an operator-shaped actor string
does not authenticate a human review. Only the exact comment registered by
`factory.write.delivery.review` becomes `humanReview`.

An override changes **review gating only**. It never waives CHECK, exact-SHA,
clean-worktree, policy, source/target identity, publication-binding or verified
integration guards. A new commit makes all previous agent and human decisions
stale and starts another review round.

### 7. Permissions

- Reads are registered with `operator.read`.
- Writes are registered with `operator.write` and only when `writes.enabled` is
  set; with writes off the methods do not exist at all.
- One workspace: an `operator.read` caller may read it.
- Multiple workspaces: Factory uses the Gateway's admitted per-call authority
  to authorize only the workspaces explicitly configured on that installation.
  A call without current `operator.read` authority receives no workspaces and
  every unknown or non-configured workspace remains forbidden. Test hosts may
  still inject a narrower authorizer; the single-store legacy fallback remains
  compatible with hosts that do not expose request authority.
- The store is shared: every authorized viewer and every bound agent can read
  every board. Boards are not an access boundary.
- The plugin returns no filesystem paths, CLI stderr, revisions or arbitrary
  metadata. Issue text is rendered as text.
