/**
 * Offline check of the upstream provenance ledger.
 *
 * The tree reuses the Workboard presentation, so every vendored path must carry
 * a disposition, and anything we edited must say so. This runs in `npm run check`
 * and fails when the ledger and the tree disagree.
 *
 * It never touches the network; `scripts/upstream-sync.mjs` is the opt-in tool
 * that compares against the pinned revision.
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const ledger = JSON.parse(readFileSync(join(ROOT, "UPSTREAM.json"), "utf8"));
const transform = ledger.transform;
// `removed` keeps the provenance of a vendored file this fork deleted; the
// license and the original hash stay recorded even though the path is gone.
const STATUSES = new Set(["transformed", "adapted", "removed"]);

function commitsFor(path) {
  try {
    return execFileSync("git", ["-C", ROOT, "log", "--format=%H", "--", path], {
      encoding: "utf8",
    })
      .trim()
      .split("\n")
      .filter(Boolean);
  } catch {
    return [];
  }
}

// 1) The recorded upstream inventory is intact.
assert.equal(ledger.files.length, 284, "the ledger must record all 284 vendored paths");
assert.equal(
  new Set(ledger.files.map((file) => file.path)).size,
  284,
  "vendored paths must be unique",
);
assert.match(ledger.baseline?.commit ?? "", /^[0-9a-f]{40}$/, "baseline commit is missing");

const vendored = new Set(ledger.files.map((file) => file.path));
for (const file of ledger.files) {
  assert.match(file.sha256, /^[0-9a-f]{64}$/, `${file.path} lacks an upstream sha256`);
  assert.equal(file.currentPath, file.path, `${file.path} moved without a recorded mapping`);
  if (file.status === "removed") {
    assert.ok(existsSync(join(ROOT, file.path)) === false, `${file.path} is marked removed but still exists`);
    assert.ok(
      typeof file.note === "string" && file.note.trim().length > 0,
      `${file.path} is removed without a reason`,
    );
    continue;
  }
  assert.ok(existsSync(join(ROOT, file.path)), `${file.path} is recorded but missing on disk`);
}

// 2) Every disposition is known, and an adaptation explains itself.
for (const file of ledger.files) {
  assert.ok(STATUSES.has(file.status), `${file.path} has an unknown status ${file.status}`);
  if (file.status === "adapted") {
    assert.ok(
      typeof file.note === "string" && file.note.trim().length > 0,
      `${file.path} is adapted without a note`,
    );
  }
}

// 3) A transformed file is untouched since the baseline; editing it flips the
//    status. This is the invariant that keeps the port re-syncable.
for (const file of ledger.files) {
  if (file.status !== "transformed") continue;
  const commits = commitsFor(file.path);
  assert.equal(
    commits.length,
    1,
    `${file.path} is marked transformed but has ${commits.length} commits; record the adaptation`,
  );
}

// 4) Factory-owned modules are listed and are not vendored paths.
for (const path of ledger.customSources ?? []) {
  assert.ok(existsSync(join(ROOT, path)), `custom source ${path} is missing`);
  assert.equal(vendored.has(path), false, `${path} cannot be both vendored and custom`);
}

// 5) The transform itself is recorded, or a re-sync has nothing to replay.
assert.ok(Array.isArray(transform?.rules) && transform.rules.length > 0, "UPSTREAM.json has no transform rules");
for (const rule of transform.rules) {
  assert.ok(rule.from && rule.to, "transform rule lacks from/to");
  assert.equal(typeof rule.kind, "string", "transform rule lacks a kind");
}

console.log(
  `Upstream ledger OK: ${ledger.files.length} vendored paths, ` +
    `${ledger.files.filter((file) => file.status === "adapted").length} adapted, ` +
    `${ledger.files.filter((file) => file.status === "removed").length} removed, ` +
    `${(ledger.customSources ?? []).length} custom sources, ${transform.rules.length} transform rules.`,
);
