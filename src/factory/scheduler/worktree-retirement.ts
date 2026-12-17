import { execFile } from "node:child_process";
import { promisify } from "node:util";

import type { WorktreeRetirementAssistance } from "../../shared/scheduler-ranking.ts";
import type { ManagedWorktreeInventoryEntry } from "../../shared/worktree-retirement.ts";

export type { ManagedWorktreeInventoryEntry } from "../../shared/worktree-retirement.ts";

const execFileAsync = promisify(execFile);
const COMMAND_TIMEOUT_MS = 10_000;

export interface WorktreeRetirementInput {
  readonly root: string;
  readonly worktree: ManagedWorktreeInventoryEntry;
  readonly targetRef: string;
}

export type GitRetirementRunner = (args: readonly string[], cwd: string) => Promise<string>;

const defaultGit: GitRetirementRunner = async (args, cwd) => {
  const { stdout } = await execFileAsync("git", [...args], {
    cwd,
    timeout: COMMAND_TIMEOUT_MS,
    maxBuffer: 1024 * 1024,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });
  return stdout.trim();
};

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

/**
 * Reports only whether a removed snapshot is demonstrably redundant. The
 * command is returned as operator guidance and is never executed here.
 */
export async function inspectWorktreeRetirement(
  input: WorktreeRetirementInput,
  git: GitRetirementRunner = defaultGit,
): Promise<WorktreeRetirementAssistance> {
  const entry = input.worktree;
  const common = {
    snapshotId: entry.id,
    ...(entry.snapshotRef ? { snapshotRef: entry.snapshotRef } : {}),
    ...(entry.removedAt !== undefined ? { removedAt: entry.removedAt } : {}),
    retainedRef: input.targetRef,
  };
  if (entry.removedAt === undefined || !entry.snapshotRef) {
    return { ...common, redundant: false, reason: "the reservation is not a removed snapshot" };
  }
  try {
    const snapshotOid = await git(["rev-parse", "--verify", `${entry.snapshotRef}^{commit}`], input.root);
    const ancestry = (await git(["rev-list", "--parents", "-n", "1", snapshotOid], input.root)).split(/\s+/);
    if (ancestry.length !== 2) {
      return {
        ...common,
        redundant: false,
        snapshotOid,
        reason: "the snapshot does not have exactly one parent",
      };
    }
    const parentOid = ancestry[1]!;
    const snapshotTree = await git(["rev-parse", "--verify", `${snapshotOid}^{tree}`], input.root);
    const parentTree = await git(["rev-parse", "--verify", `${parentOid}^{tree}`], input.root);
    if (snapshotTree !== parentTree) {
      return {
        ...common,
        redundant: false,
        snapshotOid,
        reason: "the snapshot changes its parent tree",
      };
    }
    let retainedOid: string;
    try {
      await git(["merge-base", "--is-ancestor", parentOid, input.targetRef], input.root);
      retainedOid = await git(["rev-parse", "--verify", input.targetRef], input.root);
    } catch {
      return {
        ...common,
        redundant: false,
        snapshotOid,
        reason: `the snapshot parent is not an ancestor of ${input.targetRef}`,
      };
    }
    const command = [
      "openclaw",
      "worktrees",
      "retire-snapshot",
      entry.id,
      "--expected-ref",
      entry.snapshotRef,
      "--expected-oid",
      snapshotOid,
      "--removed-at",
      String(entry.removedAt),
      "--retained-ref",
      input.targetRef,
      "--retained-oid",
      retainedOid,
    ].map(shellQuote).join(" ");
    return {
      ...common,
      redundant: true,
      snapshotOid,
      retainedOid,
      command,
      reason: "the snapshot is tree-identical to its parent and that parent is retained by the target ref",
    };
  } catch (error) {
    return {
      ...common,
      redundant: false,
      reason: error instanceof Error ? error.message : "the snapshot could not be inspected",
    };
  }
}

/** Read the same JSON inventory exposed by the OpenClaw CLI. */
export async function readManagedWorktreeInventory(
  command = "openclaw",
): Promise<ManagedWorktreeInventoryEntry[]> {
  const { stdout } = await execFileAsync(command, ["worktrees", "list", "--json"], {
    timeout: COMMAND_TIMEOUT_MS,
    maxBuffer: 8 * 1024 * 1024,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });
  const parsed = JSON.parse(stdout) as { worktrees?: unknown };
  if (!Array.isArray(parsed.worktrees)) throw new Error("worktree inventory is not readable");
  return parsed.worktrees.flatMap((value) => {
    if (typeof value !== "object" || value === null) return [];
    const row = value as Record<string, unknown>;
    if (typeof row.id !== "string" || typeof row.name !== "string" ||
        typeof row.repoRoot !== "string" || typeof row.branch !== "string" ||
        typeof row.ownerKind !== "string") return [];
    return [{
      id: row.id,
      name: row.name,
      repoRoot: row.repoRoot,
      branch: row.branch,
      ownerKind: row.ownerKind,
      ...(typeof row.ownerId === "string" ? { ownerId: row.ownerId } : {}),
      ...(typeof row.baseRef === "string" ? { baseRef: row.baseRef } : {}),
      ...(typeof row.snapshotRef === "string" ? { snapshotRef: row.snapshotRef } : {}),
      ...(typeof row.removedAt === "number" ? { removedAt: row.removedAt } : {}),
    }];
  });
}
