import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { SKILL_ENTRY, listSkillFiles, readSkillText, sha256 } from "./skill-files.mjs";
import {
  ARTIFACT_PATH,
  assertDistributionPaths,
  expectedDistributionPaths,
  listDistributionPaths,
  revisionFiles,
} from "./distribution-files.mjs";

const ROOT = process.cwd();
const OUTPUT = path.join(ROOT, ARTIFACT_PATH);

async function hashFile(relativePath) {
  return sha256(await readFile(path.join(ROOT, relativePath)));
}

async function readJson(relativePath) {
  return JSON.parse(await readFile(path.join(ROOT, relativePath), "utf8"));
}

export async function writeArtifactRevision() {
  const manifest = await readJson("openclaw.plugin.json");
  const pkg = await readJson("package.json");
  const skillText = await readSkillText(ROOT);
  if (!skillText.includes("PROGRESS: CHECK:") || !skillText.includes("PROGRESS: REVIEW:") ||
      !skillText.includes("PROGRESS: DELIVERY:")) {
    throw new Error("Factory skill is missing comment-based delivery record guidance");
  }
  if (skillText.includes("npm run delivery:evidence")) {
    throw new Error("Factory skill still references the retired delivery evidence command");
  }
  if (!skillText.replace(/\s+/g, " ").includes("Never write or repair `metadata.openclawDelivery`")) {
    throw new Error("Factory skill is missing the agent-written delivery metadata prohibition");
  }

  const skillFiles = await Promise.all(
    (await listSkillFiles(ROOT)).map(async (file) => ({
      path: file,
      sha256: await hashFile(file),
    })),
  );
  const entry = skillFiles.find((file) => file.path === SKILL_ENTRY);
  if (!entry) throw new Error("Factory skill entry file is missing");

  const controlUi = [manifest.controlUi.entry, ...manifest.controlUi.styles];
  const intendedDistribution = await expectedDistributionPaths(ROOT, manifest);
  assertDistributionPaths(
    await listDistributionPaths(ROOT),
    intendedDistribution,
    "Generated distribution",
  );
  const distribution = await revisionFiles(ROOT, intendedDistribution);
  const files = {
    backend: await hashFile("dist/index.js"),
    controlUi: Object.fromEntries(
      await Promise.all(controlUi.map(async (entryPath) => [entryPath, await hashFile(entryPath)])),
    ),
    manifest: await hashFile("openclaw.plugin.json"),
    skill: entry.sha256,
    skillFiles: Object.fromEntries(skillFiles.map((file) => [file.path, file.sha256])),
    distribution: Object.fromEntries(distribution.map((file) => [file.path, file.sha256])),
  };
  const revision = sha256(JSON.stringify({
    package: pkg.name,
    version: pkg.version,
    files,
  }));
  const document = {
    schemaVersion: 1,
    package: pkg.name,
    version: pkg.version,
    revision,
    files: {
      backend: { path: "dist/index.js", sha256: files.backend },
      controlUi: Object.entries(files.controlUi).map(([filePath, digest]) => ({
        path: filePath,
        sha256: digest,
      })),
      manifest: { path: "openclaw.plugin.json", sha256: files.manifest },
      skill: { path: SKILL_ENTRY, sha256: files.skill },
      skillFiles,
      distribution,
    },
  };
  await writeFile(OUTPUT, `${JSON.stringify(document, null, 2)}\n`);
  return document;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
  const document = await writeArtifactRevision();
  console.log(`Wrote ${path.relative(ROOT, OUTPUT)} revision ${document.revision}`);
}
