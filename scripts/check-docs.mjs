import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, extname, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const INDEX = "docs/README.md";
const DOC_CATEGORIES = new Set([
  "reference",
]);
const DOC_ROOT_FILES = new Set(["architecture.md", "README.md"]);

function trackedFiles(pattern) {
  return execFileSync(
    "git",
    ["ls-files", "--cached", "--others", "--exclude-standard", "--", pattern],
    {
      cwd: ROOT,
      encoding: "utf8",
    },
  )
    .split("\n")
    .filter(Boolean);
}

function withoutFencedCode(text) {
  let fence = null;
  const retained = [];
  for (const line of text.split("\n")) {
    const match = line.match(/^\s*(```+|~~~+)/);
    if (match) {
      const marker = match[1][0];
      if (fence === null) fence = marker;
      else if (fence === marker) fence = null;
      continue;
    }
    if (fence === null) retained.push(line);
  }
  return retained.join("\n");
}

function stripMarkdown(value) {
  return value
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/<[^>]+>/g, "")
    .replace(/[`*_~]/g, "")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .trim();
}

function headingSlug(value) {
  return stripMarkdown(value)
    .normalize("NFKC")
    .toLocaleLowerCase("en")
    .replace(/[^\p{L}\p{N}\p{M}_ -]/gu, "")
    .replace(/ /g, "-");
}

function anchorsIn(file, text, errors) {
  const anchors = new Set();
  const headingSlugs = new Set();
  for (const match of withoutFencedCode(text).matchAll(/^#{1,6}\s+(.+?)\s*#*$/gm)) {
    const slug = headingSlug(match[1]);
    if (!slug) continue;
    if (headingSlugs.has(slug)) {
      errors.push(`${file}: duplicate heading slug #${slug}`);
    }
    headingSlugs.add(slug);
    anchors.add(slug);
  }

  for (const match of text.matchAll(/<(?:a|span)\s+[^>]*(?:id|name)=["']([^"']+)["'][^>]*>/gi)) {
    const anchor = match[1].toLocaleLowerCase("en");
    if (anchors.has(anchor)) {
      errors.push(`${file}: duplicate explicit anchor #${anchor}`);
    }
    anchors.add(anchor);
  }
  return anchors;
}

function rawLinkTargets(text) {
  const cleaned = withoutFencedCode(text);
  const targets = [];

  for (const match of cleaned.matchAll(/^\s*\[([^\]]+)\]:\s*(?:<([^>]+)>|(\S+))/gm)) {
    targets.push(match[2] ?? match[3]);
  }
  for (const match of cleaned.matchAll(/!?\[[^\]]*\]\(([^)]+)\)/g)) {
    const raw = match[1].trim();
    targets.push(raw.startsWith("<") ? raw.slice(1, raw.indexOf(">")) : raw.split(/\s+/)[0]);
  }
  for (const match of cleaned.matchAll(/(?:href|src)=["']([^"']+)["']/g)) {
    targets.push(match[1]);
  }
  return targets.filter(Boolean);
}

function relativeTarget(file, raw) {
  if (/^(?:[a-z]+:|\/\/)/i.test(raw) || raw.startsWith("mailto:")) return null;
  if (raw.startsWith("/")) return { error: "repository-absolute link is not portable" };

  const hash = raw.indexOf("#");
  const pathAndQuery = hash === -1 ? raw : raw.slice(0, hash);
  const fragment = hash === -1 ? "" : raw.slice(hash + 1);
  let decodedPath;
  let decodedFragment;
  try {
    decodedPath = decodeURIComponent(pathAndQuery.split("?", 1)[0] ?? "");
    decodedFragment = decodeURIComponent(fragment).toLocaleLowerCase("en");
  } catch {
    return { error: "link has invalid URI escaping" };
  }

  const absolute = decodedPath ? resolve(ROOT, dirname(file), decodedPath) : resolve(ROOT, file);
  return { absolute, fragment: decodedFragment };
}

function isInsideRoot(path) {
  return path === ROOT || path.startsWith(`${ROOT}${sep}`);
}

const errors = [];
const markdownFiles = trackedFiles("*.md");
const docsMarkdown = markdownFiles.filter((file) => file.startsWith("docs/"));
const anchorsByFile = new Map();

for (const file of markdownFiles) {
  const text = readFileSync(resolve(ROOT, file), "utf8");
  anchorsByFile.set(file, anchorsIn(file, text, errors));
}

for (const file of markdownFiles) {
  const text = readFileSync(resolve(ROOT, file), "utf8");
  for (const raw of rawLinkTargets(text)) {
    const parsed = relativeTarget(file, raw);
    if (parsed === null) continue;
    if (parsed.error) {
      errors.push(`${file}: invalid link ${raw}: ${parsed.error}`);
      continue;
    }
    if (!isInsideRoot(parsed.absolute)) {
      errors.push(`${file}: link escapes repository: ${raw}`);
      continue;
    }
    if (!existsSync(parsed.absolute)) {
      errors.push(`${file}: missing link target: ${raw}`);
      continue;
    }

    if (!parsed.fragment || statSync(parsed.absolute).isDirectory()) continue;
    if (extname(parsed.absolute).toLocaleLowerCase("en") !== ".md") {
      errors.push(`${file}: fragment used on non-Markdown target: ${raw}`);
      continue;
    }
    const target = relative(ROOT, parsed.absolute).split(sep).join("/");
    const anchors = anchorsByFile.get(target);
    if (!anchors || !anchors.has(parsed.fragment)) {
      errors.push(`${file}: missing heading or explicit anchor #${parsed.fragment} in ${target}`);
    }
  }
}

for (const file of trackedFiles("docs/*")) {
  const parts = file.split("/");
  const valid = parts.length === 2
    ? DOC_ROOT_FILES.has(parts[1])
    : DOC_CATEGORIES.has(parts[1]);
  if (!valid) errors.push(`${file}: documentation file is outside a declared category`);
}

const indexText = readFileSync(resolve(ROOT, INDEX), "utf8");
const indexTargets = new Set(
  rawLinkTargets(indexText)
    .map((raw) => relativeTarget(INDEX, raw))
    .filter((parsed) => parsed?.absolute)
    .map((parsed) => relative(ROOT, parsed.absolute).split(sep).join("/")),
);
for (const file of docsMarkdown) {
  if (file === INDEX) continue;
  if (!indexTargets.has(file)) {
    errors.push(`${INDEX}: canonical document is not linked from the index: ${file}`);
  }
}

if (errors.length > 0) {
  console.error(`Documentation check failed with ${errors.length} error(s):`);
  for (const error of errors) console.error(`- ${error}`);
  process.exitCode = 1;
} else {
  console.log(`Documentation check passed for ${markdownFiles.length} Markdown files (${docsMarkdown.length} under docs/).`);
}
