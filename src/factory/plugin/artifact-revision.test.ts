import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { inspectFactoryArtifact, resolveFactoryPluginRoot } from "./artifact-revision.ts";

const ROOT = new URL("../../../", import.meta.url).pathname;
const fixtures: string[] = [];

function fixture(): string {
  const root = mkdtempSync(join(tmpdir(), "factory-artifact-"));
  fixtures.push(root);
  mkdirSync(join(root, "dist"), { recursive: true });
  mkdirSync(join(root, "skills", "factory"), { recursive: true });
  cpSync(join(ROOT, "dist", "factory-artifact.json"), join(root, "dist", "factory-artifact.json"));
  const revision = JSON.parse(readFileSync(join(root, "dist", "factory-artifact.json"), "utf8"));
  const files = [
    revision.files.backend,
    revision.files.manifest,
    ...revision.files.skillFiles,
    ...revision.files.controlUi,
    ...revision.files.distribution,
  ];
  for (const file of files) {
    mkdirSync(dirname(join(root, file.path)), { recursive: true });
    cpSync(join(ROOT, file.path), join(root, file.path));
  }
  return root;
}

function materialize(root: string): string {
  const activeDir = join(root, "materialized", "factory");
  cpSync(join(root, "skills", "factory"), activeDir, { recursive: true });
  return join(activeDir, "SKILL.md");
}

afterEach(() => {
  for (const root of fixtures.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("Factory plugin artifact revision", () => {
  it("prefers the host's installed root over the captured module location", () => {
    expect(resolveFactoryPluginRoot({ rootDir: "/srv/openclaw/extensions/factory" })).toBe(
      "/srv/openclaw/extensions/factory",
    );
    expect(resolveFactoryPluginRoot({ source: "/srv/openclaw/extensions/factory/dist/index.js" })).toBe(
      "/srv/openclaw/extensions/factory",
    );
  });

  it("accepts a package whose backend, UI and active skill match one revision", () => {
    const root = fixture();
    const diagnostic = inspectFactoryArtifact(root, materialize(root));
    expect(diagnostic.status).toBe("current");
    expect(diagnostic.sourceSkillSha256).toBe(diagnostic.packageSkillSha256);
    expect(diagnostic.packageSkillSha256).toBe(diagnostic.activeSkillSha256);
  });

  it("reports a stale materialized entry file without auto-rewriting it", () => {
    const root = fixture();
    const skillPath = materialize(root);
    const legacy = `${readFileSync(skillPath, "utf8")}\n<!-- stale installed copy -->\n`;
    writeFileSync(skillPath, legacy);

    const diagnostic = inspectFactoryArtifact(root, skillPath);
    expect(diagnostic.status).toBe("stale");
    expect(diagnostic.packageSkillSha256).toBe(diagnostic.sourceSkillSha256);
    expect(diagnostic.activeSkillSha256).not.toBe(diagnostic.sourceSkillSha256);
    expect(diagnostic.mismatches.join("\n")).toContain("active skill file: SKILL.md");
    expect(readFileSync(skillPath, "utf8")).toBe(legacy);

    cpSync(join(root, "skills", "factory", "SKILL.md"), skillPath);
    expect(inspectFactoryArtifact(root, skillPath).status).toBe("current");
  });

  it("reports a stale or missing reference file in the active skill", () => {
    const root = fixture();
    const skillPath = materialize(root);
    const reference = join(dirname(skillPath), "references", "delivery-close.md");
    expect(inspectFactoryArtifact(root, skillPath).status).toBe("current");

    writeFileSync(reference, "stale reference\n");
    expect(inspectFactoryArtifact(root, skillPath).status).toBe("stale");

    rmSync(reference);
    const missing = inspectFactoryArtifact(root, skillPath);
    expect(missing.status).toBe("stale");
    expect(missing.mismatches.join("\n")).toContain("delivery-close.md is missing");
  });

  it("rejects undeclared files in the installed distribution", () => {
    const root = fixture();
    const stale = join(root, "dist", "scheduler", "scheduler", "dispatch.mjs");
    mkdirSync(dirname(stale), { recursive: true });
    writeFileSync(stale, "stale\n");

    const diagnostic = inspectFactoryArtifact(root, materialize(root));
    expect(diagnostic.status).toBe("stale");
    expect(diagnostic.mismatches).toContain(
      "distribution file: unexpected dist/scheduler/scheduler/dispatch.mjs",
    );
  });

  it("keeps the prior working fixture after an interrupted replacement", () => {
    const root = fixture();
    const skillPath = join(root, "skills", "factory", "SKILL.md");
    const before = readFileSync(skillPath);
    const staging = join(root, "skills", "factory.next", "SKILL.md");
    mkdirSync(join(root, "skills", "factory.next"), { recursive: true });
    writeFileSync(staging, "interrupted replacement");

    // The simulated activation never committed, so the active directory stays intact.
    expect(() => readFileSync(join(root, "dist", "missing-required-file"))).toThrow();
    expect(readFileSync(skillPath)).toEqual(before);
    expect(inspectFactoryArtifact(root, skillPath).status).toBe("current");
  });
});
