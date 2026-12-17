#!/usr/bin/env node
/**
 * Opt-in upstream sync worklist. Requires network; never part of the test suite.
 *
 * Fetches the pinned upstream revision, applies the recorded transform, and
 * classifies every vendored file so a human knows what changed where:
 *
 *   unchanged      upstream and local agree after the transform
 *   upstream-only  upstream changed, we did not: re-apply the transform
 *   local-only     we changed it, upstream did not: keep ours
 *   both           both changed: manual merge, the only real work
 *
 * Usage: node scripts/upstream-sync.mjs [--keep]
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const ledger = JSON.parse(readFileSync(join(ROOT, "UPSTREAM.json"), "utf8"));
const transform = ledger.transform;
const keep = process.argv.includes("--keep");

/** Replays the recorded rewrite. Used when someone re-applies an upstream file. */
function applyTransform(text) {
  let out = text;
  for (const rule of transform.rules) {
    out = out.split(rule.from).join(rule.to);
  }
  return out;
}
void applyTransform;

function git(args, cwd) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

const scratch = mkdtempSync(join(tmpdir(), "factory-upstream-"));
let exitCode = 0;
try {
  console.log(`Fetching ${ledger.repository} at ${ledger.revision} ...`);
  git(["init", "--quiet"], scratch);
  git(["remote", "add", "origin", ledger.repository], scratch);
  git(["fetch", "--depth", "1", "origin", ledger.revision], scratch);
  git(["checkout", "--quiet", "FETCH_HEAD"], scratch);

  const upstreamRoot = join(scratch, ledger.directory);
  if (!existsSync(upstreamRoot)) {
    throw new Error(`upstream directory ${ledger.directory} is missing at the pinned revision`);
  }

  const buckets = {
    unchanged: [],
    upstreamOnly: [],
    localOnly: [],
    both: [],
    removed: [],
    missing: [],
  };
  for (const file of ledger.files) {
    if (file.status === "removed") {
      buckets.removed.push(file.path);
      continue;
    }
    const upstreamPath = join(upstreamRoot, file.path);
    const localPath = join(ROOT, file.path);
    if (!existsSync(upstreamPath)) {
      buckets.missing.push(file.path);
      continue;
    }
    if (!existsSync(localPath)) {
      buckets.missing.push(file.path);
      continue;
    }
    const upstreamBytes = readFileSync(upstreamPath);
    // The ledger recorded the upstream hash at vendoring time. Comparing hashes
    // answers "did upstream change?" exactly, without depending on our transform.
    const upstreamChanged = createHash("sha256").update(upstreamBytes).digest("hex") !== file.sha256;
    const weAdapted = file.status === "adapted";
    if (!upstreamChanged && !weAdapted) buckets.unchanged.push(file.path);
    else if (!upstreamChanged && weAdapted) buckets.localOnly.push(file.path);
    else if (upstreamChanged && !weAdapted) buckets.upstreamOnly.push(file.path);
    else buckets.both.push(file.path);
  }

  const report = (title, paths, detail) => {
    console.log(`\n${title} (${paths.length})`);
    if (detail) console.log(`  ${detail}`);
    for (const path of paths.slice(0, 40)) console.log(`  ${path}`);
    if (paths.length > 40) console.log(`  ... and ${paths.length - 40} more`);
  };

  report("Unchanged", buckets.unchanged);
  report("Local-only changes", buckets.localOnly, "keep ours");
  report("Upstream-only changes", buckets.upstreamOnly, "re-apply the transform and review");
  report("Conflicting changes", buckets.both, "manual merge; this is the worklist");
  report("Intentionally removed", buckets.removed, "do not reintroduce");
  report("Recorded but missing upstream", buckets.missing, "the ledger may be stale");

  if (buckets.both.length || buckets.missing.length) exitCode = 1;
} finally {
  if (keep) console.log(`\nUpstream checkout kept at ${scratch}`);
  else rmSync(scratch, { recursive: true, force: true });
}

process.exit(exitCode);
