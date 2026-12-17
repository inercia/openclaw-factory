import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { sha256 } from "./skill-files.mjs";

export const ARTIFACT_PATH = "dist/factory-artifact.json";
const FIXED_DISTRIBUTION_PATHS = [
  "dist/index.js",
  "dist/scheduler/dispatch.mjs",
];

export async function expectedDistributionPaths(root, manifest) {
  const controlUiRoots = [manifest.controlUi?.entry, ...(manifest.controlUi?.styles ?? [])]
    .filter((entry) => typeof entry === "string" && entry.length > 0);
  const reachable = new Set();
  const pending = [...controlUiRoots];
  while (pending.length > 0) {
    const filePath = pending.pop();
    if (reachable.has(filePath)) continue;
    reachable.add(filePath);
    const source = await readFile(path.join(root, filePath), "utf8");
    const references = [
      ...source.matchAll(/(?:\bfrom\s*|\bimport\s*(?:\(\s*)?)["']([^"']+)["']/g),
      ...source.matchAll(/\burl\(\s*["']?([^"')\s]+)["']?\s*\)/g),
    ];
    for (const match of references) {
      const specifier = match[1].split(/[?#]/, 1)[0];
      if (!specifier.startsWith(".")) continue;
      const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(filePath), specifier));
      if (!resolved.startsWith("dist/control-ui/")) {
        throw new Error(`Control UI references a file outside its distribution: ${specifier}`);
      }
      pending.push(resolved);
    }
  }
  return [...new Set([...FIXED_DISTRIBUTION_PATHS, ...reachable])].sort();
}

export async function listDistributionPaths(root) {
  async function visit(directory, prefix) {
    const files = [];
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        files.push(...await visit(path.join(directory, entry.name), relative));
      } else if (entry.isFile() && relative !== "factory-artifact.json") {
        files.push(`dist/${relative}`);
      } else if (!entry.isFile()) {
        throw new Error(`Distribution contains a non-file entry: dist/${relative}`);
      }
    }
    return files;
  }
  return (await visit(path.join(root, "dist"), "")).sort();
}

export function assertDistributionPaths(actual, expected, label) {
  const unexpected = actual.filter((file) => !expected.includes(file));
  const missing = expected.filter((file) => !actual.includes(file));
  if (unexpected.length || missing.length) {
    throw new Error([
      `${label} does not match the intended distribution.`,
      unexpected.length ? `Unexpected: ${unexpected.join(", ")}` : "",
      missing.length ? `Missing: ${missing.join(", ")}` : "",
    ].filter(Boolean).join(" "));
  }
}

export async function revisionFiles(root, relativePaths) {
  return Promise.all(relativePaths.map(async (filePath) => ({
    path: filePath,
    sha256: sha256(await readFile(path.join(root, filePath))),
  })));
}
