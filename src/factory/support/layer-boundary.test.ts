import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const BROWSER = join(ROOT, "browser");
const FACTORY = join(ROOT, "src", "factory");
const SHARED = join(ROOT, "src", "shared");
const SOURCE = join(ROOT, "src");

const SPECIFIER = /(?:from\s+|import\s*\(\s*)["']([^"']+)["']/g;

function sources(directory: string, extensions: readonly string[]): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const full = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...sources(full, extensions));
    else if (extensions.some((extension) => entry.name.endsWith(extension))) files.push(full);
  }
  return files.sort();
}

function specifiers(file: string): string[] {
  return [...readFileSync(file, "utf8").matchAll(SPECIFIER)].map((match) => match[1]!);
}

function isWithin(file: string, directory: string): boolean {
  return file === directory || file.startsWith(directory + sep);
}

function resolvesInto(file: string, specifier: string, directory: string): boolean {
  if (!specifier.startsWith(".")) return false;
  const target = resolve(dirname(file), specifier);
  return isWithin(target, directory);
}

function sourceKey(file: string): string {
  return relative(ROOT, file).split(sep).join("/");
}

const ALL_SOURCE_FILES = [
  join(ROOT, "index.ts"),
  ...sources(SOURCE, [".ts", ".tsx"]),
  ...sources(BROWSER, [".ts", ".tsx"]),
];
const SOURCE_FILE_SET = new Set(ALL_SOURCE_FILES.map((file) => resolve(file)));

function resolveLocalImport(file: string, specifier: string): string | undefined {
  if (!specifier.startsWith(".")) return undefined;
  const base = resolve(dirname(file), specifier);
  return [base, `${base}.ts`, `${base}.tsx`, join(base, "index.ts"), join(base, "index.tsx")]
    .find((candidate) => SOURCE_FILE_SET.has(candidate));
}

function edgeKey(file: string, target: string): string {
  return `${sourceKey(file)} -> ${sourceKey(target)}`;
}

function isTest(file: string): boolean {
  const key = sourceKey(file);
  return /\.test\.(?:ts|tsx)$/.test(key) || key.startsWith("browser/test/");
}

const LEGACY_CYCLE_GROUPS = [
  ["browser/lib/workboard/descendants.ts", "browser/lib/workboard/types.ts"],
  ["src/factory/delivery/delivery-evidence.ts", "src/factory/delivery/delivery-record-state.ts"],
];

/** Line ceilings preserve today's shape while the named follow-up decompositions run. */
const COMPOSITION_LINE_CEILINGS: Readonly<Record<string, number>> = {
  "src/factory/plugin/plugin.ts": 900,
  "src/factory/plugin/config.ts": 900,
  "src/factory/plugin/lifecycle.ts": 300,
  "src/factory/plugin/service-composition.ts": 650,
  "src/factory/plugin/scheduler-composition.ts": 650,
  "src/factory/plugin/transport-composition.ts": 400,
  "src/factory/scheduler/scheduler-service.ts": 2400,
  "src/factory/gateway/delivery-registration.ts": 950,
  "browser/lib/factory/transport/mutations.ts": 2100,
  "browser/pages/workboard/view-card-actions.tsx": 2200,
  "browser/pages/workboard/view-card-details.tsx": 2300,
  "browser/pages/workboard/view-dashboard-settings.tsx": 2100,
};

function localGraph(): Map<string, Set<string>> {
  const graph = new Map<string, Set<string>>();
  for (const file of ALL_SOURCE_FILES) {
    if (isTest(file)) continue;
    const dependencies = new Set<string>();
    for (const specifier of specifiers(file)) {
      const target = resolveLocalImport(file, specifier);
      if (target && !isTest(target)) dependencies.add(sourceKey(target));
    }
    graph.set(sourceKey(file), dependencies);
  }
  return graph;
}

