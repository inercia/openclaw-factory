// Read-only capability evidence from the installed host, not a production adapter.
// Extract only early-refusal functions; never load or activate the host registry.
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { createHash } from "node:crypto";
import vm from "node:vm";
import path from "node:path";

const root = process.argv[2] ?? "/app";
const dist = path.join(root, "dist");
const files = await readdir(dist);
async function sourceContaining(prefix, marker) {
  for (const name of files.filter((name) => name.startsWith(prefix) && name.endsWith(".mjs"))) {
    const source = await readFile(path.join(dist, name), "utf8");
    if (source.includes(marker)) return { name, source };
  }
  throw new Error("Installed host source not found: " + marker);
}
function extract(source, start, end) {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from + start.length);
  assert.ok(from >= 0 && to > from, "Host shape changed; inspect before probing");
  return source.slice(from, to);
}
const registry = await sourceContaining("registry-", "async function schedulePluginSessionTurn(");
const scheduleSource = extract(registry.source, "async function schedulePluginSessionTurn(", "\nasync function unschedulePluginSessionTurnsByTag(");
assert.match(scheduleSource, /if \(params.origin !== "bundled"\) return;/);
const schedule = vm.runInNewContext("(" + scheduleSource.trim() + ")", {}, { timeout: 1000 });
for (const origin of ["global", "workspace", "config"]) {
  const params = new Proxy({ origin }, {
    get(target, key) {
      assert.equal(key, "origin", "Probe must not reach scheduling or cron");
      return target.origin;
    },
  });
  assert.equal(await schedule(params), undefined);
}
const server = await sourceContaining("server-plugins-", "function canTrustedOfficialPluginRequestScopes(");
const trustSource = extract(server.source, "function canTrustedOfficialPluginRequestScopes(", "\nconst PLUGIN_SUBAGENT_SESSION_MESSAGES_MAX_LIMIT");
const trust = vm.runInNewContext("(" + trustSource.trim() + ")", {
  getActivePluginRegistry: () => ({ plugins: [{ id: "factory", origin: "global" }] }),
}, { timeout: 1000 });
assert.equal(trust({ pluginId: "factory", pluginOrigin: "global" }), false);
assert.equal(trust({ pluginId: "factory", pluginOrigin: "bundled" }), true);
assert.match(server.source, /if \(!canTrustedOfficialPluginRequestScopes\(scope \?\? \{\}\)\) throw new Error\(`Gateway requests are only available/);
assert.match(server.source, /async run\(request\)/);
const version = JSON.parse(await readFile(path.join(root, "package.json"), "utf8")).version;
console.log(JSON.stringify({
  version,
  evidence: [registry, server].map(({ name, source }) => ({
    file: name, sha256: createHash("sha256").update(source).digest("hex"),
  })),
  scheduling: "non-bundled origins returned undefined before reading any scheduling input",
  gatewayTrust: "global tickets record rejected; bundled control accepted",
  subagentRun: "present; not invoked, not evidence of normal-session nudge semantics",
  limitations: "Source-extracted guard execution, not live plugin API invocation. No sessions created or mutated.",
}, null, 2));
