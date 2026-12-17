import { execFileSync } from "node:child_process";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { SKILL_ENTRY, listSkillFiles, sha256 } from "./skill-files.mjs";
import { assertDistributionPaths, expectedDistributionPaths } from "./distribution-files.mjs";
import { expectedPublicPackagePaths } from "./package-files.mjs";

const artifact = JSON.parse(await readFile("dist/factory-artifact.json", "utf8"));
const sourceSkillDigest = sha256(await readFile(SKILL_ENTRY));
if (artifact.files?.skill?.sha256 !== sourceSkillDigest) {
  throw new Error("Artifact revision does not describe the current Factory skill; run npm run plugin:build");
}

const recordedSkillFiles = new Map(
  (artifact.files?.skillFiles ?? []).map((file) => [file.path, file.sha256]),
);
const shippedSkillFiles = await listSkillFiles(process.cwd());
for (const file of shippedSkillFiles) {
  if (!recordedSkillFiles.has(file)) {
    throw new Error(`Artifact revision does not describe ${file}; run npm run plugin:build`);
  }
}
if (recordedSkillFiles.size !== shippedSkillFiles.length) {
  throw new Error("Artifact revision lists skill files that are no longer shipped; run npm run plugin:build");
}

const pkg = JSON.parse(await readFile("package.json", "utf8"));
const manifest = JSON.parse(await readFile("openclaw.plugin.json", "utf8"));
const revisionFiles = [
  artifact.files?.backend,
  artifact.files?.manifest,
  ...(artifact.files?.skillFiles ?? []),
  ...(artifact.files?.controlUi ?? []),
];
for (const file of revisionFiles) {
  if (!file?.path || !file?.sha256) throw new Error("Artifact revision contains an invalid file entry");
  const actual = sha256(await readFile(file.path));
  if (actual !== file.sha256) {
    throw new Error(`Artifact revision mismatch for ${file.path}; run npm run plugin:build`);
  }
}
const declaredUi = [manifest.controlUi?.entry, ...(manifest.controlUi?.styles ?? [])].filter(Boolean).sort();
const recordedUi = (artifact.files?.controlUi ?? []).map((file) => file.path).sort();
if (JSON.stringify(declaredUi) !== JSON.stringify(recordedUi)) {
  throw new Error("Manifest and artifact revision declare different Control UI assets");
}
const expectedDistribution = await expectedDistributionPaths(process.cwd(), manifest);
const recordedDistribution = (artifact.files?.distribution ?? []).map((file) => file.path).sort();
if (JSON.stringify(expectedDistribution) !== JSON.stringify(recordedDistribution)) {
  throw new Error("Artifact revision does not declare the exact intended distribution");
}
for (const asset of declaredUi) await readFile(asset);

for (const legacy of [
  "contracts",
  "cliCommands",
  "commandAliases",
  "dashboard",
  "doctorContract",
  "backupResources",
]) {
  if (manifest[legacy] !== undefined) {
    throw new Error(`Manifest still declares retired field: ${legacy}`);
  }
}

// A stale build tree must not smuggle retired assets into the artifact.
for (const file of ["api.js", "runtime-api.js", "database-port-api.js", "doctor-contract-api.js"]) {
  await readFile(path.join("dist", file)).then(
    () => {
      throw new Error(`dist/${file} still exists; run npm run plugin:build`);
    },
    () => undefined,
  );
}
for (const file of await readdir("dist", { recursive: true })) {
  if (file.includes("sqlite-store.worker") || file.includes("workboard-schema")) {
    throw new Error(`dist still contains retired asset: ${file}`);
  }
}

await mkdir("artifacts", { recursive: true });
execFileSync("npm", ["pack", "--pack-destination", "artifacts", "--silent"], {
  stdio: "inherit",
});

const filename = `${pkg.name}-${pkg.version}.tgz`;
const tarball = path.join("artifacts", filename);
const bytes = await readFile(tarball);
const sha256Tarball = sha256(bytes);
await writeFile(`${tarball}.sha256`, `${sha256Tarball}  ${filename}\n`);

const entries = execFileSync("tar", ["-tzf", tarball], { encoding: "utf8" })
  .trim()
  .split("\n")
  .map((entry) => entry.replace(/^package\//, ""));
assertDistributionPaths(
  entries.filter((entry) => entry.startsWith("dist/") && entry !== "dist/factory-artifact.json"),
  expectedDistribution,
  "Packed distribution",
);

const expectedPackage = await expectedPublicPackagePaths(process.cwd(), manifest);
const unexpectedPackageEntries = entries.filter((entry) => !expectedPackage.includes(entry));
const missingPackageEntries = expectedPackage.filter((entry) => !entries.includes(entry));
if (unexpectedPackageEntries.length || missingPackageEntries.length) {
  throw new Error([
    "Packed public surface does not match the reviewed allowlist.",
    unexpectedPackageEntries.length ? `Unexpected: ${unexpectedPackageEntries.join(", ")}` : "",
    missingPackageEntries.length ? `Missing: ${missingPackageEntries.join(", ")}` : "",
  ].filter(Boolean).join(" "));
}

const required = [
  "dist/index.js",
  "dist/factory-artifact.json",
  "openclaw.plugin.json",
  SKILL_ENTRY,
  ...shippedSkillFiles,
  "LICENSE",
  "README.md",
  "CONTRIBUTING.md",
  "SECURITY.md",
  ...declaredUi,
];
for (const entry of required) {
  if (!entries.includes(entry)) throw new Error(`Artifact is missing ${entry}`);
}
const forbidden = ["sqlite-store.worker", "workboard-schema", "dist/api.js", "dist/runtime-api.js"];
for (const entry of entries) {
  for (const token of forbidden) {
    if (entry.includes(token)) throw new Error(`Artifact still contains ${entry}`);
  }
}

console.log(`Packed ${tarball}`);
console.log(`sha256 ${sha256Tarball}`);
console.log(`${entries.length} entries; reviewed public surface present, source-only files absent.`);
