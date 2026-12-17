# Store setup and identity

Read this before selecting a store root, verifying `bd` access, or recovering
context in an unfamiliar workspace.

Select the store root for the intended Factory workspace, not the current
directory, the ticket's code checkout, or the workspace label.

- Unsandboxed agent: look up the workspace ID in
  `plugins.entries.factory.config.workspaces`. If the configured value is a
  bare ID, resolve it under `store.defaultRoot` (for example, `ops` under
  `/srv/factory` means `/srv/factory/ops`). Use the canonical absolute path to
  the directory containing `.beads`, not `.beads` itself. If no root can be
  confirmed for the intended workspace, stop rather than guessing.
- Sandboxed agent with the store bind: use `/beads`.
- Sandboxed agent without the bind, or a remote SSH/OpenShell/Crabbox sandbox:
  the store is not reachable. Report that and stop; do not copy the store into a
  workspace.

Set `factory_root` to the selected absolute root. Run these read-only checks
with that root as the process working directory:

```bash
(cd -P -- "$factory_root" && bd where --json && bd context --json)
```

With `bd` 1.3.4, `bd -C <root> context --json` from a parent workspace can
resolve the correct store but report `is_redirected: true` while
`cwd_repo_root` still points outside the checkout. Repeat both checks from the
configured root; matching fields in the `-C` result alone are not sufficient.

Require `is_redirected: false` in the in-root result. Check that `where.path`
and `context.beads_dir` resolve to the configured `<root>/.beads`, that
`repo_root` matches the configured checkout for a checkout-backed store, and
that `project_id` and `schema_version` match the expected identity. `dolt_mode`
must be `server`, the only supported Factory store mode; it is part of the
store identity and not a mismatch by itself. If either command fails, a redirect
persists, or any required field is missing or unexpected, stop and report the
exact command and discrepancy. Do not redirect, reconfigure, or initialize the
store.
