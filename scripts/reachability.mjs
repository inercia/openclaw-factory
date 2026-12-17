/**
 * Reachability gate: fails when a module cannot be reached from a production
 * entry or from a test, so dead code cannot quietly accumulate again.
 *
 * Reached from:
 *   - index.ts            (plugin entry)
 *   - browser/index.ts    (Control UI entry, including its dynamic page import)
 *   - scripts/*.mjs|ts    (build, pack, validate, benchmark)
 *   - every *.test.ts(x)  (a module kept alive only by its test is a decision:
 *                          keep it if the test guards shipped behaviour, otherwise
 *                          delete both, which is what ob-k84 does)
 *
 * Anything unreachable must be listed in reachability-allowlist.json with a
 * reason, so "intentionally retained" is a recorded decision, not an accident.
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SKIP = new Set(["node_modules", "dist", "artifacts", ".git", "coverage", ".beads", "legacy"]);

const allowlistPath = join(ROOT, "reachability-allowlist.json");
const allowlist = JSON.parse(readFileSync(allowlistPath, "utf8"));
const allowed = new Map(Object.entries(allowlist.files ?? {}));

function walk(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP.has(entry.name)) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (/\.(ts|tsx|mjs)$/.test(entry.name) && !entry.name.endsWith(".d.ts")) out.push(full);
  }
  return out;
}

const all = walk(ROOT).filter((file) => !file.includes(`${join(ROOT, "vendor", "workboard-contract", "src", "sessions-board.test.ts")}`));

// Workspace packages resolve by name, not by relative path.
const PACKAGE_ALIASES = new Map([
  ["@openclaw/factory-contract", join(ROOT, "vendor", "workboard-contract", "src", "index.ts")],
  ["@openclaw/normalization-core", join(ROOT, "vendor", "normalization-core", "expect.ts")],
]);

const entries = [
  join(ROOT, "index.ts"),
  join(ROOT, "browser", "index.ts"),
  // Vitest configs reference setup files by path string, not by import.
  ...all.filter((file) => /vitest(\.[a-z]+)?\.config\.ts$/.test(file)),
  ...all.filter((file) => /[\\/]scripts[\\/].*\.(mjs|ts)$/.test(file)),
  ...all.filter((file) => /\.test\.(ts|tsx)$/.test(file)),
].filter((file) => {
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
});

const reachable = new Set();
const queue = [...entries];
while (queue.length) {
  const file = queue.pop();
  if (reachable.has(file)) continue;
  reachable.add(file);
  let source;
  try {
    source = readFileSync(file, "utf8");
  } catch {
    continue;
  }
  // Static imports, re-exports and dynamic imports all count.
  const specifiers = [
    ...source.matchAll(/(?:from|import)\s*\(?\s*["']([^"']+)["']/g),
  ].map((match) => match[1]);
  // Vitest setup files are plain strings in the config.
  if (/vitest(\.[a-z]+)?\.config\.ts$/.test(file)) {
    for (const match of source.matchAll(/["'](\.\/[^"']+)["']/g)) {
      specifiers.push(match[1]);
    }
  }
  for (const specifier of specifiers) {
    if (PACKAGE_ALIASES.has(specifier)) {
      queue.push(PACKAGE_ALIASES.get(specifier));
      continue;
    }
    if (!specifier.startsWith(".")) continue;
    const base = resolve(dirname(file), specifier);
    for (const candidate of [
      base,
      base.replace(/\.js$/, ".ts"),
      base.replace(/\.js$/, ".tsx"),
      base.replace(/\.mjs$/, ".mjs"),
      `${base}.ts`,
      `${base}.tsx`,
      `${base}.mjs`,
      join(base, "index.ts"),
    ]) {
      try {
        if (statSync(candidate).isFile()) {
          queue.push(candidate);
          break;
        }
      } catch {
        // Not a file; try the next candidate.
      }
    }
  }
}

const orphanPaths = all
  .filter((file) => !reachable.has(file))
  .map((file) => relative(ROOT, file).split("\\").join("/"));

const unreachable = orphanPaths.filter((path) => !allowed.has(path)).sort();

// An allowlist entry is stale when the file is reachable again or gone entirely.
const stale = [...allowed.keys()].filter(
  (path) => !orphanPaths.includes(path) || !all.includes(join(ROOT, path)),
);

if (stale.length) {
  console.error("reachability allowlist has stale entries:");
  for (const path of stale) console.error(`  ${path}`);
  process.exit(1);
}

if (unreachable.length) {
  console.error(
    `unreachable modules (${unreachable.length}): delete them or record why they stay in reachability-allowlist.json`,
  );
  for (const path of unreachable.slice(0, 40)) console.error(`  ${path}`);
  if (unreachable.length > 40) console.error(`  ... and ${unreachable.length - 40} more`);
  process.exit(1);
}

console.log(
  `Reachability OK: ${reachable.size} modules reachable from production entries and tests, ` +
    `${allowed.size} intentionally retained with a reason.`,
);
