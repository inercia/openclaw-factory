# Store and runtime

> **Lifecycle: Current reference.**

Understand store identity, bd contracts, transports, snapshots, change delivery, supported scale, workspaces, and runtime data flow.


## Store transports

Factory reaches a Beads store through one interface, `FactoryStoreClient`
(`src/factory/store/store-client.ts`). Two adapters implement it:

| `store.transport` | Adapter | Backing |
| --- | --- | --- |
| `auto` (default) | `HttpStoreClient` with the CLI as fallback | prefers HTTP, degrades per operation and per workspace |
| `cli` | `CliStoreClient` | one `bd` process per call, serialized per store |
| `http` | `HttpStoreClient` | `bd serve` over loopback HTTP; never falls back |

Everything above the seam — the repository, the snapshot service, the browser
transport and the write surface — stays unchanged. The transport is named once
in the startup log and exposed in snapshot diagnostics.

### Configuration

When no workspace is configured, `factory.stores.bootstrap` is an
administrator-only first-use operation. The workspace id is always `default`.
Its root is `<OpenClaw state>/plugins/factory/stores/default`, or
`<store.defaultRoot>/default` when the operator already set that parent. The
operation checks the minimum `bd` and Dolt versions before creating
anything, runs `bd init --server` only in the bounded absolute destination,
refuses a non-empty unrelated destination, verifies server-mode identity and a
`list` read, and writes the workspace through the Gateway config mutation path
only after verification. The same operation adopts a valid store already at
that destination. A failed config write leaves the verified store available for
an idempotent retry; an invalid or partial initialization is cleaned up.

Bootstrap never accepts a caller-supplied executable, root, database name or
`--global`/`--database`/`--db` flags. Existing configured workspaces are read and
verified, never replaced or reinitialized. A plugin reload adopts the persisted
workspace; the bootstrap receipt alone is not proof that the new binding is
active. After an accepted receipt, the Control UI keeps setup recovery visible
and uses bounded exponential read-back attempts for the replacement binding;
an old retiring binding or delayed registration does not turn a committed
store into a second no-workspace setup.

```json
{
  "store": {
    "transport": "auto",
    "writeTransport": "cli",
    "http": {
      "baseUrls": { "openclaw-beads": "http://127.0.0.1:7331" },
      "actor": "openclaw-factory-plugin",
      "timeoutMs": 15000,
      "maxConcurrency": 4,
      "serve": { "enabled": true, "readinessTimeoutMs": 15000 }
    }
  }
}
```

- `transport` selects the read transport: `auto` (default), `cli` or `http`.
  `auto` provisions a stable loopback endpoint for every configured workspace
  missing an explicit base URL. Before that endpoint is ready, and after an
  endpoint failure, each operation can still answer from the CLI. `cli` is a
  full opt-out. `http` also provisions missing endpoints, but fails closed if
  none can be made ready.
- `writeTransport` selects the mutation transport: `cli` (default) or `http`.
  It may be `http` only when `transport` is `http` or `auto`, because the
  endpoint and its capabilities are validated by the read transport.
- `baseUrls` is an optional map of configured workspace ids to explicit
  loopback URLs. Explicit entries win and are never rewritten; missing entries
  use the persisted allocator.
- `actor` is the caller-asserted actor every write body carries. It defaults
  to `openclaw-factory-plugin`, the same value the CLI adapter exports as
  `BEADS_ACTOR`. A configured-but-blank actor is a configuration error.
- `timeoutMs` bounds one HTTP request. It defaults to the runner's
  `BD_READ_BUDGETS.timeoutMs`.
- `maxConcurrency` bounds concurrent HTTP requests. It defaults to 4 and is
  independent of the CLI runner: `globalConcurrency: 2` and `perStoreQueue: 8`
  still describe child processes and are never raised by this transport.
- `serve.enabled` turns on the managed lifecycle below. It is on by default
  for `auto` and `http`; set it to `false` to opt out of endpoint provisioning
  and process management. With zero configured workspaces nothing starts.
  `readinessTimeoutMs`
  bounds how long a freshly started server may take to answer for this store
  (default 15 s).

The endpoint must be `http` on `127.0.0.1`, `::1` or `localhost`, with no
credentials, query or fragment. `bd serve` refuses to bind beyond loopback
without a token file, and Factory never configures one; the configuration is
rejected at load time rather than failing at request time.

### Workspace identity over HTTP

v0's `/v0/beads/context` omits `is_redirected`, `is_worktree` and
`cwd_repo_root`, so a successful HTTP reply is not proof of a local store.
Both `http` and `auto` therefore read `where` and the in-root CLI
`context` through the CLI client, and the registry still requires
`is_redirected: false`, `is_worktree: false` and the matching `.beads`
path. Missing proof is `invalid_store_payload`; it is never treated as false,
and an explicit `true` remains `store_redirected` or `store_worktree`.

That proof is cached per workspace for 60 s (`identityProofTtlMs`), because a
board refresh must not spawn two `bd` processes each time. The endpoint
context is still fetched and compared on every verification, so a different
project or database is rejected immediately and drops the cached proof; the
transport's `invalidate()` also drops it. An `auto` client defaults
`identityReader` to its CLI fallback so identity verification cannot be lost
by construction.

### Multiple-store isolation

The workspace ID is part of every read, write, cache, change subscription,
lease, endpoint allocation and browser key. The browser additionally qualifies
ticket and board IDs in the all-stores view, so two stores with the same Beads
prefix or identical issue IDs remain distinct. A same-site switch detaches an
older in-flight snapshot and keeps filters, empty-column state and card detail
separate by workspace.

Configuration fails closed before startup when workspace IDs resolve to the
same or overlapping filesystem roots. Verification also rejects two workspace
IDs that report the same project identity. An unreachable or invalid workspace
is therefore a failure for that selection, never a reason to return another
store's snapshot or fall through to a differently configured root. The
single-workspace path remains unchanged: one configured workspace is selected
implicitly, while multiple workspaces require an explicit selection.

Availability is per configured workspace. A missing mount, unreadable store or
failed identity check leaves the other workspace entries loadable. The workspace
list reports the affected id as `unavailable` with a path-free, actionable
`availabilityError`; selecting it still yields only that store's bounded error
view. Refresh repeats verification, so restoring the same root or store is
detected without changing configuration or reloading the Gateway.

### Verifying multiple stores safely

Use two or more disposable server-mode stores on an isolated Dolt server. Give
them distinct project databases but use the same issue prefix and deliberately
reuse issue IDs, board keys and column names. This makes leakage observable.
Initialize and seed only directories below a temporary fixture root; never run
`bd init`, delete commands or reconfiguration against the canonical Factory
store.

The repeatable automated regression set is:

```bash
npx vitest run --config ./vitest.config.ts \
  src/factory/store/workspaces.test.ts \
  src/factory/store/snapshots.test.ts \
  src/factory/store/repository.test.ts \
  src/factory/gateway/snapshot-and-boards.test.ts \
  src/factory/gateway/issues-and-comments.test.ts
NODE_ENV=development npx vitest run --config ./vitest.browser.config.ts \
  browser/lib/factory/transport/snapshot-coordinator.test.ts \
  browser/pages/workboard/factory-store-switcher.test.ts
```

