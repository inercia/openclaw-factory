import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export interface FactoryArtifactFileRevision {
  readonly path: string;
  readonly sha256: string;
}

interface FactoryArtifactRevision {
  readonly schemaVersion: number;
  readonly package: string;
  readonly version: string;
  readonly revision: string;
  readonly files: {
    readonly backend: FactoryArtifactFileRevision;
    readonly controlUi: readonly FactoryArtifactFileRevision[];
    readonly manifest: FactoryArtifactFileRevision;
    readonly skill: FactoryArtifactFileRevision;
    readonly skillFiles: readonly FactoryArtifactFileRevision[];
    readonly distribution: readonly FactoryArtifactFileRevision[];
  };
}

export interface FactoryArtifactDiagnostic {
  readonly status: "current" | "stale" | "unavailable";
  readonly revision?: string;
  readonly packageVersion?: string;
  readonly sourceSkillSha256?: string;
  readonly packageSkillSha256?: string;
  readonly activeSkillSha256?: string;
  readonly mismatches: readonly string[];
}

export function resolveFactoryPluginRoot(api?: {
  readonly rootDir?: string;
  readonly source?: string;
}): string {
  if (api?.rootDir?.trim()) return resolve(api.rootDir.trim());
  if (api?.source?.trim()) {
    const source = resolve(api.source.trim());
    const sourceDir = dirname(source);
    return basename(sourceDir) === "dist" ? dirname(sourceDir) : sourceDir;
  }
  const moduleDir = dirname(fileURLToPath(import.meta.url));
  return basename(moduleDir) === "dist" ? dirname(moduleDir) : join(moduleDir, "..", "..", "..");
}

function digest(bytes: string | Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** File paths below a directory, relative to it, using forward slashes. */
function listFiles(dir: string, prefix = ""): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) files.push(...listFiles(join(dir, entry.name), relative));
    else if (entry.isFile()) files.push(relative);
  }
  return files.sort();
}

function readRevision(root: string): FactoryArtifactRevision {
  const parsed = JSON.parse(
    readFileSync(join(root, "dist", "factory-artifact.json"), "utf8"),
  ) as FactoryArtifactRevision;
  if (
    parsed.schemaVersion !== 1 ||
    !parsed.revision ||
    !parsed.files?.backend?.path ||
    !parsed.files?.skill?.path ||
    !Array.isArray(parsed.files.skillFiles) ||
    parsed.files.skillFiles.length === 0 ||
    !Array.isArray(parsed.files.controlUi) ||
    !Array.isArray(parsed.files.distribution)
  ) {
    throw new Error("Factory artifact revision metadata is invalid");
  }
  return parsed;
}

/** Compare the active installed files with the revision committed to the package. */
export function inspectFactoryArtifact(
  root = resolveFactoryPluginRoot(),
  activeSkillPath = join(
    process.env.OPENCLAW_STATE_DIR?.trim() || join(homedir(), ".openclaw"),
    "plugin-skills",
    "factory",
    "SKILL.md",
  ),
): FactoryArtifactDiagnostic {
  let expected: FactoryArtifactRevision;
  try {
    expected = readRevision(root);
  } catch (error) {
    return {
      status: "unavailable",
      mismatches: [error instanceof Error ? error.message : String(error)],
    };
  }

  const mismatches: string[] = [];
  let packageSkillSha256: string | undefined;
  let activeSkillSha256: string | undefined;

  const files = [
    expected.files.backend,
    expected.files.manifest,
    ...expected.files.skillFiles,
    ...expected.files.controlUi,
    ...expected.files.distribution,
  ];
  for (const file of files) {
    try {
      const actual = digest(readFileSync(join(root, file.path)));
      if (file.path === expected.files.skill.path) packageSkillSha256 = actual;
      if (actual !== file.sha256) mismatches.push(`${file.path}: ${actual} != ${file.sha256}`);
    } catch (error) {
      mismatches.push(
        `${file.path}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  try {
    const actualDistribution = listFiles(join(root, "dist"))
      .filter((file) => file !== "factory-artifact.json")
      .map((file) => `dist/${file}`);
    const wantedDistribution = expected.files.distribution.map((file) => file.path).sort();
    for (const file of actualDistribution) {
      if (!wantedDistribution.includes(file)) {
        mismatches.push(`distribution file: unexpected ${file}`);
      }
    }
    for (const file of wantedDistribution) {
      if (!actualDistribution.includes(file)) {
        mismatches.push(`distribution file: ${file} is missing`);
      }
    }
  } catch (error) {
    mismatches.push(
      `distribution: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  // An installed skill is a directory now: verify its entry and every reference.
  const skillDir = dirname(expected.files.skill.path);
  const activeDir = dirname(activeSkillPath);
  try {
    const activeFiles = listFiles(activeDir);
    const wanted = new Map(
      expected.files.skillFiles.map((file) => [
        file.path.slice(skillDir.length + 1),
        file.sha256,
      ]),
    );
    const names = [...new Set([...activeFiles, ...wanted.keys()])].sort();
    for (const name of names) {
      const want = wanted.get(name);
      if (want === undefined) {
        mismatches.push(`active skill file: unexpected ${name}`);
        continue;
      }
      if (!activeFiles.includes(name)) {
        mismatches.push(`active skill file: ${name} is missing`);
        continue;
      }
      const actual = digest(readFileSync(join(activeDir, name)));
      if (actual !== want) mismatches.push(`active skill file: ${name} ${actual} != ${want}`);
      if (name === "SKILL.md") activeSkillSha256 = actual;
    }
  } catch (error) {
    mismatches.push(
      `active skill: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  return {
    status: mismatches.length ? "stale" : "current",
    revision: expected.revision,
    packageVersion: expected.version,
    sourceSkillSha256: expected.files.skill.sha256,
    packageSkillSha256,
    activeSkillSha256,
    mismatches,
  };
}
