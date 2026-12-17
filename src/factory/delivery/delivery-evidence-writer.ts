/** Git inspection for comment-based delivery readiness. */

import { execFile } from "node:child_process";
import { realpathSync } from "node:fs";
import { promisify } from "node:util";

import { normalizeRepositoryIdentity } from "./delivery-integration-host.ts";
import { hasSourceDirtyStatus, sourceDirtyStatusLines } from "./git-status.ts";
import { publishedHeadCovers } from "./published-head-coverage.ts";

const execFileAsync = promisify(execFile);
const TIMEOUT_MS = 30_000;

export type DeliveryEvidenceCommandRunner = (
  command: string,
  args: readonly string[],
  cwd: string,
) => Promise<string>;

const defaultRunner: DeliveryEvidenceCommandRunner = async (command, args, cwd) => {
  const { stdout } = await execFileAsync(command, [...args], {
    cwd,
    timeout: TIMEOUT_MS,
    maxBuffer: 4 * 1024 * 1024,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });
  return stdout.trim();
};

export interface DeliveryEvidenceInspection {
  readonly repositoryId: string;
  readonly repositoryRoot: string;
  readonly sourceSha: string;
  readonly sourceBranch: string;
  readonly worktreePath: string;
  readonly targetBranch: string;
  readonly targetSha: string;
  /** Commits the source has that the target tip does not. Zero means nothing to integrate. */
  readonly commitsAhead?: number;
  readonly worktreeClean: boolean;
  /** Host-verified items that a no-integration closure would lose. */
  readonly lostItems?: readonly string[];
}

/** One worktree of the ticket repository, as the operator recovery list sees it. */
export interface DeliveryWorktreeCandidate {
  readonly path: string;
  readonly branch: string;
  readonly headSha: string;
  readonly dirty: boolean;
}

export interface DeliveryEvidenceHost {
  inspect(input: {
    readonly repositoryRoot: string;
    readonly worktreePath: string;
    readonly targetBranch: string;
    /** Branch the session link recorded; a mismatch means the checkout was replaced. */
    readonly expectedSourceBranch?: string;
  }): Promise<DeliveryEvidenceInspection>;
  /** Resolve a comment-supplied revision in the verified ticket repository. */
  resolveCommit?(input: {
    readonly repositoryRoot: string;
    readonly revision: string;
  }): Promise<string>;
  /** Proves an observed publication head contains only permitted broker additions. */
  publishedHeadCovers?(input: {
    readonly repositoryRoot: string;
    readonly reviewedSha: string;
    readonly publishedSha: string;
    readonly requestId: string;
  }): Promise<boolean>;
  /**
   * Lists this repository's registered worktrees. Suggestions only: the caller
   * must still select one explicitly and re-verify it before integrating.
   */
  listWorktrees?(input: {
    readonly repositoryRoot: string;
  }): Promise<readonly DeliveryWorktreeCandidate[]>;
}

function canonicalPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    throw new Error("The recorded repository or worktree path is unavailable");
  }
}

async function git(run: DeliveryEvidenceCommandRunner, cwd: string, args: readonly string[]) {
  return run("git", args, cwd);
}

async function commonDir(run: DeliveryEvidenceCommandRunner, cwd: string): Promise<string> {
  const value = await git(run, cwd, ["rev-parse", "--git-common-dir"]);
  return canonicalPath(value.startsWith("/") ? value : `${cwd}/${value}`);
}

export class GitDeliveryEvidenceHost implements DeliveryEvidenceHost {
  constructor(private readonly run: DeliveryEvidenceCommandRunner = defaultRunner) {}

  publishedHeadCovers(input: {
    readonly repositoryRoot: string;
    readonly reviewedSha: string;
    readonly publishedSha: string;
    readonly requestId: string;
  }): Promise<boolean> {
    return publishedHeadCovers(this.run, input);
  }

  async resolveCommit(input: {
    readonly repositoryRoot: string;
    readonly revision: string;
  }): Promise<string> {
    if (!/^[0-9a-f]{7,40}$/i.test(input.revision)) {
      throw new Error("The delivery record revision is invalid");
    }
    const repositoryRoot = canonicalPath(input.repositoryRoot);
    return git(this.run, repositoryRoot, ["rev-parse", "--verify", `${input.revision}^{commit}`]);
  }