function stronglyConnectedComponents(graph: Map<string, Set<string>>): string[][] {
  let nextIndex = 0;
  const indices = new Map<string, number>();
  const lowLinks = new Map<string, number>();
  const stack: string[] = [];
  const onStack = new Set<string>();
  const components: string[][] = [];

  const visit = (node: string): void => {
    indices.set(node, nextIndex);
    lowLinks.set(node, nextIndex);
    nextIndex += 1;
    stack.push(node);
    onStack.add(node);

    for (const dependency of graph.get(node) ?? []) {
      if (!indices.has(dependency)) {
        visit(dependency);
        lowLinks.set(node, Math.min(lowLinks.get(node)!, lowLinks.get(dependency)!));
      } else if (onStack.has(dependency)) {
        lowLinks.set(node, Math.min(lowLinks.get(node)!, indices.get(dependency)!));
      }
    }

    if (lowLinks.get(node) !== indices.get(node)) return;
    const component: string[] = [];
    while (stack.length > 0) {
      const member = stack.pop()!;
      onStack.delete(member);
      component.push(member);
      if (member === node) break;
    }
    if (component.length > 1 || graph.get(node)?.has(node)) components.push(component.sort());
  };

  for (const node of graph.keys()) if (!indices.has(node)) visit(node);
  return components;
}

function directionEdges(importers: string[], targetDirectory: string): Set<string> {
  const observed = new Set<string>();
  for (const file of importers) {
    for (const specifier of specifiers(file)) {
      const target = resolveLocalImport(file, specifier);
      if (target && isWithin(target, targetDirectory)) observed.add(edgeKey(file, target));
    }
  }
  return observed;
}

const SHARED_EXTERNAL_ALLOWLIST = new Set([
  "handlebars/dist/cjs/handlebars/compiler/parser.js",
  "handlebars/dist/cjs/handlebars/compiler/helpers.js",
  "handlebars/dist/cjs/handlebars/compiler/whitespace-control.js",
]);

describe("Factory architecture boundaries", () => {
  it("rejects unowned backend-to-browser imports", () => {
    const offenders = [...directionEdges(
      sources(SOURCE, [".ts", ".tsx"]),
      BROWSER,
    )].sort();
    expect(offenders, "backend-to-browser imports require neutral shared ownership").toEqual([]);
  });

  it("rejects browser-to-backend imports", () => {
    const offenders = [...directionEdges(sources(BROWSER, [".ts", ".tsx"]), FACTORY)].sort();
    expect(offenders).toEqual([]);
  });

  it("keeps the shared layer browser- and runtime-neutral", () => {
    const offenders: string[] = [];
    for (const file of sources(SHARED, [".ts"])) {
      for (const specifier of specifiers(file)) {
        const isAllowedTestDependency = file.endsWith(".test.ts") && specifier === "vitest";
        if (
          !specifier.startsWith(".") &&
          !SHARED_EXTERNAL_ALLOWLIST.has(specifier) &&
          !isAllowedTestDependency
        ) {
          offenders.push(`${sourceKey(file)} imports ${specifier}`);
        } else if (resolvesInto(file, specifier, FACTORY)) {
          offenders.push(`${sourceKey(file)} imports ${specifier}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it("rejects production import cycles outside the reviewed legacy groups", () => {
    const components = stronglyConnectedComponents(localGraph());
    const expected = LEGACY_CYCLE_GROUPS.map((group) => [...group].sort().join(" -> ")).sort();
    const observed = components.map((component) => component.join(" -> ")).sort();
    const unexpected = observed.filter((component) => !expected.includes(component));
    const stale = expected.filter((component) => !observed.includes(component));
    expect(unexpected).toEqual([]);
    expect(stale, "remove resolved entries from the reviewed legacy cycle inventory").toEqual([]);
  });

  it("prevents known composition roots from growing past their reduction ceilings", () => {
    const offenders = Object.entries(COMPOSITION_LINE_CEILINGS).flatMap(([file, ceiling]) => {
      const lineCount = readFileSync(join(ROOT, file), "utf8").split("\n").length;
      return lineCount > ceiling ? [`${file}: ${lineCount} lines exceeds ${ceiling}`] : [];
    });
    expect(offenders).toEqual([]);
  });
});
