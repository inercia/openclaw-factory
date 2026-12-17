import assert from "node:assert/strict";
import { readFile, readdir, access } from "node:fs/promises";
import { createHash } from "node:crypto";
import path from "node:path";
import plugin from "../dist/index.js";
import { SKILL_ENTRY, listSkillFiles, sha256 } from "./skill-files.mjs";
import {
  assertDistributionPaths,
  expectedDistributionPaths,
  listDistributionPaths,
} from "./distribution-files.mjs";

const manifest = JSON.parse(await readFile("openclaw.plugin.json", "utf8"));
const pkg = JSON.parse(await readFile("package.json", "utf8"));
const upstream = JSON.parse(await readFile("UPSTREAM.json", "utf8"));

assert.equal(plugin.id, "factory");
assert.equal(plugin.name, "Factory");
assert.equal(manifest.id, "factory");
assert.equal(manifest.name, "Factory");
assert.equal(pkg.name, "openclaw-factory");

// Read-only surface: no legacy contracts, commands, dashboard or migration hooks.
for (const legacy of [
  "contracts",
  "cliCommands",
  "commandAliases",
  "dashboard",
  "doctorContract",
  "backupResources",
]) {
  assert.equal(manifest[legacy], undefined, `manifest still declares ${legacy}`);
}
assert.equal(manifest.activation?.onStartup, true, "manifest must load at startup");
assert.deepEqual(manifest.skills, ["./skills"]);
assert.deepEqual(manifest.uiCapabilities, ["page", "navigation"]);
assert.deepEqual(Object.keys(manifest.configSchema.properties).sort(), [
  "columns",
  "deferrals",
  "delivery",
  "executable",
  "pollIntervalMs",
  "prompts",
  "scheduler",
  "sessions",
  "store",
  "watch",
  "workspaces",
  "writes",
]);
assert.equal(manifest.configSchema.additionalProperties, false);

// The shipped skill exists and is the only packaged skill directory.
await access(SKILL_ENTRY);
assert.deepEqual(await readdir("skills"), ["factory"]);

const artifact = JSON.parse(await readFile("dist/factory-artifact.json", "utf8"));
assert.equal(artifact.schemaVersion, 1);
assert.match(artifact.revision, /^[a-f0-9]{64}$/);
assert.deepEqual(
  artifact.files.controlUi.map((file) => file.path).sort(),
  [manifest.controlUi.entry, ...manifest.controlUi.styles].sort(),
  "manifest and artifact revision must describe the same Control UI assets",
);
assert.ok(Array.isArray(artifact.files.distribution), "artifact must describe the distribution");
const intendedDistribution = await expectedDistributionPaths(process.cwd(), manifest);
assert.deepEqual(
  artifact.files.distribution.map((file) => file.path).sort(),
  intendedDistribution,
  "artifact revision must declare the exact intended distribution",
);
assertDistributionPaths(
  await listDistributionPaths(process.cwd()),
  intendedDistribution,
  "Built distribution",
);
assert.equal(
  artifact.files.skill.sha256,
  sha256(await readFile(SKILL_ENTRY)),
  "artifact revision must describe the current Factory skill entry",
);
assert.ok(Array.isArray(artifact.files.skillFiles), "artifact must list every skill file");
assert.deepEqual(
  artifact.files.skillFiles.map((file) => file.path),
  await listSkillFiles(process.cwd()),
  "artifact revision must describe exactly the shipped skill files",
);
for (const file of [
  artifact.files.backend,
  artifact.files.manifest,
  artifact.files.skill,
  ...artifact.files.skillFiles,
  ...artifact.files.controlUi,
  ...artifact.files.distribution,
]) {
  assert.equal(
    createHash("sha256").update(await readFile(file.path)).digest("hex"),
    file.sha256,
    `artifact revision must describe ${file.path}`,
  );
}
assert.equal(artifact.revision, sha256(JSON.stringify({
  package: pkg.name,
  version: pkg.version,
  files: {
    backend: artifact.files.backend.sha256,
    controlUi: Object.fromEntries(artifact.files.controlUi.map((file) => [file.path, file.sha256])),
    manifest: artifact.files.manifest.sha256,
    skill: artifact.files.skill.sha256,
    skillFiles: Object.fromEntries(artifact.files.skillFiles.map((file) => [file.path, file.sha256])),
    distribution: Object.fromEntries(artifact.files.distribution.map((file) => [file.path, file.sha256])),
  },
})), "artifact aggregate revision must describe the exact recorded files");

// Upstream attribution is retained.
assert.equal(upstream.files.length, 284);
assert.equal(new Set(upstream.files.map((file) => file.path)).size, 284);
for (const file of upstream.files) {
  // Vendored files this fork deleted keep their provenance entry.
  if (file.status === "removed") continue;
  await access(file.path);
}

for (const entry of pkg.openclaw.extensions) await access(entry);

// The runtime bundle must not pull the retired worker or SQL assets.
const bundle = await readFile("dist/index.js", "utf8");
for (const token of ["sqlite-store.worker", "workboard-schema", "PostgresSchema"]) {
  assert.equal(bundle.includes(token), false, `runtime bundle still references ${token}`);
}
await access("dist/control-ui/" + path.basename(path.dirname(manifest.controlUi.entry)) + "/index.js");

// The mutation surface must stay opt-in and deletable separately.
const writes = manifest.configSchema.properties.writes;
assert.ok(writes, "config schema must declare writes");
assert.equal(writes.properties.enabled.default, false);
assert.equal(writes.properties.allowDelete.default, false);

// Reads and writes choose their transport separately. Reads default to auto:
// HTTP where a workspace has a loopback endpoint, the CLI otherwise. Writes
// stay on the CLI because it is the only transport that runs bd hooks and the
// per-command commit. A managed bd serve is on by default once base URLs exist.
const storeSchema = manifest.configSchema.properties.store;
assert.equal(storeSchema.properties.transport.default, "auto");
assert.equal(storeSchema.properties.writeTransport.default, "cli");
assert.deepEqual(storeSchema.properties.writeTransport.enum, ["cli", "http"]);
assert.equal(storeSchema.properties.http.properties.serve.properties.enabled.default, true);
assert.equal(storeSchema.properties.http.properties.portBase.default, 7331);
assert.equal(storeSchema.properties.http.properties.portWindow.default, 100);
assert.equal(storeSchema.properties.http.properties.baseUrls.default, undefined,
  "allocated endpoints must remain runtime state, not user-authored config");

const gateway = await readFile("src/factory/gateway/rpc.ts", "utf8");
for (const method of [
  "factory.write.issue.create",
  "factory.write.issue.update",
  "factory.write.issue.assign",
  "factory.write.issue.status",
  "factory.write.issue.delete",
]) {
  assert.equal(gateway.includes(method), true, `gateway is missing ${method}`);
}
assert.equal(gateway.includes('"operator.write"'), true, "writes must require operator.write");

const directory = path.dirname(manifest.controlUi.entry);
const digest = createHash("sha256");
for (const name of (await readdir(directory)).sort((a, b) => a.localeCompare(b))) {
  const bytes = await readFile(path.join(directory, name));
  digest.update(name + "\0" + bytes.length + "\0").update(bytes);
}
assert.equal(path.basename(directory), digest.digest("hex"));
await access(manifest.controlUi.entry);
for (const style of manifest.controlUi.styles) await access(style);

console.log(
  "Validated Factory plugin: one page and navigation entry, read surface plus the " +
    "config-gated write surface, skills, config schema, " +
    upstream.files.length +
    " attributed paths, no legacy worker/SQL in the bundle.",
);
