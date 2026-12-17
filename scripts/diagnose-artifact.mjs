import { createHash } from "node:crypto";
import { readFile, readdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

const args = process.argv.slice(2);
let root = process.cwd();
let activeSkillPath;
for (let index = 0; index < args.length; index += 1) {
  if (args[index] === "--plugin-root") root = args[index + 1] ?? root;
  if (args[index] === "--active-skill") activeSkillPath = args[index + 1];
}
root = await realpath(root);
activeSkillPath ??= path.join(
  process.env.OPENCLAW_STATE_DIR?.trim() || path.join(homedir(), ".openclaw"),
  "plugin-skills",
  "factory",
  "SKILL.md",
);

function digest(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

async function listFiles(dir, prefix = "") {
  const files = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) files.push(...(await listFiles(path.join(dir, entry.name), relative)));
    else if (entry.isFile()) files.push(relative);
  }
  return files.sort();
}

let revision;
try {
  revision = JSON.parse(await readFile(path.join(root, "dist", "factory-artifact.json"), "utf8"));
} catch (error) {
  console.error(JSON.stringify({ status: "unavailable", root, error: String(error) }, null, 2));
  process.exitCode = 1;
  process.exit();
}

const skillFiles = revision.files.skillFiles ?? [];
const files = [
  revision.files.backend,
  revision.files.manifest,
  ...skillFiles,
  ...revision.files.controlUi,
  ...(revision.files.distribution ?? []),
];
const mismatches = [];
let packageSkillSha256;
for (const file of files) {
  try {
    const actual = digest(await readFile(path.join(root, file.path)));
    if (file.path === revision.files.skill.path) packageSkillSha256 = actual;
    if (actual !== file.sha256) mismatches.push(`${file.path}: ${actual} != ${file.sha256}`);
  } catch (error) {
    mismatches.push(`${file.path}: ${String(error)}`);
  }
}

try {
  const actualDistribution = (await listFiles(path.join(root, "dist")))
    .filter((file) => file !== "factory-artifact.json")
    .map((file) => `dist/${file}`);
  const wantedDistribution = (revision.files.distribution ?? [])
    .map((file) => file.path)
    .sort();
  for (const file of actualDistribution) {
    if (!wantedDistribution.includes(file)) mismatches.push(`distribution file: unexpected ${file}`);
  }
  for (const file of wantedDistribution) {
    if (!actualDistribution.includes(file)) mismatches.push(`distribution file: ${file} is missing`);
  }
} catch (error) {
  mismatches.push(`distribution: ${String(error)}`);
}

const skillDir = path.dirname(revision.files.skill.path);
let activeSkillSha256;
let activeSkillFiles = [];
try {
  const activeDir = path.dirname(activeSkillPath);
  activeSkillFiles = await listFiles(activeDir);
  const wanted = new Map(
    skillFiles.map((file) => [file.path.slice(skillDir.length + 1), file.sha256]),
  );
  for (const name of [...new Set([...activeSkillFiles, ...wanted.keys()])].sort()) {
    const want = wanted.get(name);
    if (want === undefined) {
      mismatches.push(`active skill file: unexpected ${name}`);
      continue;
    }
    if (!activeSkillFiles.includes(name)) {
      mismatches.push(`active skill file: ${name} is missing`);
      continue;
    }
    const actual = digest(await readFile(path.join(activeDir, name)));
    if (actual !== want) mismatches.push(`active skill file: ${name} ${actual} != ${want}`);
    if (name === "SKILL.md") activeSkillSha256 = actual;
  }
} catch (error) {
  mismatches.push(`active skill: ${String(error)}`);
}

const status = mismatches.length ? "stale" : "current";
console.log(JSON.stringify({
  status,
  root,
  activeSkillPath,
  revision: revision.revision,
  sourceSkillSha256: revision.files.skill.sha256,
  packageSkillSha256,
  activeSkillSha256,
  activeSkillFiles,
  mismatches,
}, null, 2));
if (mismatches.length) process.exitCode = 1;
