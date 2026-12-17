# Record the work location

Read this before writing location metadata or declaring managed checkout intent.

Distinguish a plain directory from a managed isolated checkout. Recording a path
never provisions one.

## A plain directory

```bash
bd -C <root> create "<title>" --type task --parent <epic-id> \
  --metadata '{"factory.workdir":"/absolute/path"}' --json
bd -C <root> update <ticket-id> \
  --set-metadata factory.workdir=/absolute/path --json
```

The path must be an absolute path and must already be known. Leave it unset for
coordination work, multi-repository work or work with no single directory. Never
invent a path to fill the field. The viewer exposes this value before a session
starts.

## A managed checkout for repository work

Whenever a ticket changes repository files, declare managed checkout intent by
default:

```bash
bd -C <root> update <ticket-id> \
  --set-metadata worktreeMode=managed --json
bd -C <root> show <ticket-id> --json
```

At creation use `--metadata '{"worktreeMode":"managed"}'`. Choose `none` only
when the operator's execution plan explicitly keeps the work inline in the
primary session, and state that `worktreeMode` in the creation metadata. Add
`worktreeBaseRef=<ref>` or `worktreeName=<name>` only when the request needs
that option. Read-only investigations, coordination work and operations that
change no repository files use no-checkout mode: at creation record
`factory.integration=none`, omit `factory.repo`, and do not set
`worktreeMode=managed` (omit it or use `none`). Use `factory.workdir` only if the
work needs a known plain directory. No-checkout is exempt from global
`sessions.worktree=auto|required`, never creates a checkout, and rejects legacy
checkout fields, integration conflicts and code evidence instead of falling
back to another workspace.

The declaration is intent, not a checkout path. Session creation provisions the
checkout. Agents do not run `openclaw worktrees create`, `git worktree add`,
`bd worktree create` or an equivalent command, and must never write
`worktree`/`worktreeBranch` metadata. Do not run `git worktree add` or ask the
host to pre-create a ticket checkout. Inspect provisioned checkouts with:

```bash
openclaw worktrees list --json
```

If no isolated checkout is available for repository-changing work, report the
missing setup; do not edit a shared checkout or create one manually. A
`factory.workdir` value remains a plain directory and does not substitute for
isolation. It is valid for no-checkout work precisely because that mode does
not claim or provide isolation.

When an agent creates a ticket session itself, `sessions.create` with
`worktree: true` must also pass `cwd=<repository root of the ticket's workspace>`.
Confirm afterward with `openclaw worktrees list --json` that the checkout's
`repoRoot` is that repository. Filing a ticket never needs a `cwd`.

## Legacy checkout metadata

Existing `worktree` and `worktreeBranch` values are compatibility-only migration
data. For repository-backed tickets, managed intent or an `auto`/`required`
global policy always wins: Start inspects any recorded path for unsaved work,
ignores a missing/foreign/clean path with a stale warning, and refuses a dirty
or ahead checkout before creating a
session. It never adopts a legacy manual checkout. For tickets without managed
intent and with an `off` policy, a verified legacy path can still select the
existing repository checkout. It is not a route to no-checkout: a repository-less
ticket with legacy checkout fields is rejected. New tickets must not set, copy,
delete, overwrite or reinterpret these fields. Do not automatically clear,
delete or retarget legacy fields or checkouts; explicit operator cleanup only.
Managed checkout identity lives with the session, not in ticket metadata.

## Reclassifying no-checkout work

No-checkout is a lifecycle fact, not a temporary default. While a no-checkout
ticket is active, or once it is no longer open, do not add `factory.repo`,
managed/legacy checkout metadata or a different integration method. Factory
allows deliberate reclassification only for an open ticket with no live primary
link. If the work requires repository changes, never edit files from the
no-checkout session: move to blocked with `PROGRESS: BLOCKED:` and a concrete
question, preserve the investigation result, and file or await a separate code
ticket. Close the non-code ticket through the task-evidence path when its work
is complete.

Multi-repository work must declare managed-checkout intent for each repository
in the ticket description; one path field cannot represent all of them.

## Metadata commands

- `bd create` accepts `--metadata <json-or-@file>` and has no `--set-metadata`.
- `bd update` supports `--metadata`, repeatable `--set-metadata key=value` and
  `--unset-metadata key`. Prefer `--set-metadata` for one field so unrelated keys
  are preserved.
- Verify retained values with `bd -C <root> show <ticket-id> --json`; command exit
  alone is not evidence of the stored result.
