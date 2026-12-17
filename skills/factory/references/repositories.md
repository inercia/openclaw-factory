# Repository selection for code tickets

Read this before recording `factory.repo`.

When a code ticket needs `factory.repo`, first list the bounded host candidates:

```bash
openclaw gateway call factory.viewer.repositories.list \
  --params '{"workspaceId":"<factory-workspace-id>"}'
```

The response is a convenience, not an allowlist. Choose from the request and
the inspected code, never from label similarity alone. An ambiguous request
must be clarified. A typed absolute primary-checkout path remains valid and is
validated by the Gateway; never record an agent workspace, linked worktree or
submodule path. If the RPC is unavailable, use a bounded read-only downward
`find` over configured agent workspaces, pruning `.git`, `.beads`,
`node_modules`, dependency caches and symlinks at a maximum depth of four.
Never walk upward or inspect file contents.

Every code ticket records `factory.repo` as the absolute Git top-level and
`worktreeMode` as `managed` or `none`:

```bash
bd -C <root> create "Title" --metadata \
  '{"factory.repo":"/absolute/repository","worktreeMode":"managed"}' --json
```

Only repository-changing tickets are code tickets. Verification, investigation
and operations tickets that change no repository files need no `factory.repo`;
record `factory.integration=none` instead, leave `factory.repo` absent, and do
not set `worktreeMode=managed`. The mode may be absent or explicitly `none`; an
optional plain `factory.workdir` remains only a directory; without it, the
agent default applies. That metadata is the no-checkout execution mode, so
global `sessions.worktree=auto|required` does not create a checkout for it.
Create these tickets with the stable Gateway agent in `--assignee <agent-id>`
too. A non-code ticket is rejected as no-checkout if it retains legacy checkout
fields, requirement conflicts or code-delivery evidence.

For code tickets, the repository is the primary checkout, not this managed
worktree. Pass both fields in the same `bd create`; never create the ticket first
and backfill them. Default `worktreeMode` to `managed`; use `none` only for an
explicit inline primary-session plan. If ownership or the repository is
ambiguous, stop and ask before creation. Split work spanning multiple
repositories into one ticket per repository.

After creation, run `bd -C <root> show <ticket-id> --json` and verify the stored
assignee and metadata before reporting the ticket filed: code requires
`factory.repo` and `worktreeMode`; no-checkout requires `factory.integration`
set to `none` and no repository or managed intent. While no-checkout work is
active, do not reclassify it into code or edit repository files. Block with a
question and file or await a separate code ticket instead.
