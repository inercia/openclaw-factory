# bd 1.3.4 read fixtures

Sanitized payloads captured from `bd version 1.3.4 (7ef2fd05e)` on 2026-11-16,
embedded Dolt backend. They pin the shapes documented in
[`docs/reference/store-runtime.md`](../../../../docs/reference/store-runtime.md) so decoder work and
tests fail loudly when a CLI upgrade changes a field.

| File | Command | Purpose |
| --- | --- | --- |
| `version.txt` | `bd --version` | Text handshake, not JSON |
| `where.json` | `bd where --json` | Store path and prefix |
| `context.json` | `bd context --json` | Mode flags, `beads_dir`, project ID |
| `list.json` | `bd list --json` | Board epic, parent links, `blocks` edge, string dependency `metadata` |
| `show-epic.json` | `bd show <epic> --json` | Board marker, `revision`, no `parent` |
| `show-child.json` | `bd show <child> --json` | Enriched dependencies (`dependency_type`), lease fields |
| `ready.json` | `bd ready --json` | Row with board `metadata`, no `parent`/`dependencies` |
| `blocked.json` | `bd blocked --json` | Reduced row with `blocked_by` IDs |
| `hierarchy-list.json` | `bd list --json` | Two boards, epic below board, grandchild below epic |
| `move-after-list.json` | `bd list --json` after `bd update --parent` | Subtree reparented while labels stay stale |
| `closed-p4.json` | `bd list --all --status closed --json` | Closed P4 row with `closed_at`, `close_reason`, assignee and parent |
| `error-not-found.json` | `bd show <missing> --json` | Error envelope on stdout with exit 1 |

## Sanitization

Every fixture is rewritten before storage:

- Issue IDs use the `fx-` prefix with realistic dotted suffixes.
- Titles, descriptions and acceptance criteria are replaced with neutral text.
- Owners, creators and assignees become `fixture-user` / `fixture-agent`.
- Labels collapse to `example:label`; the board key becomes `example-board`.
- Timestamps are fixed at `2026-01-01T00:00:00Z`; `revision` is a fixed opaque
  value; project IDs and paths point at `/srv/example` or a zeroed UUID.
- `tickets.role` warnings never appear: they belong to stderr, not to the payload.

`src/factory/store/contracts.test.ts` scans these files for the original markers and
fails if any leak back in.

## Closed rows

`closed-p4.json` is captured from a closed ticket, sanitized like the rest. A
closed row keeps `parent` and `dependencies` and adds `closed_at`,
`close_reason`, `assignee` and `started_at`; open rows omit those keys. `bd export`
still omits them for open records, so never invent values for them in a decoder.

## Refreshing

Re-run the commands above against the pinned binary and diff key sets before
regenerating. Do not hand-edit a fixture to make a decoder test pass: change the
decoder or record the new contract first.