For live Control UI verification, use an authorized disposable installation or
test Gateway, not the live production configuration. Point it only at the
temporary roots, enable writes only for the corresponding fixture workspace
IDs, and capture the prior configuration before opening the UI. Verify in both
the individual-store and all-stores selections that snapshots, boards, detail,
comments, filters, refreshes and a guarded status write remain in the selected
store. Switch `A -> B -> A -> B` before and after the write. Then exercise a
missing root, a malformed context and duplicate or nested workspace mappings;
each must show an explicit store error. Finally stop the disposable services,
remove the temporary fixture tree and confirm both the canonical `bd where
--json` / `bd context --json` identity and configuration are byte-for-byte
unchanged. A real-browser pass complements the focused UI suite; the suite alone
does not prove the installed Gateway configuration or asset revision.


### Supervised `bd serve` lifecycle

With the default `store.http.serve.enabled: true`, the plugin owns the
endpoint instead of requiring an operator to keep one running. `src/factory/store/serve-server.ts` follows
the Dolt server pattern:

- **Allocate first.** A workspace without an explicit URL receives a persisted
  assignment from `store.http.portBase` (default 7331) and the bounded
  `portWindow` (default 100, maximum 1000). Allocation is keyed by workspace and
  verified project identity; occupied unrelated ports are skipped, and
  identity-mismatched persisted assignments are left untouched.

- **Adopt first.** A `GET /v0/beads/context` whose `beads_dir` resolves to
  `<root>/.beads` is adopted as-is (`owned: false`). A plugin reload never forks
  a second server for one store, and an adopted server is never stopped by the
  plugin.
- **Fixed port.** A configured base URL must carry an explicit port, and the
  server starts with `bd serve --addr <host>:<port>` in the workspace root. A
  fixed port is the only mutual exclusion `bd serve` offers: a second server
  fails to bind instead of running invisibly on an ephemeral one.
- **No hijacking.** A port that answers TCP but does not return this store's
  context is a `port_conflict`; the plugin refuses to bind over another
  process. A bd older than 1.3.4 fails with `serve_unsupported`.
- **Owned output.** stdout and stderr append to `<root>/.beads/factory-bd-serve.log`;
  the log path is in the diagnostics payload with the phase, pid and health.
- **Cached liveness.** `GET /healthz` (liveness only; it never touches the
  database) every 15 s, cached for 5 s, so a snapshot poll cannot queue behind a
  health check.
- **Restart with bounds.** An owned server that exits restarts after 0.5 s, 1 s,
  2 s, 4 s and 8 s; after five attempts the phase becomes `failed` and reads stay
  on the CLI fallback. An adopted server that dies is reported, not restarted:
  the plugin does not race the operator's own supervisor.
- **Detach last.** Plugin disposal stops admissions and supervision after the
  store client, but leaves managed `bd serve` and Dolt processes running. The
  replacement runtime adopts both endpoints, retaining Dolt's persisted
  pid/port, so a temporary prerequisite failure or config hot reload cannot
  discard the database endpoint. Explicit store cleanup remains an operator
  operation through `bd dolt stop`.

The startup sequence is ordered: the Dolt server for the workspace starts (or
is adopted) first, the effective endpoint is allocated or selected, then
`bd serve` starts against it. A failure at any step is a warning with the
reason; registration never fails because an endpoint is unavailable, and
`auto` keeps serving reads from the CLI.

Diagnostics expose the state under `repository.serveServer` next to
`repository.doltServer`, including endpoint source (`explicit`, `persisted`,
`new` or `fallback`), phase and port when an endpoint is known.

### HTTP concurrency