  async listWorktrees(input: {
    readonly repositoryRoot: string;
  }): Promise<readonly DeliveryWorktreeCandidate[]> {
    const repositoryRoot = canonicalPath(input.repositoryRoot);
    const listing = await git(this.run, repositoryRoot, ["worktree", "list", "--porcelain"]);
    const candidates: DeliveryWorktreeCandidate[] = [];
    for (const block of listing.split(/\n\s*\n/)) {
      const lines = block.split("\n").map((line) => line.trim()).filter(Boolean);
      const path = lines.find((line) => line.startsWith("worktree "))?.slice("worktree ".length);
      const headSha = lines.find((line) => line.startsWith("HEAD "))?.slice("HEAD ".length);
      const branchRef = lines.find((line) => line.startsWith("branch "))?.slice("branch ".length);
      if (!path || !headSha || !branchRef) continue;
      if (!branchRef.startsWith("refs/heads/")) continue;
      if (lines.includes("bare") || lines.includes("detached")) continue;
      let worktreePath: string;
      try {
        worktreePath = canonicalPath(path);
      } catch {
        continue;
      }
      // A failure to read status is reported as dirty: never suggest a source
      // whose cleanliness could not be proven.
      let dirty = true;
      try {
        const status = await git(this.run, worktreePath, ["status", "--porcelain=v1", "--untracked-files=all"]);
        dirty = hasSourceDirtyStatus(status);
      } catch {
        dirty = true;
      }
      candidates.push({
        path: worktreePath,
        branch: branchRef.slice("refs/heads/".length),
        headSha,
        dirty,
      });
    }
    return candidates;
  }

  async inspect(input: {
    readonly repositoryRoot: string;
    readonly worktreePath: string;
    readonly targetBranch: string;
    readonly expectedSourceBranch?: string;
  }): Promise<DeliveryEvidenceInspection> {
    const repositoryRoot = canonicalPath(input.repositoryRoot);
    const worktreePath = canonicalPath(input.worktreePath);
    const repositoryTop = canonicalPath(await git(this.run, repositoryRoot, ["rev-parse", "--show-toplevel"]));
    const worktreeTop = canonicalPath(await git(this.run, worktreePath, ["rev-parse", "--show-toplevel"]));
    if (repositoryTop !== repositoryRoot) throw new Error("The ticket repository is not its Git top level");
    if (worktreeTop !== worktreePath) throw new Error("The source path is not a Git worktree top level");
    if (await commonDir(this.run, repositoryRoot) !== await commonDir(this.run, worktreePath)) {
      throw new Error("The source worktree belongs to another repository");
    }
    const repositoryRemote = normalizeRepositoryIdentity(
      await git(this.run, repositoryRoot, ["remote", "get-url", "origin"]),
    );
    const worktreeRemote = normalizeRepositoryIdentity(
      await git(this.run, worktreePath, ["remote", "get-url", "origin"]),
    );
    if (!repositoryRemote || repositoryRemote !== worktreeRemote) {
      throw new Error("The source and primary checkout repository identities do not match");
    }
    const sourceBranch = await git(this.run, worktreePath, ["rev-parse", "--abbrev-ref", "HEAD"]);
    if (!sourceBranch || sourceBranch === "HEAD") throw new Error("The source worktree has no named branch");
    if (input.expectedSourceBranch && sourceBranch !== input.expectedSourceBranch) {
      throw new Error(
        `The source worktree branch "${sourceBranch}" does not match the session branch "${input.expectedSourceBranch}"`,
      );
    }
    const targetCheckedOut = await git(this.run, repositoryRoot, ["rev-parse", "--abbrev-ref", "HEAD"]);
    if (targetCheckedOut !== input.targetBranch) {
      throw new Error("The primary repository must check out the configured target branch");
    }
    const sourceSha = await git(this.run, worktreePath, ["rev-parse", "HEAD"]);
    const targetSha = await git(this.run, repositoryRoot, ["rev-parse", input.targetBranch]);
    const dirtyFiles = await git(this.run, worktreePath, ["status", "--porcelain=v1", "--untracked-files=all"]);
    const commits = (await git(this.run, worktreePath, [
      "rev-list", "--oneline", `${targetSha}..${sourceSha}`,
    ])).split("\n").filter(Boolean);
    const rootDirty = await git(this.run, repositoryRoot, ["status", "--porcelain=v1", "--untracked-files=all"]);
    const lostItems = [
      ...commits.map((entry) => `commit ${entry}`),
      ...sourceDirtyStatusLines(dirtyFiles).map((entry) => `file ${entry}`),
      ...rootDirty.split("\n").filter(Boolean).map((entry) => `target checkout file ${entry}`),
    ];
    return {
      repositoryId: repositoryRemote,
      repositoryRoot,
      sourceSha,
      sourceBranch,
      worktreePath,
      targetBranch: input.targetBranch,
      targetSha,
      commitsAhead: commits.length,
      worktreeClean: !hasSourceDirtyStatus(dirtyFiles),
      ...(lostItems.length ? { lostItems } : {}),
    };
  }
}
