import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

const baseRef = process.argv[2];
if (!baseRef) throw new Error("Usage: node scripts/dependency-review.mjs <base-ref>");

function gitShow(ref, relativePath) {
  const result = spawnSync("git", ["show", `${ref}:${relativePath}`], { encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(`Cannot read ${relativePath} from ${ref}: ${result.stderr.trim()}`);
  }
  return result.stdout;
}

async function auditJson(root) {
  const result = spawnSync(
    "npm",
    ["audit", "--include=dev", "--package-lock-only", "--json"],
    {
      cwd: root,
      encoding: "utf8",
      env: { ...process.env, NODE_ENV: "development" },
      maxBuffer: 32 * 1024 * 1024,
    },
  );
  if (result.status !== 0 && result.status !== 1) {
    throw new Error(`npm audit failed with status ${result.status}: ${result.stderr.trim()}`);
  }
  return JSON.parse(result.stdout);
}

function blockingAdvisories(report) {
  const findings = new Set();
  for (const [dependency, vulnerability] of Object.entries(report.vulnerabilities ?? {})) {
    for (const via of vulnerability.via ?? []) {
      if (!via || typeof via !== "object") continue;
      if (via.severity !== "high" && via.severity !== "critical") continue;
      const advisory = typeof via.url === "string" && via.url
        ? via.url
        : `${via.title ?? "unknown advisory"}@${via.range ?? "unknown range"}`;
      findings.add(`${dependency}: ${advisory}`);
    }
  }
  return findings;
}

const tempRoot = await mkdtemp(path.join(tmpdir(), "factory-dependency-review-"));
try {
  await Promise.all(["package.json", "package-lock.json"].map(async (relativePath) => {
    await writeFile(path.join(tempRoot, relativePath), await readFile(relativePath));
  }));
  const current = blockingAdvisories(await auditJson(tempRoot));

  const baseRoot = path.join(tempRoot, "base");
  const { mkdir } = await import("node:fs/promises");
  await mkdir(baseRoot);
  for (const relativePath of ["package.json", "package-lock.json"]) {
    await writeFile(path.join(baseRoot, relativePath), gitShow(baseRef, relativePath));
  }
  const base = blockingAdvisories(await auditJson(baseRoot));

  const introduced = [...current].filter((finding) => !base.has(finding)).sort();
  const resolved = [...base].filter((finding) => !current.has(finding)).sort();
  if (resolved.length) console.log(`Resolved high/critical advisories: ${resolved.length}`);
  console.log(`Retained pre-existing high/critical advisories: ${current.size - introduced.length}`);
  if (introduced.length) {
    console.error("Dependency review introduced high/critical advisories:");
    for (const finding of introduced) console.error(`- ${finding}`);
    process.exitCode = 1;
  } else {
    console.log("Dependency review found no newly introduced high/critical advisories.");
  }
} finally {
  await rm(tempRoot, { recursive: true, force: true });
}