`HttpGate` bounds HTTP requests with `store.http.maxConcurrency` (default 4), a
queue of `maxQueue` (the runner's `maxQueue`, 32) and a slot wait of
`maxQueueWaitMs` (5 s). Over those limits the request fails with `queue_full` or
`queue_timeout` instead of growing without bound. `stats()` reports
`{ active, queued }` for that gate, so the diagnostics queue counters describe
the transport actually in use.

This is deliberately separate from the CLI runner: one HTTP request is one
server-side query with a 16-request in-flight limit inside `bd serve`, while one
CLI read is a process. Raising `perStoreQueue` would only move the saturation.
### Capability negotiation

`GET /v0/beads/context` is the handshake. The adapter reads its
`capabilities` list and dispatches on tokens, never on `bd_version`:

| Operation | Token |
| --- | --- |
| list issues (and children via `parent=`) | `issues.list` |
| one issue, its comments and dependents | `issues.get` |
| ready work | `ready.list` |
| config list | `config.list` |
| status, assign, field update | `issues.update` |
| create | `issues.create` |
| comment | `issues.addComment` |

A failed handshake is final for a recovery window, not for the process: for
`recoveryProbeMs` (10 s by default) reads delegate to the fallback instead of
dialing the dead endpoint on every call, then one handshake is attempted again.
The lifecycle supervisor also calls `invalidate(workspaceId)` after it starts or
adopts an endpoint, so a restart is picked up immediately. In `http` mode there
is no fallback, so the operation fails with `invalid_request`.

A request that dies at the HTTP layer — refused connection, timeout, truncated
body — is not an answer from the store. In `auto` mode that read is served from
the CLI and the cached handshake is dropped, so killing `bd serve` degrades the
board instead of breaking it. A write never takes that path: an ambiguous
mutation is surfaced, never replayed on the other transport.

### Payload shapes

The adapter returns the payload shape the CLI produces, so `decode.ts` and its
bounds stay the single decoder:

- `list`, `ready` and `children` return the `items` array of their page.
- `show` wraps the single `IssueDetails` object in a one-element array, which
  is what `bd show --json` emits.
- `comments` reads `GET /v0/beads/issues/{id}?include_comments=true`; v0 has
  no `GET` on the comments path.
- `config` converts the v0 settings list into the CLI's flat string map.

Reads that v0 does not serve — `version`, `where`, `statuses`, `blocked` —
and writes whose v0 shape is not implemented here (wake, scheduler,
delivery evidence, delivery setup, delete, board create/update/delete, a
`create` carrying checkout intent, an `update` touching metadata keys) use the
fallback when one exists and fail loudly otherwise.

### Writes and the read-only boundary

Mutating RPCs exist only when `writes.enabled` is true. That registration gate
reads configuration and never a transport capability, so a `bd serve` that
advertises `issues.update`, `issues.create` and `issues.addComment` cannot widen
a plugin the operator left read-only. The same switch wraps the composed store
client in a read-only guard (`createReadOnlyStoreClient`): a scheduler service, a
deferred wake, an outbox replay or any future caller gets
`invalid_request: Writes are disabled by configuration` without reaching the
transport. Reads, the context probe and queue counters keep working.

The mutation transport is separate from the read transport and defaults to the
CLI:

| `store.writeTransport` | Behaviour |
| --- | --- |
| `cli` (default) | Every mutation is one `bd` process: bd hooks and the per-command auto-commit run as they always did. |
| `http` | An advertised mutation is `PATCH`/`POST` against `bd serve` with the configured actor. Anything v0 does not serve (delivery evidence, metadata patches, config, scheduler, delete, boards, a create carrying checkout intent) is completed by the CLI write client. |

Preferring HTTP for writes without a validated endpoint is a configuration
error, not a silent fallback. HTTP writes are an explicit opt-in because they
change what a mutation leaves behind:

- `bd serve` does not fire bd hooks. A store hook that reacts to a status or
  comment change runs for a CLI write and not for an HTTP write.
- The auto-commit deferral machinery does not run per request. The change is
  visible to subsequent reads through the same server, but the plugin never
  assumes a commit happened: delivery evidence is a guarded metadata write that
  is read back, and a CHECK record is an ordinary comment read back from
  `GET /v0/beads/issues/{id}?include_comments=true`.
- A close over HTTP is the server's own close: the CLI's open-children and
  live-blocker refusal is not the same code path. The CLI remains the safe
  default.

Guards keep their meaning on both transports: `expected_status` and
`expected_assignee` travel in the HTTP body, a `409 precondition_failed` maps to
`conflict` exactly like exit 13 from the CLI, and no write is retried after an
ambiguous response. The default HTTP actor is `openclaw-factory-plugin`, the same
value the CLI bridge exports as `BEADS_ACTOR`; a configured-but-blank actor is
rejected before any request.

### Errors, budgets and retries

`application/problem+json` maps onto the existing taxonomy:

| HTTP | `Problem.code` | `FactoryReadError.code` |
| --- | --- | --- |
| 404 | `not_found` | `not_found` |
| 400 | `invalid_argument`, `invalid_cursor` | `invalid_request` |
| 409 | `precondition_failed`, `already_claimed`, `not_closable`, `dependency_*`, `already_exists` | `conflict` |
| 503 | `busy` | `store_locked` |
| any | other | `command_failed` |

A response body is capped at `BD_READ_BUDGETS.maxStdoutBytes` while streaming,
and a page is capped at `maxRows`; both produce the same codes the CLI adapter
uses (`output_too_large`, `row_limit`). One request is bounded by
`timeoutMs`. **No request is retried** — a write is atomic and an ambiguous
answer must surface.

### Change stream: the events journal over SSE

The change source is the durable events journal that `bd` already writes in
sequence. The store's `.dolt/noms` files belong to the Dolt server and the
embedded filesystem watcher was deleted with the embedded store mode.

- Provisioning. Server mode enables the journal with
  `bd config set events-journal true` and logs it once. `bd serve` reads the
  flag at startup, so `bd serve` must be restarted after the change; until then
  `GET /v0/beads/events:watch` answers 409 `events_journal_disabled`.
- Stream. `GET /v0/beads/events:watch?since=N` is `text/event-stream`: a
  `retry:` hint followed by `id: <seq>` and
  `data: {"seq","ts","op","issue_id","actor","issue?"}` blocks. `since` is
  exclusive, so a reconnect resumes without a gap or a duplicate.
- Checkpoint. The last applied `seq` is persisted per workspace **and replica**
  in `plugins/factory/journal-checkpoints.json` under the OpenClaw state
  directory. A checkpoint from another replica is never reused: the journal's
  sequence space belongs to the replica that wrote it.
- Coalescing. Journal records feed `src/factory/store/store-change.ts`: a 250 ms
  debounce, a 1 s maximum wait and a 500 ms throttle, and only mark the snapshot
  dirty. No journal record reaches a client.
- Fallback. A dropped stream reconnects with jittered exponential backoff
  (1 s to 30 s) while it resumes from the checkpoint. A saturated server
  (503 `events_watch_saturated`, `Retry-After`) is drained through the
  bounded `GET /v0/beads/events?since=N&limit=N` page and retried. A disabled or
  absent journal degrades once with one log line; the 30 s snapshot poll stays
  the safety net, so writes and the UI are never blocked.
- Selection. The journal is the only push source. It is used when the transport
  is HTTP and `watch.enabled` is on; otherwise the 30 s snapshot poll is the
  only source. The startup log names it (`store change source is the events
  journal over SSE`, or `... the snapshot poll only`).

#### Measured behaviour

On a throwaway server-mode store (bd 1.3.4, Dolt 2.6.0) with this client:

- A `bd comment` written while the stream was open reached a refresh 775 ms
  after the command started (the CLI call itself took 151 ms).
- Killing `bd serve` mid-stream and restarting it resumed from the checkpoint
  (seq 10 to 11) with no gap and no duplicate.
- Replaying the whole 111-record backlog as one burst produced a single
  refresh, 259 ms after the stream opened.
- 100 sequential writes over 15.2 s produced 17 refreshes: the 500 ms throttle
  bound, not one refresh per write.
- With the journal disabled, the client degraded exactly once with one log
  line and left the snapshot poll as the change source.

#### Journal limits

- The journal is per **branch working set** and per **replica**. It records the
  mutations committed on the writer's active branch; a branch checkout, a
  `bd dolt pull` or a merge does not carry journal rows across. Each replica has
  its own sequence space, so a consumer that mirrors a synced store must
  re-baseline after a sync.
- Raw DML through `bd sql` bypasses the mutation seam and is **not** journaled.
- A pull or merge is **not** journaled as a local mutation: those rows arrived as
  data, not through this clone's write path.
- Retention is bounded automatically to `events-journal-retain-days` (7 by
  default) and `events-journal-retain-rows` (100k by default). A checkpoint
  below the floor is answered with `journal_truncated`; the client resets to
  0 and re-reads the store.
- `bd serve` holds at most 48 concurrent journal streams; beyond that it
  answers 503 and the client falls back to the bounded catch-up page.


### Reference read-latency measurement

Live board, 72 issues, `bd` 1.3.4 with the managed Dolt 2.6.0 server, one
`bd serve` on loopback, 30 sequential calls per operation through
`HttpStoreClient` while no other client was active:

| Read | HTTP mean | HTTP p95 | CLI mean | CLI p95 |
| --- | --- | --- | --- | --- |
| `list` (`issues.list`) | 19.7 ms | 23.3 ms | 96.2 ms | 110.0 ms |
| `show` (`issues.get`) | 14.6 ms | 18.6 ms | 90.9 ms | 104.5 ms |
| `config` (`config.list`) | 1.3 ms | 2.4 ms | 72.1 ms | 82.2 ms |
| `comments` (`issues.get`) | 12.3 ms | 14.1 ms | — | — |

The same run used `store.transport: "auto"` with the CLI as the fallback and a
`bd` shim that logged every invocation: the hello, list, show, config and
comment reads spawned no `bd` process, and the two reads v0 does not serve
(`statuses`, `version`) produced exactly the two expected CLI calls. Killing
`bd serve` between two batches left the board usable: the three reads after the
kill succeeded through the fallback (three `bd` calls), while the three before
it needed none.
### Verification status

Unit coverage uses a local fake HTTP server (`src/factory/store/http-store.test.ts`)
for capability gating, fallback, the error table, both byte and row budgets, the
timeout path and the write bodies. `src/factory/store/write-parity.test.ts` pins the
parity claims above: the same conflict code from exit 13 and HTTP 409, the same
default actor (and a refusal for a blank one), one delivery evidence comment per
write, and one CLI completion for a delivery record v0 does not serve. The
read-only boundary is covered by `store-client.test.ts`, `gateway.test.ts` and a
plugin-level test where a fake `bd serve` advertises writes to a read-only
configuration. The lifecycle is covered by `serve-server.test.ts` with a fake
launcher and an HTTP fixture: adoption without a second process, the start
arguments and log path, a foreign endpoint refused as `port_conflict`, an old
bd refused as `serve_unsupported`, and a bounded restart after an exit.
`http-store.test.ts` covers the transport-failure fallback, the recovery window
with `invalidate`, the refusal to delegate a write, and the concurrency gate.

The live parity test (`src/factory/store/http-store.live.test.ts`) spawns a real
`bd serve` only when `FACTORY_HTTP_TEST_STORE` names a disposable store copy,
and skips with the server's own message otherwise. `bd serve` requires a Dolt
SQL server, so the fixture must be a store initialized with `bd init --server`
against a running `dolt sql-server` (2.6.0 or newer). Enable the write half with
`FACTORY_HTTP_TEST_WRITE=1`.

That run has been executed against the pinned `bd` 1.3.4 with Dolt 2.6.0 and a
synthetic 40-issue store: the CLI and HTTP snapshot carried the same ids, and a
comment written through the CLI was read back through
`GET /v0/beads/issues/{id}?include_comments=true`. Measured on that fixture,
30 HTTP list calls averaged 13.8 ms each against 78-84 ms for
`bd list --all --limit 0 --json`, and the context probe cost 0.8 ms.

The wire contract is the v0 OpenAPI document shipped with the minimum supported `bd`
(`internal/httpapi/spec/openapi.v0.yaml`, document version 0.1.0). Re-read it
before adopting a different `bd` minor.


## Minimum `bd` read contracts (v1)

Evidence for the read-only plugin surface. Everything below was captured by
running the pinned binary against a real embedded store; items that could not be
observed are marked **unverified** instead of guessed.

- Binary: `bd` resolved from `PATH`, `bd version 1.3.4 (7ef2fd05e)`
- SHA-256: `9185e9798ba044b288e781f7d57f28a48f558654e94572473e49991826e69930`
- Captured mode: embedded Dolt backend (`dolt_mode: embedded`)
- Current fixtures: server-layout payload (`dolt_mode: server`, no
  `database_path`); the shapes and keys above are unchanged apart from that
  removed watch path.
- Fixtures: `src/factory/fixtures/bd-1.3.4/`
- DTOs: `src/shared/contracts.ts`

Re-run the capture after any CLI upgrade; a fixture test failure means the
contract moved and decoders must be revisited.

### 1. Invocation contract

| Rule | Evidence |
| --- | --- |
| Invoke with an explicit `-C <workspace root>`; never rely on the process cwd. | `bd -C /tmp/not-a-repo list` exits 1 with `Error: cannot use -C directory ...` |
| Parse **stdout only**; stderr carries warnings that are not JSON. | `list`/`ready` emit `warning: beads.role not configured (GH#2950).` on stderr while stdout is valid JSON. Merging streams produced unparseable output. |
| Treat exit 0 as "JSON present" only after parsing stdout. | Unknown flag exits 1 with stdout empty and a plain-text stderr line. |
| Run one read at a time per store. | Embedded Dolt store; concurrent readers are not part of this contract. |
| Never pass `--pretty`, `--tree` or write subcommands on the read path. | Design constraint; no probe needed. |

Observed exit codes: `0` success, `1` not found / invalid flag / invalid root.
Other codes are unverified and must be reported as failures, not retried blindly.

### 2. Envelopes

#### `bd --version`

Plain text: `bd version <semver> (<build-metadata>)`. Not JSON. Parse the full
banner strictly, but keep the semantic version independent from the
parenthesized distribution metadata: both `bd version 1.3.4 (7ef2fd05e)` and
`bd version 1.4.0 (Homebrew)` are valid banner shapes. Compatibility is decided
from the semantic version: 1.3.4 and newer releases are compatible; older
releases retain their detected version in the diagnostic. Malformed banners
fail closed as an unsupported contract. Distribution metadata is ignored for
compatibility decisions.

#### `bd where --json`

```json
{"database_path": "...", "path": "...", "prefix": "ob", "schema_version": 1}
```

`path` is the `.beads` directory and `database_path` the embedded store. Both are
absolute paths: they stay inside the plugin process and are never sent to UI
callers.

#### `bd context --json`

Keys: `backend`, `bd_version`, `beads_dir`, `cwd_repo_root`, `database`,
`dolt_mode`, `is_redirected`, `is_worktree`, `project_id`, `repo_root`,
`schema_version`.

Observed in this repository: `beads_dir` is `.../openclaw-beads/.beads` while
`repo_root` and `cwd_repo_root` are `<gateway-home>` (sanitized from the
captured host). **`repo_root` must not
be used to derive the store location.** Effective-store validation uses
`beads_dir`/`database_path` plus the configured root, and fails closed when
`is_redirected` or `is_worktree` is true (both `false` here; redirected/worktree
shapes are **unverified**).

Store identity for authorization and cache keys is `project_id` +
`schema_version` + `dolt_mode` + `is_redirected`, not a path string: the same
store appears as the host directory for the Gateway and as `/beads` inside a
sandbox bind (see the
[store layouts](../../README.md#quick-start)).

#### `bd config list --json`

Returns one flat JSON object. Ordinary values are strings; the top-level
`schema_version` is a number. A missing key is absent from the object, unlike
`bd config get <key> --json`, which exits 0 and reports an empty value; presence
must therefore be read from `config list`, not from `config get`.

Delivery policy reads the same map and accepts only the `custom.delivery.*`
keys. A non-string value under that prefix is treated as invalid output rather
than coerced. Other config values stay in the plugin process and are never sent
to UI callers.

#### `bd list --json`, `bd ready --json`, `bd blocked --json`, `bd show --json`

All return a JSON array on stdout. `show` returns an array even for a single ID.
`list --parent` returns direct children only; grandchildren require one query per
level and the viewer rebuilds the hierarchy from `parent`.

### 3. Field matrix

Union of keys per command, in addition to `id`, `title`, `status`, `priority`,
`issue_type`, `labels`, `owner`, `description`, `acceptance_criteria`,
`created_at`, `created_by`, `updated_at`:

| Key | list | ready | blocked | show |
| --- | --- | --- | --- | --- |
| `parent` | yes | no | no | when parented |
| `dependencies` | edges | no | no | enriched records |
| `dependency_count` / `dependent_count` | yes | yes | no | yes |
| `comment_count` | yes | yes | no | yes |
| `metadata` | board rows | yes | no | yes |
| `revision` | no | no | no | yes |
| `assignee`, `started_at`, `heartbeat_at`, `lease_expires_at` | no | no | no | when claimed |
| `closed_at`, `close_reason` | closed only | closed only | closed only | closed only |

Consequences for decoders:

- `list` dependency entries are **edge records**:
  `{issue_id, depends_on_id, type, created_at, created_by, metadata}` where
  `metadata` is the string `"{}"`.
- `show` dependency entries are **full issue records** plus `dependency_type`.
  Do not reuse the list decoder for `show`.
- `ready` carries `metadata` but no `parent`/`dependencies`: board membership must
  come from the marker, not from the ready payload.
- `blocked` carries `blocked_by` (array of IDs) and `blocked_by_count`, and no
  `dependencies`: decoder must map IDs to rows from the same snapshot.
- `revision` is an opaque string; observed values can be negative
  (`-9031428824278839047`). Never parse, order or reuse it as a cursor.
- Closed rows add `closed_at`, `close_reason`, `assignee` and `started_at`, and
  still carry `parent` and `dependencies`. Decode them; do not synthesize values
  for the open rows that omit them.
- `pinned` and `ephemeral` are decoded as optional booleans so readiness can
  exclude those rows. Live `list` omits them when false, and it does not select
  `is_blocked`; readiness therefore derives blocked state from the dependency
  edges instead of trusting a column the payload does not carry.

### 4. Native vocabulary

`bd statuses` (7 built-ins): `open`, `in_progress`, `blocked`, `deferred`,
`closed`, `pinned`, `hooked`.

`bd types` work types: `task`, `bug`, `feature`, `chore`, `epic`, `decision`,
`spike`, `story`, `milestone`.

System types created by other `bd` commands: `message`, `molecule`, `gate`,
`event`. These are **filtered** by the decoder; showing them would expose agent
coordination traffic in the board. Custom statuses/types are not configured here
and are **unverified**; unknown values decode as their raw string and render
neutrally.

Blocked-ness is derived from unclosed dependencies: every row above keeps
`status: "open"` while `bd status` reports `blocked_issues: 15`, and
`bd list --status blocked` returns `[]`. Use `bd blocked` plus
`summary.blocked_issues`, never the status filter.

### 5. Board markers

A board is an epic whose `metadata` is an object carrying:

```json
{"openclawFactory": {"kind": "board", "board": {"key": "example-board", "icon": "kanban"}, "schemaVersion": 1}}
```

Rules confirmed by probing:

- `metadata` is an object in `list`/`ready`/`show`, but a **string** in dependency
  edges. Type-check before reading the marker.
- Labels are inherited by children and survive a reparent, so labels are not a
  board marker. Membership uses the marker on the epic plus the `parent` graph.
- After moving a subtree, the child still reports the old board labels while its
  `parent` points at the new board. The projection must follow `parent` and treat
  labels as decoration only.

### 6. Errors

Not-found (`bd show <missing> --json`, exit 1) writes a JSON envelope on stdout:

```json
{"error": "no issues found matching the provided IDs", "hint": "...", "schema_version": 1}
```

Other failures are plain text on stderr and produce no JSON
(`Error: unknown flag: --bogus-flag`,
`Error: cannot use -C directory "...": stat ...: no such file or directory`).
The runner maps: exit 0 + parse failure → `unsupported_contract`; exit 1 with a
JSON `error` envelope → `not_found`; anything else → `invalid_store`.

### 7. bd → DTO mapping

| bd field | DTO | Notes |
| --- | --- | --- |
| `id`, `title` | `BeadsIssueDto.id/title` | IDs are workspace-scoped; UI keys add workspace |
| `issue_type` | `issueType` | Filtered to the nine work types |
| `status` | `status` | Seven native statuses |
| `priority` | `priority` | Keep 4 (lowest); never coerce to a four-value scale |
| `assignee` | `assignee` | Absent unless claimed |
| `labels` | `labels` | Decoration only; not board membership |
| `parent` | `parentId` | Drives hierarchy; string ID in `list`/`show` |
| `dependencies[].type` + `depends_on_id` | `dependencies[]` | List shape only; `parent-child` edges are also mirrored derived |
| `dependencies[].dependency_type` | `related[].dependencyType` | `show` enrichment only; optional, and its absence means an unknown kind |
| `dependency_count`, `dependent_count`, `comment_count` | same names | Numbers, no recomputation on the read path |
| `created_at`, `updated_at` | same names | RFC3339 strings, passed through |
| `revision` | `revision` | Opaque, optional, never a cursor |
| `description`, `acceptance_criteria`, `notes` | detail only | Never in snapshot rows; notes are append-only on write |
| `metadata.openclawFactory` | `FactoryBoardDto` | Validated shape; any other metadata is dropped |
| everything else | — | Not exposed (owner, created_by, lease fields, raw stderr, paths) |

Snapshot-level fields (`schemaVersion`, `workspaceId`, `generation`,
`capturedAt`, `health`, `source`, `ageMs`, `diagnostics`, `readyIds`, `readyError`) are
plugin-owned and have no `bd` counterpart. `readyIds` is computed from the
same list rows (`src/factory/store/ready.ts`, bd 1.3.4 `GetReadyWork` parity) and is
the only readiness input for the scheduler; `store.readiness: "bd"` keeps the
previous per-refresh `bd ready` read as a temporary rollout fallback. When
readiness is unavailable, or the list rows were incomplete, `readyIds` is
absent and `readyError` explains why. `source: "disk"` identifies a retained cold-start view that has not yet
been verified by a live read. `source: "cache"` identifies the last successful
live projection retained after a watcher-observed store change while refresh is
pending (or after that refresh fails); it reports `health: "stale"`, has no
`readyIds`, and must not be treated as confirmed by the latest change. Both
retained forms are stale and `ageMs` is the age of the captured board at
materialization. Scheduling and wake paths consume cards and readiness only from
`health: "ok", source: "live"` views. See
[scheduler readiness and failure model](delivery-sessions.md#readiness-read-cache-and-failure).

### 8. Explicitly unsupported in v1

- Comments: `comment_count` is readable, comment bodies are not decoded.
- Attachments, notifications, dispatch, sessions: no contract.
- Arbitrary `metadata`: dropped except the board marker.
- `closed_at` / close reason: captured from `bd list --all --status closed` and
  `bd show` of a closed ticket; present only on closed rows, so they stay
  optional in the DTO.
- Worktree/redirected stores and custom statuses/types: **unverified**; fail closed
  or render raw until probed.

### 9. Runner contract

`src/factory/store/runner.ts` is the only component that spawns `bd`. It never accepts a
caller-supplied executable, root or flag.

| Concern | Behavior |
| --- | --- |
| Process | `spawn(executable, args, { shell: false, cwd: root, stdio: ["ignore","pipe","pipe"] })` |
| Read flags | Every store command runs `bd -C <root> --readonly --sandbox <command>` |
| Environment | Allowlist only: `PATH`, `HOME`, `LANG`, `LC_ALL`, `LC_CTYPE`, `TZ`, `TMPDIR`, `TMP`, `TEMP`, `SYSTEMROOT`, `COMSPEC`, `PATHEXT`; actor fixed to `openclaw-beads-plugin`. `BEADS_DIR`, `BEADS_ACTOR`, `BEADS_MAX_ROWS`, Dolt/Git settings and Gateway credentials are dropped. |
| Snapshot args | `list --all --limit 0 --max-rows <budget> --json` |
| Ready args | `ready --limit 0 --max-rows <budget> --json` |
| Blocked args | `blocked --json` (the subcommand has no row/limit flags) |
| Detail args | `show <id> --json`, ID validated against `^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$` |
| Default budgets | 15 s timeout, 250 ms kill grace, 16 MiB stdout, 64 KiB stderr, 5 000 rows, 2 concurrent children, 32 global queue, 8 per store, 5 s queue wait |
| Serialization | One in-flight read per store; excess requests queue or fail as `queue_full`/`queue_timeout` |
| Shutdown | Stop admitting, cancel queued, `SIGTERM` then `SIGKILL` owned children, await exit; idempotent |
| Retries | None. Reads only, so no ambiguous mutation outcome exists in v1 |

Error mapping: exit `0` → parse; exit `2` → `row_limit`; exit `13`/`133` →
`store_locked`; exit `1` with a JSON `error` envelope → `not_found`; `ENOENT` →
`missing_executable`; stdout over budget → `output_too_large`; timeout →
`timeout`; unparseable or wrong envelope shape → `invalid_output`; anything else
→ `command_failed`. A local row guard also rejects arrays larger than the budget
even when `bd` exits 0.

`--sandbox` disables Dolt auto-push (`bd list --help`); it does **not** scope
results to an actor. A reference run with the pinned binary under the runner's
minimal environment measured `version` 45 ms, `where` 121 ms, `context` 51 ms,
`list` 343 ms / 34 KB / 20 rows, `ready` 173 ms, `blocked` 164 ms, `show` 370 ms,
and `--max-rows 3` exited 2 with an empty stdout. The `beads.role` warning stays
on stderr and must not fail a read.


## Read benchmark: supported scale and budgets

Repeatable benchmark for the read path. It copies an existing embedded store
(never the live one), imports a synthetic board set, then measures CLI startup,
snapshot latency and payload, decode/projection cost, overflow behaviour,
concurrent writers and poll cost.

```bash
npm run benchmark -- --rows 5000 --json artifacts/benchmark-5000.json
```

Writes only to a temporary directory and the requested JSON report. It never
initializes a store or touches the configured one.

### Method

- Store: copy of the development `.beads` (20 existing issues) plus a generated
  set: 2 board epics with valid markers, tasks under both boards, every tenth
  row a depth-2 child, ~10% closed, priorities 0–4, and periodic `blocks` edges.
- Rows are imported with `bd import` (JSONL); read latency is `bd list --all
  --limit 0 --max-rows <slack> --json`, five runs.
- Decode and projection are measured in-process on the captured payload.
- Overflow: the same query with `--max-rows` below the row count.
- Writers: 8 concurrent `bd update <id> --priority 2` against the copy; failures
  and wall time are recorded.
- Poll: five further reads after the writer phase.
- Environment: 12 vCPU, Node v24.22.1, `bd version 1.3.4 (7ef2fd05e)`, embedded
  Dolt on the local filesystem.

### Results

| Rows (imported / total) | Import | Startup p50 | List p50 | List p95 | Payload | Decode | Projection | Heap | Poll p50 |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 200 / 220 | 4.7 s | 49 ms | 420 ms | 427 ms | 0.21 MiB | 2 ms | 11 ms | 8.7 MB | 424 ms |
| 5,000 / 5,020 | 234.6 s | 47 ms | 1,664 ms | 1,671 ms | 3.96 MiB | 30 ms | 26 ms | 21 MB | 1,653 ms |

Boards: 3 (2 synthetic + the development board); 0 unfiled, 0 quarantined,
0 diagnostics in both runs.

Overflow (`--max-rows` just below the row count): exit **2**, empty stdout, a
clear stderr message. The plugin maps this to `row_limit` and publishes no
partial or empty board.

Concurrent writers (8 against the copy): 0 failures, wall 13.3 s, slowest
single write 13.3 s. Writes serialized on the embedded store as expected; no
`store_locked` surfaced under this load. Import dominates the 5,000-row run
(one-off provisioning cost), not the read path.

### Budget decision

Keep the initial budgets; measurements leave headroom and no change is needed:

| Budget | Default | Observed at 5,000 rows | Verdict |
| --- | ---: | ---: | --- |
| Rows per snapshot | 5,000 | 5,020 imported, read with slack | Keep 5,000 for the plugin; the boundary is enforced and visible |
| stdout per snapshot | 16 MiB | 3.96 MiB (25%) | Keep |
| Command timeout | 15 s | 1.67 s read (11%) | Keep |
| Snapshot poll | 30 s | ~1.65 s per snapshot (~5.5% duty) | Keep |
| Concurrent writers | shared store | 8 writers serialized, 0 failures | Keep; document lock waits, no private copies |

Supported scale for v1: **up to 5,000 ordinary issues per workspace**, with the
16 MiB/15 s limits above. Larger stores must raise the configured row budget
explicitly and be re-benchmarked; overflow fails closed rather than truncating.

The import time is a provisioning cost, not a viewer cost. A production store
grows by agent writes, so the relevant steady-state numbers are list, decode and
projection.

### Limitations

- Synthetic rows, not a real project history; hierarchy depth is 2 and labels
  are minimal.
- Same-host filesystem store; a network filesystem or Dolt remote would differ.
- Eight writers is a modest burst; sustained multi-agent contention and
  `store_locked` behaviour under heavier load remain to be measured.
- No browser rendering or UI frame timing is included; these are backend read
  numbers.

### Server-mode rehearsal

The archive keeps a full-stack rehearsal that measured concurrent agents, the
plugin read queue, SSE journal latency, memory and failure drills against a
server-mode copy. It is evidence for diagnosis, not a prerequisite of the
installed package.


## Operate workspaces and scheduling

### The sidebar overlay stays open when you pick Factory

Built-in sidebar entries dismiss the overlay when selected; this plugin's entry
does not, because the Control UI gives a plugin no way to close the shell's
sidebar and no selection hook on its navigation item. It is a host limitation;
the source repository retains the upstream request and evidence, but they are
not install-time documentation.

### Automatic scheduling without a browser

`scheduler.enabled` enables Play/Pause and the Gateway-owned control plane. The
plugin backend still cannot create sessions directly on an untrusted installation,
so the plugin declares one OpenClaw automation with key `factory:scheduler`, an
explicit or system agent, a read-only trigger script and an agent-turn payload that runs
`dist/scheduler/dispatch.mjs` with `exec`. The trigger calls
`factory.scheduler.status`; when the UI is paused, unavailable or has no eligible
ticket it returns `fire: false`, so no agent turn and no model run start. The
dispatch re-checks Play/Pause, the captured workspace/board scope and capacity
immediately before admitting work, then creates and links the session exactly like
the UI. It does not send the prompt itself: an agent-exec CLI send is refused, so
the script returns a `prompts` array and the scheduled agent delivers each one
with `sessions_send` (the job allows `exec,sessions_send`).

The service only inspects the job on start and during normal health polling.
Starting Automatic reconciles the declaration, updating drift in place while
preserving its id and history and re-enabling a paused or auto-disabled managed
job. Refreshing the page or reading unhealthy status never writes the job.
Disabling `scheduler.enabled` removes only the Factory declaration.

Run history and failures are in `openclaw automations runs factory:scheduler`.
A trigger observation error is reported as an automation failure, not as an
empty queue. The automation is operator-admin code execution with the selected
agent's `exec`; it does not grant the plugin extra Gateway privileges and does
not need a browser or browser credentials.

The source repository retains the older in-plugin launch design. A backend
session-create capability would remove the automation, but it is not required
for automatic scheduling.

Add the `writes` block from §6 when the operators want the UI to mutate; leave
it out for a read-only deployment.

#### Where metadata lives

Use three ownership levels. Values are not copied between them, and the Gateway
config is only the list of roots and runtime behavior:

| Level | Native home | Use |
| --- | --- | --- |
| Store | `bd config custom.openclaw.store.*` | Store switcher presentation and store-wide column defaults |
| Board | The native epic's title/description plus `metadata.openclawFactory` | One board's identity and presentation inside this store |
| Ticket | The ticket's native fields and ticket metadata | Per-ticket work, including `factory.workdir`, `factory.repo` and worktree/session/delivery data |

A board container is an epic. Put the **board name in the epic title**, the
**board description in the epic description**, and the presentation icon in
`metadata.openclawFactory.board.icon`; `board.key` is the stable board identity
and `board.color` is an optional hint. A board's name or description does not
belong in store metadata: every store may contain several boards. Conversely,
store-level name/icon/description identify the store in the store switcher and
do not become defaults in board epics. A ticket's fields and metadata belong to
that ticket only. The current board list projects the epic title and marker
icon/color; an epic description remains in the epic detail until a board-summary
description field is shipped.

```json
{
  "metadata": {
    "openclawFactory": {
      "schemaVersion": 1,
      "kind": "board",
      "board": {
        "key": "operations",
        "icon": "kanban",
        "color": "blue"
      }
    }
  }
}
```

The epic marker requires `schemaVersion: 1`, `kind: "board"` and a non-empty
`board.key`. Optional `board.icon` and `board.color` must be strings. The native
title is already the board name, so it is not duplicated in the marker. The
legacy `openclawBeads` marker is accepted only for already-existing data; new
boards use `openclawFactory`.

#### Store metadata reference

The plugin reads one bounded `bd config list --json` per authorized store and
exposes resolved values in `factory.viewer.workspaces.list`.

| Database key | Default | Validation and fallback |
| --- | --- | --- |
| `custom.openclaw.store.schemaVersion` | `1` when an editable value is first written | Exact string `1`. Any other present value is unsupported: the viewer uses documented defaults, reports a diagnostic and refuses this plugin's metadata update. |
| `custom.openclaw.store.name` | Store directory basename | Trimmed, one-line string, 1–80 characters, no control characters; invalid input is ignored on read and rejected on update. |
| `custom.openclaw.store.icon` | `layers` | Trimmed icon key from `archive`, `archiveRestore`, `bot`, `boxes`, `briefcase`, `calendarClock`, `code`, `fileText`, `folder`, `grid`, `kanban`, `layers`, `layout`, `layoutComfortable`, `layoutCompact`, `list`, `messageSquare`, `package`, `rocket`, `search`, `shield`, `target`, or `workflow`; invalid input falls back on read and is rejected on update. |
| `custom.openclaw.store.description` | Unset | Trimmed string, 0–500 characters after `bd` storage, no control characters; empty/unset means no subtitle. |
| `custom.openclaw.store.columns.hideEmpty` | `true` | Boolean, stored as `"true"` or `"false"`; invalid input falls back with a diagnostic. |
| `custom.openclaw.store.columns.autoCollapseEmpty` | `false` | Boolean, stored as `"true"` or `"false"`; invalid input falls back with a diagnostic. |

The plugin-level `columns` settings remain fallbacks for a store that has not
written its own keys. An explicit store value wins. Reads accept the strings
`"true"` and `"false"` (and actual booleans in injected test data), while the
write path stores normalized strings. Unknown `custom.openclaw.*` keys are
preserved: the plugin edits only the keys it owns and never round-trips or
normalizes another tool's values.

With writes enabled for the workspace, `factory.write.store.update` accepts a patch
and requires the same `operator.write` scope and workspace authorization as
issue writes. String fields accept `null` or an empty string to clear the key;
omitted fields are unchanged:

```bash
openclaw gateway call factory.write.store.update --params '{
  "workspaceId":"myproject",
  "patch":{
    "name":"Team board",
    "icon":"kanban",
    "description":"Operations and delivery",
    "columns":{"hideEmpty":true,"autoCollapseEmpty":false}
  }
}' --json
```

Names are limited to 80 characters, descriptions to 500, and icon values to the
keys supported by the viewer. Invalid values return `INVALID_REQUEST` and are
not stored. The default board consumes these store presentation defaults;
additional boards keep their own epic-marker metadata, and the plugin never
copies store values into those markers.

Restart the Gateway (`activation.onStartup` is required; a config hot reload
does not import a UI-only plugin). Then verify:

```bash
openclaw gateway health --json
## plugins.loaded must contain "factory", errors empty

openclaw gateway call factory.viewer.workspaces.list --json
## {"schemaVersion":1,"workspaces":[{"id":"myproject","name":"myproject","shape":"store-root"}]}

openclaw gateway call factory.viewer.snapshot.read \
  --params '{"workspaceId":"myproject"}' --json
## generation, capturedAt, health, boards, unfiled, diagnostics
```

Skill delivery:

```bash
openclaw skills list --agent <agent-id> --json
## factory: eligible true, modelVisible true (an agent allowlist must include it)
```

### Epic colours

The board colours each epic's subtree from a hash of the epic's id, so the same
epic keeps the same accent across sessions, reloads and browser profiles. The
epic card, its descendants (a thin rail) and the ticket drawer share one colour; a
nested epic starts its own. The colour is decorative: the Epic badge and the
"child of" line still name the relationship, and the eight host appearance
colours follow the light and dark theme.

The switch lives under **Filters → Epic colours** and is on by default. It is
personal state, remembered per profile and workspace with the saved view; turn
it off to return to the plain board immediately, with no reload and no
configuration change. A card whose parent is not in the loaded snapshot stays
neutral unless it is itself an epic.

### Start work and linked sessions

Start work opens a regular conversation for the assigned agent, not a subagent.
Its label contains the ticket ID/title. One setting decides where the sessions this
plugin starts appear: `sessions.group`. A non-empty name groups them; empty (the
default) leaves them ungrouped. The same value is used by manual Start, an unblock
that has to create a session, and scheduler launches, so all ticket work lands in
one place. Changing the name does not move sessions that already exist: they keep
the group they were created with, and only future launches use the new name.
Labels can be renamed: the persistent link is the session's `factory/ticket`
extension (workspace + ticket ID). The launch result supplies the conversation key;
errors appear in the drawer. Legacy ticket-side links may still supply existing UI
links until backfill ships. Do not interpret a missing drawer link as proof that
no session exists.

A manual **Start** hands the view to the session it just created, after the
whole launch succeeded (session created, link written, prompt sent). Focus moves
with the navigation into that conversation instead of staying on a card that
the launch may have re-rendered. Opening never happens on a failed stage: the
board keeps the staged error and opens nothing.

The same rule covers a manual Start that resumes a linked session and the
answer-and-resume action:

```json
{
  "sessions": {
    "openAfterStart": true
  }
}
```

`sessions.openAfterStart` is `true` by default. Set it to `false` to stay on the
board while launching several tickets in a row. The board then shows a
confirmation with the exact session key, **Open session**, **Copy session key**
and a dismiss control, and keeps its filters and column layout. A host that
cannot open sessions (an embedded or widget presentation without the opener)
never navigates: it shows the same confirmation with the selectable key.
The scheduler is always background work and never takes the view; its launch
notice keeps an explicit **Open session** action.

#### Moving a ticket into progress

Every manual move into **In progress** — drag and drop, the card menu, the status
control and its arrow keys — goes through one shared confirmation before
anything is written. It names the ticket, the source and destination status and
the assigned agent, and offers:

- **Start work**, or **Resume work** when the ticket is blocked or already has a
  linked session. This reuses the linked session (restoring an archived one),
  creates one only when no session exists, and opens or reports it like the
  Start button. It never moves the ticket itself: the prompt tells the agent to
  claim an open ticket or to guard-move a blocked/deferred one, so the status
  changes only when the agent's own `bd` write succeeds.
- **Move only.** Writes the status change and starts nothing. A card with
  descendants keeps its existing descendant-scope dialog, asked after this
  choice.
- **Cancel**, Escape or dismissal. Nothing is written and nothing is launched.

A confirmed start is for the acted-on ticket alone: descendants are never
started. A deferred ticket is launched with its guarded-move instruction; the
session link keeps the scheduler from dispatching it a second time, and the
ticket stays deferred until the agent moves it. A blocked ticket is
resumed without answering its pending question; the separate answer action stays
available and the agent is told to re-block with a fresh reason if it still
cannot continue. Moves between other statuses and same-status moves keep their
previous behaviour.

The transition rules live in one table; adding a rule does not change the move
entry points or the dialog. The authoritative status, assignment and link are
re-read before every effect, so a ticket that moved meanwhile reports its new
state instead of being overwritten.

##### Workspaces: ticket worktrees and managed checkouts

A ticket can say where its work happens. Start chooses one workspace plan, in
this order:

1. **No-checkout.** A ticket with `factory.integration=none`, no
   `factory.repo`, no managed worktree intent, no legacy `worktree` or
   `worktreeBranch`, no delivery-requirement conflict and no code-delivery
   evidence runs in the agent's default workspace. If `factory.workdir` is
   present, it becomes the plain `cwd`; it is not an isolated checkout. This
   classification is exempt from `sessions.worktree=auto|required` and takes
   precedence over that policy. Invalid metadata and ambiguous code evidence
   are rejected instead of falling through to no-checkout.
2. **Managed worktree.** When the ticket sets metadata `factory.repo` and
   `worktreeMode` to
   `"managed"`, or `sessions.worktree` is `"auto"` (or `"required"`) and the
   ticket requests isolation, the session asks the Gateway to create one. The ticket
   wins over an `"off"` policy; `worktreeBaseRef` and `worktreeName` (a prefix)
   on the ticket override `sessions.worktreeBaseRef` and `sessions.worktreeName`.
   A recorded legacy path is inspected but never used for this plan. The Gateway resolves the configured workspace's Git top level on
   the server and passes it as `cwd` alongside `worktree: true`, so the managed
   checkout is cut from the correct repository: the ticket's explicitly
   recorded primary checkout.
   Managed intent without `factory.repo` is refused; the board's enclosing
   repository is never inferred for this case.
3. **Ticket worktree.** Only without managed intent/policy: metadata `worktree`
   (absolute path) plus optional `worktreeBranch`. The path must exist, be the
   top of a git worktree, and share the git common directory of the ticket's
   configured workspace. The session runs there and the recorded branch is
   reported, never checked out.
4. **Ticket repository.** `factory.repo` with `worktreeMode=none` runs directly
   in that primary checkout.
5. **Agent default.** A repository-backed ticket with nothing else recorded:
   the agent's normal workspace. New non-code tickets use the explicit
   no-checkout classification above instead of relying on this fallback.

```json
{
  "sessions": {
    "worktree": "auto",
    "worktreeBaseRef": "main",
    "worktreeName": "bead"
  }
}
```

`sessions.worktree` is `"off"` by default: `"auto"` and `"required"` both
request managed checkout creation. A missing, foreign, invalid or clean legacy
path is ignored with a stale warning, while uncommitted changes or commits ahead
of the base refuse Start before a session is created. With an `"off"` policy
and no ticket intent, the non-managed legacy path compatibility path remains.
The Start log and result name which workspace was used. Before creating a new
managed checkout, the Gateway checks for an existing `openclaw/<name>` branch.
A linked live session is resumed before this check and is never touched. A
branch/worktree left by an archived or incomplete launch is removed only when
the worktree is clean and unlocked and the branch is already merged. The cleanup
uses `git worktree remove` and `git branch -d`, never force flags; dirty,
locked, unverified or unmerged work is left in place and Start reports the
branch, path and required operator action.

The scheduler's Next and automatic launches resolve the same plan per ticket.
No-checkout is evaluated before the managed policy, so a valid non-code ticket
never receives an unrelated repository. Managed policy then applies to code
tickets, followed by legacy worktree verification, the ticket directory or the
agent default. A workspace that is not inside Git fails a managed launch before
creating a session. Neither the plugin nor an agent runs
`openclaw worktrees create`, `git worktree add` or `bd worktree create`; the Gateway creates the checkout
on branch `openclaw/<name>` before the session starts. Start, Resume-with-create
and scheduler launches share the same leftover preflight.

For new repository-changing tickets, the filing agent sets both `factory.repo`
(absolute Git top-level of the primary checkout) and `worktreeMode` (`managed`
or `none`) in creation metadata. A board is not a repository allowlist and the
repository is determined from the request and inspected code; ambiguity must
be asked, not guessed. `worktreeBaseRef` and `worktreeName` are optional managed
overrides. Agents
never manufacture a checkout path: session creation provisions it, and the
agent reports a missing checkout instead of editing the shared checkout. For a
new non-code ticket, file `factory.integration=none`, omit `factory.repo`, do
not declare `worktreeMode=managed`, and use `factory.workdir` only when a known
plain directory is required. Do not write legacy worktree fields.

While a no-checkout ticket is not open, or while it has a live primary link,
Factory refuses patches that add a repository or managed intent, add legacy
checkout metadata or change integration away from `none`. An open unlinked
ticket can still be deliberately reclassified. A no-checkout session that
discovers code changes are necessary must preserve the non-code result, move to
blocked with a concrete question, and file or await a separate code ticket; it
must not edit repository files or silently turn the current ticket into code.

Automatic no-checkout launches consume the scheduler's normal capacity and the
additional global cap `scheduler.noCheckout.maxConcurrent`. The cap is a whole
number from 0 to 32, defaults to 1, and counts live no-checkout tracked entries,
reservations and linked sessions, including those from other scheduler
instances. Zero disables automatic no-checkout launches but leaves manual Start
available. No-checkout ranking is unchanged: ordinary priority/readiness rules
still decide order, and exhaustion is reported as a skip reason. An active
exclusive-direct episode continues to prevent every new launch, while an active
no-checkout session counts as workspace competition that prevents entering
exclusive-direct.

Recorded `worktree` and `worktreeBranch` values are legacy compatibility data.
Keep them for existing tickets, but do not set, copy, delete, overwrite or
reinterpret them for new work. Their checkout and metadata remain until that
work is integrated or explicitly discarded. New managed-worktree identity is
kept on the session, not written back to the ticket.

Host-wide settings apply to every managed checkout OpenClaw creates, including
these: `worktreeRoot` chooses where they live (default
`<openclaw-state-dir>/worktrees`) and `worktreeMaxCount` bounds live checkouts
across agents and repositories (default 4096). At the cap, creation fails and
names the live owners rather than evicting an active run. List checkouts with
`openclaw worktrees list --json`. General host cleanup remains the host's job;
the launch path removes only the clean merged orphan required for its exact
managed name.

The sequence is create **idle**, persist the link, then send the prompt. The
plugin writes no ticket status in this path: the prompt makes the agent claim or
guard-move the ticket, so a failed create, link or send leaves the ticket exactly in
its pre-launch status and a created-but-unlinked session is reconciled instead
of compensated with a status change. `sessions.pluginPatch` currently requires
**operator.admin**, even when creating within an agent workspace would only
require `operator.write`. Current code does not preflight this permission;
a failed patch can leave an idle session behind.

| Failure | Recovery |
| --- | --- |
| Agent claim/guard conflict | The agent reports it and stops; resolve assignment/status, then Start again. The plugin wrote nothing. |
| `SESSION_FAILED` (create) | Fix the reported cause, such as working-directory access. For a timeout/missing key, inspect the original attempt before creating again. |
| `LINK_FAILED` | No prompt was sent. Restore admin/session permission and the registered namespace; reuse and link the existing idle session. |
| `MESSAGE_FAILED` | The session is linked. Check whether the prompt was accepted and resume that conversation; do not create a replacement. |

Manual Start retains failed link/send session keys only while its browser
transport survives. A same-transport retry reuses the key; reload/crash recovery
is not durable, and host create idempotency expires. After an uncertain result,
have an administrator inspect permitted full session rows and the original
ticket/attempt, then finish linking or sending to that exact session. This is a
reconciliation procedure, not a dedicated recovery UI. Do not infer identity
from a label or infer completion from an idle session.

The scheduler creates, links and sends the initial prompt through public plugin
runtime APIs, without requiring trusted Gateway request access. Its deterministic
session key and idempotent run/worktree ownership cover replay after a crash.
The launch record proves admission, while the linked session remains the
authoritative place to inspect run state and completion.
Reset/delete/disable can remove extensions; invisibility or compact metadata is
unknown, not permission to automatically replace work. Gateway restart normally
preserves extensions. See [delivery and ticket sessions](delivery-sessions.md) for the value
shape, stage limits and recovery, and the [scheduler model](delivery-sessions.md)
for scheduler-only ownership and cleanup. The scoped non-admin extension-write
request remains repository-only design material.
