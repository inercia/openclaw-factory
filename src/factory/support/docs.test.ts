import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { PUBLIC_PACKAGE_ALLOWLIST } from "../../../scripts/package-files.mjs";
import {
  BOARD_PROMPT_PLACEHOLDERS,
  PLUGIN_PROMPT_PLACEHOLDERS,
} from "../../shared/prompt-context.ts";
import {
  DELIVERY_NUDGE_BASE_PLACEHOLDERS,
  DISCUSS_TICKET_PLACEHOLDERS,
  RESUME_TICKET_PLACEHOLDERS,
  START_TICKET_PLACEHOLDERS,
  UNBLOCK_TICKET_PLACEHOLDERS,
  VERIFICATION_BASE_PLACEHOLDERS,
  WAKE_UP_TICKET_PLACEHOLDERS,
} from "../../shared/prompts.ts";
import { assertTemplatePlaceholders } from "../../shared/template.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const read = (path: string): string => readFileSync(join(ROOT, path), "utf8");
const packageJson = JSON.parse(read("package.json")) as {
  description: string;
  files: string[];
  private: boolean;
  repository: { url: string };
  homepage: string;
  bugs: string;
  engines: { node: string; npm: string };
  packageManager: string;
};
const manifest = JSON.parse(read("openclaw.plugin.json")) as { description: string };
const shippedRoots = packageJson.files;

function packageIncludes(target: string): boolean {
  return shippedRoots.some((entry) => {
    const normalized = entry.replace(/\/$/, "");
    return target === normalized || target.startsWith(`${normalized}/`);
  });
}

function filesBelow(entry: string): string[] {
  const absolute = join(ROOT, entry);
  if (!existsSync(absolute)) return [];
  if (statSync(absolute).isFile()) return [entry];
  return readdirSync(absolute, { withFileTypes: true }).flatMap((child) => {
    const path = `${entry.replace(/\/$/, "")}/${child.name}`;
    return child.isDirectory() ? filesBelow(path) : [path];
  });
}

function linksIn(file: string): Array<{ raw: string; target: string }> {
  const text = read(file);
  return [...text.matchAll(/!?\]\(([^)]+)\)/g)].flatMap((match) => {
    const raw = match[1]!.trim().split(/\s+/)[0]!.replace(/^<|>$/g, "");
    const target = decodeURIComponent(raw.split("#")[0]!.split("?")[0]!);
    return target ? [{ raw, target }] : [];
  });
}

const allDocs = filesBelow("docs").filter((file) => file.endsWith(".md"));
const shippedMarkdown = shippedRoots.flatMap(filesBelow).filter((file) => file.endsWith(".md"));

