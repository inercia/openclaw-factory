import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

function readJson(path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(join(ROOT, path), "utf8")) as Record<string, unknown>;
}

const SKILL_DIR = join(ROOT, "skills", "factory");
const SKILL_PATH = join(SKILL_DIR, "SKILL.md");

function listSkillFiles(dir = SKILL_DIR): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...listSkillFiles(full));
    else if (entry.isFile()) files.push(full);
  }
  return files.sort();
}

const files = listSkillFiles();
const entry = readFileSync(SKILL_PATH, "utf8");
const references = files.filter((file) => file !== SKILL_PATH);
// Content rules may live in the entry file or in a reference it points at.
const skill = files.map((file) => readFileSync(file, "utf8")).join("\n\n");
const prose = skill.replace(/\s+/g, " ").toLowerCase();
const frontmatter = entry.split("---")[1] ?? "";

describe("shipped Factory skill", () => {
  it("is declared by the manifest and packaged", () => {
    const manifest = readJson("openclaw.plugin.json");
    expect(manifest.skills).toEqual(["./skills"]);
    expect(existsSync(SKILL_PATH)).toBe(true);

    const pkg = readJson("package.json");
    expect(pkg.files).toContain("skills/factory/SKILL.md");
    expect(pkg.files).toContain("skills/factory/references");
    expect(pkg.files).toContain("openclaw.plugin.json");

    // Factory is the only shipped or repository workflow skill.
    expect(readdirSync(join(ROOT, "skills"))).toEqual(["factory"]);
    expect(existsSync(join(ROOT, "agent-skills"))).toBe(false);
  });

  it("keeps the entry file compact and points at every shipped reference", () => {
    expect(references.length).toBeGreaterThan(0);
    expect(entry.length).toBeLessThan(8 * 1024);
    for (const file of references) {
      const name = relative(SKILL_DIR, file).split(sep).join("/");
      expect(entry, `SKILL.md must point at ${name}`).toContain(`{baseDir}/${name}`);
    }
  });

  it("tells an agent when to record a working directory", () => {
    expect(skill).toContain("--set-metadata factory.workdir=/absolute/path");
    expect(prose).toContain("absolute path");
    expect(prose).toContain("never invent a path");
    expect(prose).toContain("leave it unset for coordination work");
  });

  it("requires managed intent for repository-changing work", () => {
    expect(skill).toContain('--metadata \'{"worktreeMode":"managed"}\'');
    expect(skill).toContain("--set-metadata worktreeMode=managed");
    expect(skill).toContain("worktreeBaseRef");
    expect(skill).toContain("worktreeName");
    expect(prose).toContain("read-only investigations");
    expect(prose).toContain("session creation provisions the checkout");
    expect(prose).toContain("worktree: true` must also pass `cwd=");
    expect(prose).toContain("reporoot` is that repository");
  });

  it("requires complete ownership and metadata at ticket creation", () => {
    expect(skill).toContain('--assignee <agent-id>');
    expect(prose).toContain("--assignee <stable-gateway-agent-id>");
    expect(prose).toContain("instead of creating it unassigned");
    expect(prose).toContain('factory.integration=none');
    expect(prose).toContain("verify the stored assignee");
    expect(prose).toContain("default `worktreemode` to `managed`");
    expect(prose).toContain("ownership or the repository is ambiguous, stop and ask before creation");
  });

  it("files non-code work for no-checkout scheduling", () => {
    expect(prose).toContain("factory.integration=none");
    expect(prose).toContain("omit `factory.repo`");
    expect(prose).toContain("do not set `worktreemode=managed`");
    expect(prose).toContain("no-checkout");
    expect(prose).toContain("agent default");
    expect(prose).toContain("plain `factory.workdir`");
    expect(prose).toContain("sessions.worktree=auto|required");
    expect(prose).not.toContain("legacy metadata `factory.workdir`");
  });

  it("keeps active no-checkout work out of repository edits and reclassification", () => {
    expect(prose).toContain("never edit files from the no-checkout session");
    expect(prose).toContain("progress: blocked:");
    expect(prose).toContain("separate code ticket");
    expect(prose).toContain("open unlinked ticket");
    expect(prose).toContain("do not enter `in_review` or `ready_to_integrate`");
  });

  it("keeps legacy worktree paths compatibility-only", () => {
    expect(prose).toContain("recording a path never provisions one");
    expect(prose).toContain("compatibility-only migration data");
    expect(prose).toContain("must not set, copy, delete, overwrite or reinterpret these fields");
    expect(prose).toContain("do not run `git worktree add`");
    expect(prose).toContain("managed checkout identity lives with the session, not in ticket metadata");
    expect(prose).not.toContain("--set-metadata worktree=");
    expect(prose).not.toContain("--set-metadata worktreebranch=");
  });

  it("uses only metadata flags the installed bd exposes", () => {
    expect(skill).toContain("--metadata '{\"factory.workdir\":\"/absolute/path\"}'");
    expect(prose).toContain("`bd create` accepts `--metadata <json-or-@file>` and has no `--set-metadata`");
    expect(skill).toContain("bd -C <root> show <ticket-id> --json");
  });

  it("gates on the bd binary without granting tools", () => {
    expect(frontmatter).toContain("name: factory");
    expect(frontmatter).toMatch(/description: .{20,}/);
    expect(frontmatter).toContain('"requires":{"bins":["bd"]}');
    expect(frontmatter).not.toContain("allowed-tools");
    expect(skill).toContain("grants no");
  });

  it("documents the verified workflow", () => {
    for (const token of [
      '(cd -P -- "$factory_root" && bd where --json && bd context --json)',
      "context --json",
      "project_id",
      "metadata.openclawFactory",
      "parent-child",
      "ready --parent",
      "blocked --json",
      "--if-assignee",
      "--if-status",
      "dep add",
      "--status closed",
      "history <ticket-id>",
    ]) {
      expect(skill, `missing ${token}`).toContain(token);
    }
    expect(prose).toContain("in-root result");
    expect(prose).toContain("untrusted");
  });

  it("requires comment-based delivery records", () => {
    expect(skill).not.toContain("npm run delivery:evidence");
    expect(skill).toContain("PROGRESS: CHECK:");
    expect(skill).toContain("PROGRESS: REVIEW:");
    expect(skill).toContain("PROGRESS: DELIVERY:");
    expect(skill.replace(/\s+/g, " ")).toContain(
      "Never write or repair `metadata.openclawDelivery`",
    );
    expect(prose).toContain("never write or repair");
  });

  it("covers every access mode and forbids copies", () => {
    expect(prose).toContain("unsandboxed agent");
    expect(prose).toContain("sandboxed agent with the store bind");
    expect(prose).toContain("/beads");
    expect(prose).toContain("remote ssh/openshell/crabbox sandbox");
    expect(prose).toContain("do not copy the store");
    expect(prose).toContain("store is not reachable");
  });

  it("never instructs a destructive or redirected command", () => {
    const forbidden = new Set(["init", "delete", "purge", "prune"]);
    const commands = skill
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.startsWith("bd ") || line.includes(" bd "));

    for (const line of commands) {
      const tokens = line.replace(/^.*?\bbd\b/, "bd").split(/\s+/);
      const subcommand = tokens.find(
        (token) => !token.startsWith("-") && token !== "bd" && token !== "-C" && !token.startsWith("<"),
      );
      if (subcommand) {
        expect(forbidden.has(subcommand), `${line} uses bd ${subcommand}`).toBe(false);
      }
      expect(line).not.toMatch(/BEADS_DIR=|--global|--database|--db\b/);
      expect(line).not.toContain("config set");
    }
  });
});

describe("progress reporting instructions", () => {
  it("tells agents how to report progress with the marked comment", () => {
    expect(skill).toContain("PROGRESS: TEXT:");
    expect(skill).toContain("bd -C <root> comment");
    expect(skill).toMatch(/one terse comment|one-line/i);
  });
});