function markdownProseLines(text: string): string[] {
  let fenced = false;
  return text.split("\n").filter((line) => {
    if (/^\s*```/.test(line)) {
      fenced = !fenced;
      return false;
    }
    return !fenced;
  });
}

function combinedOperatorGuide(): string {
  return [
    "docs/README.md",
    "README.md",
    "docs/reference/store-runtime.md",
    "docs/reference/security.md",
    "docs/reference/delivery-sessions.md",
  ].map(read).join("\n");
}

describe("documentation information architecture", () => {
  it("routes package readers by goal, audience and lifecycle", () => {
    const index = read("docs/README.md");
    for (const token of [
      "By goal",
      "Reference",
      "Publication surface",
    ]) expect(index).toContain(token);
    expect(read("docs/README.md").split("\n").length).toBeLessThan(100);
    for (const entryPoint of ["README.md", "CONTRIBUTING.md", "AGENTS.md"]) {
      expect(read(entryPoint), entryPoint).toContain("](docs/README.md)");
    }
    expect(packageJson.files).toContain("docs/README.md");
  });

  it("marks every documentation page with its lifecycle", () => {
    expect(allDocs.length).toBeGreaterThanOrEqual(5);
    expect(allDocs.length).toBeLessThan(10);
    for (const file of allDocs) {
      expect(read(file), file).toMatch(/\*\*Lifecycle: [^*]+\.\*\*/);
    }
  });

  it("normalizes documentation filenames and Markdown structure", () => {
    for (const file of allDocs) {
      const basename = file.slice(file.lastIndexOf("/") + 1);
      if (basename !== "README.md") {
        expect(basename, `${file} must use lowercase kebab-case`).toMatch(
          /^[a-z0-9]+(?:-[a-z0-9]+)*\.md$/,
        );
      }

      const prose = markdownProseLines(read(file));
      expect(prose.filter((line) => /^#\s+/.test(line)), `${file} H1 count`).toHaveLength(1);

      let previousHeading = 0;
      for (const line of prose) {
        const match = /^(#+)\s+/.exec(line);
        if (!match) continue;
        const depth = match[1]!.length;
        expect(depth, `${file}: heading ${line}`).toBeLessThanOrEqual(previousHeading + 1);
        previousHeading = depth;
      }
    }
  });

  it("labels Markdown fences and keeps active pages out of ticket history", () => {
    for (const file of allDocs) {
      const lines = read(file).split("\n");
      let fenced = false;
      for (const line of lines) {
        if (!/^\s*```/.test(line)) continue;
        if (!fenced) expect(line.trim(), `${file}: unlabeled code fence`).not.toBe("```");
        fenced = !fenced;
      }
      expect(fenced, `${file}: unclosed code fence`).toBe(false);
    }

    for (const file of allDocs) {
      const text = read(file);
      expect(text, `${file}: ticket-history identifier in active guidance`).not.toMatch(
        /\bob-[a-z0-9.-]+\b/i,
      );
      const prose = text.replace(/`[^`]*`/g, "");
      expect(prose, `${file}: dated implementation claim in active guidance`).not.toMatch(
        /\b20\d{2}-\d{2}-\d{2}\b/,
      );
    }
  });

  it("keeps one active owner per documented topic", () => {
    expect(readdirSync(join(ROOT, "docs"))).toEqual([
      "README.md",
      "architecture.md",
      "reference",
    ]);

    for (const file of [
      "docs/reference/delivery-sessions.md",
      "docs/reference/store-runtime.md",
      "docs/reference/security.md",
    ]) {
      expect(existsSync(join(ROOT, file)), file).toBe(true);
    }

    for (const obsolete of [
      "docs/OPERATOR-GUIDE.md",
      "docs/reference/DELIVERY-POLICY.md",
      "docs/reference/FACTORY-WRITE-SURFACE.md",
      "docs/reference/STORE-TRANSPORT.md",
    ]) expect(existsSync(join(ROOT, obsolete)), obsolete).toBe(false);
  });

  it("keeps active guidance and package metadata off removed forwarding paths", () => {
    const activeGuidance = [
      "AGENTS.md",
      "CONTRIBUTING.md",
      "README.md",
      "package.json",
      "scripts/package-files.mjs",
      ...allDocs,
    ];
    const removedForwardingPaths = [
      "docs/DELIVERY-POLICY.md",
      "docs/OPERATOR-GUIDE.md",
      "docs/factory-migration.md",
      "docs/memory-safety.md",
      "docs/TESTING.md",
      "docs/reference/DELIVERY-POLICY.md",
      "docs/reference/FACTORY-WRITE-SURFACE.md",
      "docs/reference/STORE-TRANSPORT.md",
    ];

    for (const file of activeGuidance) {
      const text = read(file);
      for (const stale of removedForwardingPaths) {
        expect(text, `${file} references removed forwarding path ${stale}`).not.toContain(stale);
      }
    }
  });

  it("keeps contribution, CI and maintenance ownership guidance explicit", () => {
    const contributing = read("CONTRIBUTING.md");
    for (const token of [
      "npx vitest run --config ./vitest.config.ts",
      "NODE_ENV=development npm run test:browser",
      "npm audit --omit=dev --audit-level=high",
      "origin/<base-ref>",
      "branch protection",
      "lower-case kebab-case",
      "generated `dist/`",
      "`UPSTREAM.json`",
      "`src/factory/support/layer-boundary.test.ts`",
    ]) expect(contributing, `contributor guidance is missing ${token}`).toContain(token);
    expect(contributing).toContain("Re-run from a clean checkout");
  });

  it("keeps host-specific paths out of guidance and fixtures", () => {
    const guidanceAndFixtures = [
      "AGENTS.md",
      ...allDocs,
      ...filesBelow("docs").filter((file) => file.endsWith(".json")),
      ...filesBelow("skills").filter((file) => file.endsWith(".md")),
      ...filesBelow("src")
        .filter((file) => file.endsWith(".test.ts") || file.includes("/fixtures/")),
    ];
    const forbiddenMarkers = [
      ["/home", "node"].join("/"),
      ["workspace", "programador"].join("-"),
      ["workspace", "escritor"].join("-"),
      ["c23c74228", "b6ed9f0"].join(""),
      ["beads", "planning"].join("-"),
      [".openclaw", "workspace"].join("/"),
      [".openclaw", "worktrees"].join("/"),
      [".openclaw", "backups"].join("/"),
    ];
    for (const file of guidanceAndFixtures) {
      const text = read(file);
      for (const marker of forbiddenMarkers) {
        expect(text, `${file} contains host-specific path marker ${marker}`).not.toContain(marker);
      }
    }
  });

  it("keeps current architecture focused on shipped code", () => {
    const architecture = read("docs/architecture.md");
    expect(architecture).toContain("code that ships today");
    expect(architecture).toContain("not part of the package");
    expect(architecture).not.toContain("sqlite-store.worker + kernel");
  });

  it("keeps the operator guide task-focused without contradicting the write surface", () => {
    const guide = combinedOperatorGuide();
    for (const token of [
      "plugins install",
      "plugins.allow",
      "factory.viewer.workspaces.list",
      "factory.viewer.snapshot.read",
      "bd -C",
      "skills list --agent",
      "plugins lint",
      "uninstall factory",
      "store.defaultRoot",
      "Automatic scheduling without a browser",
      "factory:scheduler",
      "fire: false",
      "writes.enabled",
    ]) expect(guide, `operator pages are missing ${token}`).toContain(token);
    expect(guide).not.toContain("This plugin has no write surface");
    expect(read("docs/README.md")).toContain("Reference");
  });

  it("keeps the operator prompt guide synchronized with the shared schemas", () => {
    const guide = read("docs/reference/delivery-sessions.md");
    const expectedNames = [
      ...PLUGIN_PROMPT_PLACEHOLDERS,
      ...BOARD_PROMPT_PLACEHOLDERS,
    ];
    const documentedNames = [...guide.matchAll(/`\{\{((?:plugin|board)\.[^}]+)\}\}`/g)]
      .map((match) => match[1]!)
      .filter((name, index, names) => names.indexOf(name) === index);

    expect(
      [...documentedNames].sort(),
      "documented prompt-safe paths",
    ).toEqual([...expectedNames].sort());
  });

  it("keeps prompt editor variable tables aligned with runtime contracts", () => {
    const guide = read("docs/reference/delivery-sessions.md");
    const expected = {
      startWork: START_TICKET_PLACEHOLDERS,
      unblock: UNBLOCK_TICKET_PLACEHOLDERS,
      resumeWork: RESUME_TICKET_PLACEHOLDERS,
      discuss: DISCUSS_TICKET_PLACEHOLDERS,
      deliveryNudge: DELIVERY_NUDGE_BASE_PLACEHOLDERS,
      wakeUp: WAKE_UP_TICKET_PLACEHOLDERS,
      verification: VERIFICATION_BASE_PLACEHOLDERS,
      action: START_TICKET_PLACEHOLDERS,
    } as const;

    for (const [kind, variables] of Object.entries(expected)) {
      const row = guide.match(new RegExp("^\\| `" + kind + "` \\| ([^|]+) \\|$", "m"));
      expect(row, `missing variable table row for ${kind}`).not.toBeNull();
      const documented = [...row![1]!.matchAll(/`([^`]+)`/g)].map((match) => match[1]!);
      expect(documented, `${kind} top-level prompt variables`).toEqual([...variables]);
    }
  });

  it("keeps documented Handlebars examples executable by the shared parser", () => {
    const guide = read("docs/reference/delivery-sessions.md");
    const allowed: Readonly<Record<string, readonly string[]>> = {
      startWork: [...START_TICKET_PLACEHOLDERS, ...BOARD_PROMPT_PLACEHOLDERS, ...PLUGIN_PROMPT_PLACEHOLDERS],
      unblock: [...UNBLOCK_TICKET_PLACEHOLDERS, ...BOARD_PROMPT_PLACEHOLDERS, ...PLUGIN_PROMPT_PLACEHOLDERS],
      resumeWork: [...RESUME_TICKET_PLACEHOLDERS, ...BOARD_PROMPT_PLACEHOLDERS, ...PLUGIN_PROMPT_PLACEHOLDERS],
      discuss: [...DISCUSS_TICKET_PLACEHOLDERS, ...BOARD_PROMPT_PLACEHOLDERS, ...PLUGIN_PROMPT_PLACEHOLDERS],
      deliveryNudge: [...DELIVERY_NUDGE_BASE_PLACEHOLDERS, ...BOARD_PROMPT_PLACEHOLDERS, ...PLUGIN_PROMPT_PLACEHOLDERS],
      wakeUp: [...WAKE_UP_TICKET_PLACEHOLDERS, ...BOARD_PROMPT_PLACEHOLDERS, ...PLUGIN_PROMPT_PLACEHOLDERS],
      verification: [...VERIFICATION_BASE_PLACEHOLDERS, ...BOARD_PROMPT_PLACEHOLDERS, ...PLUGIN_PROMPT_PLACEHOLDERS],
      action: [...START_TICKET_PLACEHOLDERS, ...BOARD_PROMPT_PLACEHOLDERS, ...PLUGIN_PROMPT_PLACEHOLDERS],
    };
    const examples = [...guide.matchAll(
      /<!-- prompt-example:([^ ]+) -->\s*```handlebars\n([\s\S]*?)```/g,
    )];
    expect(examples.length).toBeGreaterThanOrEqual(6);
    for (const match of examples) {
      const kind = match[1]!;
      expect(allowed[kind], `unknown documented example kind ${kind}`).toBeDefined();
      expect(() => assertTemplatePlaceholders(match[2]!, allowed[kind]!)).not.toThrow();
    }
    const settingsSource = read("browser/lib/factory/prompt-settings-help.ts");
    const settingsExamplesSource = settingsSource.match(
      /export const PROMPT_SYNTAX_EXAMPLES = \[([\s\S]*?)\] as const;/,
    );
    expect(settingsExamplesSource, "Settings syntax examples declaration").not.toBeNull();
    const settingsExamples = [...settingsExamplesSource![1]!.matchAll(/(['"])(.*?)\1/g)]
      .map((match) => match[2]!);
    const settingsBlock = guide.match(
      /The same compact examples shown by Settings are:[\s\S]*?```handlebars\n([\s\S]*?)```/,
    );
    expect(settingsBlock, "operator copy of Settings syntax examples").not.toBeNull();
    const documentedSettingsExamples = settingsBlock![1]!.trim().split("\n");
    expect(documentedSettingsExamples).toEqual(settingsExamples);
  });

  it("documents both root layouts, metadata ownership and managed worktrees", () => {
    const guide = combinedOperatorGuide();
    for (const token of [
      "Store root",
      "Repository checkout",
      "<root>/.beads",
      "bd init --prefix ops --non-interactive --skip-agents --skip-hooks",
      "workspaces: {",
      "store.discovery",
      "custom.openclaw.store.schemaVersion",
      "metadata.openclawFactory.board.icon",
      "factory.workdir",
      "Values are not copied between them",
      "cut from the correct repository",
    ]) expect(guide, `operator pages are missing ${token}`).toContain(token);
  });

  it("documents the delivery contract", () => {
    const delivery = read("docs/reference/delivery-sessions.md");
    for (const token of [
      "custom.delivery.schema_version",
      "custom.delivery.revision",
      "openclawDelivery",
      "repository.id",
      "permission to merge",
      "custom.delivery.integration.execution",
      "Recover implemented-but-unmerged work",
    ]) expect(delivery).toContain(token);
  });

  it("documents non-overlapping OpenClaw and Factory PR monitoring", () => {
    const delivery = read("docs/reference/delivery-sessions.md");
    for (const token of [
      "OpenClaw and Factory PR monitoring",
      "Auto-fix CI & address comments",
      "Auto-merge when ready",
      "Auto-archive on merge or close",
      "Factory-managed PRs must not also enable",
      "Bounded provider observation",
      "GitHub observation and correction (shipped)",
    ]) expect(delivery, `delivery guidance is missing ${token}`).toContain(token);
    for (const stale of [
      "Factory does not read reviews, threads or checks",
      "Target: GitHub observation and correction",
      "GitHub feedback never reaches Factory",
    ]) expect(delivery, stale).not.toContain(stale);
  });

  it("documents source-separated review identity and override limits", () => {
    const guidance = [
      read("docs/reference/delivery-sessions.md"),
      read("skills/factory/SKILL.md"),
      read("skills/factory/references/delivery-close.md"),
    ].join("\n");
    for (const token of [
      "openclaw-reviewer:<agent-id>:<session-key>",
      "isolated",
      "openclaw-operator:<profileId>",
      "agentReview",
      "humanReview",
      "human `FAILED`",
      "override",
      "current-SHA",
      "new commit starts",
    ]) expect(guidance, `delivery guidance is missing ${token}`).toContain(token);
    for (const stale of [
      "a different agent identity is required",
      "operator-shaped comment is a human decision",
      "the UI comment is an authenticated human decision",
      "one generic latest REVIEW",
    ]) expect(guidance, stale).not.toContain(stale);
  });

  it("documents the exact operator approve, reject and override walkthrough", () => {
    const guide = read("docs/reference/security.md");
    for (const token of [
      "Approve revision",
      "Reject revision",
      "Approve anyway",
      "override rationale",
      "retained primary prompt",
      "review gating only",
      "duplicate REVIEW comments",
      "new commit makes all previous agent and human decisions",
    ]) expect(guide, `operator walkthrough is missing ${token}`).toContain(token);

    for (const file of ["docs/reference/delivery-sessions.md"]) {
      const text = read(file);
      expect(text, file).toContain("factory.write.delivery.review");
      expect(text, file).toContain("retained primary");
      expect(text, file).toContain("idempotency key");
      expect(text, file).toContain("override");
    }
  });

  it("never assigns inline integration to the primary session", () => {
    const guidance = [
      ...shippedMarkdown,
      "browser/lib/workboard/delivery-lifecycle.ts",
      "browser/pages/workboard/ticket/card-actions-controller.ts",
      "src/factory/delivery/delivery-integration.ts",
      "src/factory/delivery/workflow-guidance.ts",
      "src/shared/delivery-policy.ts",
    ].map(read).join("\n");
    for (const stale of [
      "Inline handoff integrates in the primary session",
      "inline keeps integration in the primary session",
      "integration belongs to the retained primary session",
      "the primary session integrates",
      "return integration work to the retained primary session",
    ]) expect(guidance, stale).not.toContain(stale);
  });

  it("ships the reviewed public docs set and resolves every relative link", () => {
    expect(packageJson.files).toEqual(PUBLIC_PACKAGE_ALLOWLIST);
    expect(packageJson.files).not.toContain("docs");
    expect(packageJson.files.some((entry) => /docs\/(archive|decisions|guides|runbooks|upstream)\//.test(entry))).toBe(false);
    for (const file of allDocs) expect(existsSync(join(ROOT, file)), file).toBe(true);
    for (const file of shippedMarkdown) {
      const base = dirname(join(ROOT, file));
      for (const { raw, target } of linksIn(file)) {
        if (/^[a-z]+:/i.test(raw) || raw.startsWith("#")) continue;
        const absolute = resolve(base, target);
        expect(existsSync(absolute), `${file} links to missing ${raw}`).toBe(true);
        const packagedTarget = relative(ROOT, absolute).replaceAll("\\", "/");
        expect(packageIncludes(packagedTarget), `${file} links to unshipped ${raw}`).toBe(true);
      }
    }
  });

  it("names the supported scale and operator approval gate", () => {
    const readme = read("README.md");
    expect(readme).toContain("5,000 issues");
    expect(readme).toContain("operator.read");
    expect(readme).toContain("back up the Dolt database");
    expect(readme).toContain("factory.viewer.");
  });

  it("keeps public package and plugin metadata complete and current", () => {
    expect(packageJson.private).toBe(true);
    expect(packageJson.description).toContain("optional writes");
    expect(manifest.description).toBe(
      "Guarded Factory work board with sessions, delivery tracking and optional writes for the native bd CLI.",
    );
    expect(packageJson.repository.url).toBe(
      "git+https://github.com/inercia/openclaw-factory.git",
    );
    expect(packageJson.homepage).toBe(
      "https://github.com/inercia/openclaw-factory#readme",
    );
    expect(packageJson.bugs).toBe("https://github.com/inercia/openclaw-factory/issues");
    expect(packageJson.engines.node).toMatch(/24\.16\.0/);
    expect(packageJson.engines.npm).toMatch(/^>=12/);
    expect(packageJson.packageManager).toMatch(/^npm@12\.2\./);
    for (const file of ["CONTRIBUTING.md", "SECURITY.md"]) {
      expect(packageJson.files).toContain(file);
      expect(read("README.md")).toContain(`](${file})`);
    }
  });
});
