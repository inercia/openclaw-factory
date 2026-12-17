/** Git and GitHub CLI host for verified delivery integration. */

import { execFile } from "node:child_process";
import { realpathSync } from "node:fs";
import { promisify } from "node:util";

import type {
  DeliveryIntegrationHost,
  DeliveryIntegrationHostResult,
  DeliveryIntegrationPreflight,
  DeliveryPullRequestView,
} from "./delivery-integration.ts";
import {
  deliverySourceWorktree,
  DELIVERY_MAX_CONFLICT_PATHS,
  isDeliveryConflictPath,
  type DeliveryEvidence,
  type DeliveryMergeFailureCode,
} from "./delivery-evidence.ts";
import type { DeliveryPolicy } from "./delivery-policy.ts";
import { hasSourceDirtyStatus } from "./git-status.ts";
import { publishedHeadCovers } from "./published-head-coverage.ts";

const execFileAsync = promisify(execFile);
const TIMEOUT_MS = 30_000;

export type DeliveryCommandRunner = (
  command: string,
  args: readonly string[],
  cwd: string,
) => Promise<string>;

export const runDeliveryCommand: DeliveryCommandRunner = async (command, args, cwd) => {
  const { stdout } = await execFileAsync(command, [...args], {
    cwd,
    timeout: TIMEOUT_MS,
    maxBuffer: 4 * 1024 * 1024,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GH_PROMPT_DISABLED: "1" },
  });
  return stdout.trim();
};

function cleanMessage(error: unknown, fallback: string): string {
  if (error instanceof Error) {
    const message = error.message;
    if (/CONFLICT|not possible to fast-forward|rejected/i.test(message)) return "Git integration failed safely; inspect conflicts or the remote branch state";
  }
  return fallback;
}

const MERGE_FAILURE_MESSAGES: Record<DeliveryMergeFailureCode, string> = {
  conflict: "Git merge found conflicts",
  dirty_target: "Local changes in the target worktree prevented the merge",
  target_changed: "The target branch changed; refresh the integration checks",
  source_missing: "Git could not resolve the source commit",
  merge_error: "Git could not complete the direct merge",
};

function classifyDirectMergeFailure(error: unknown, conflictPaths: readonly string[]): DeliveryMergeFailureCode {
  if (conflictPaths.length > 0) return "conflict";
  if (!(error instanceof Error)) return "merge_error";
  const { stdout, stderr } = error as Error & { stdout?: string; stderr?: string };
  const message = stdout !== undefined || stderr !== undefined
    ? `${stderr ?? ""}\n${stdout ?? ""}`
    : error.message;
  if (/local changes|would be overwritten by merge|unstaged changes/i.test(message)) return "dirty_target";
  if (/not something we can merge|unknown revision|bad object|invalid reference|bad revision|not a valid object name/i.test(message)) {
    return "source_missing";
  }
  if (/^CONFLICT |^Automatic merge failed/im.test(message)) return "conflict";
  return "merge_error";
}

function canonicalPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    throw new Error("A recorded repository or worktree path is unavailable");
  }
}

/** Remove transport decoration and credentials; accepts the explicit local-id fallback. */
export function normalizeRepositoryIdentity(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return "";
  const schemeless = trimmed.replace(/^[A-Za-z][A-Za-z0-9+.-]*:\/\/[^/@]+@/, "");
  return schemeless
    .replace(/^git@github\.com:/i, "github.com/")
    .replace(/^https?:\/\/github\.com\//i, "github.com/")
    .replace(/\.git$/i, "")
    .replace(/\/$/, "");
}

function repoIdentityFromRemote(value: string): string {
  return normalizeRepositoryIdentity(value);
}

async function git(run: DeliveryCommandRunner, cwd: string, args: readonly string[]): Promise<string> {
  return run("git", args, cwd);
}

async function sharedCommonDir(run: DeliveryCommandRunner, cwd: string): Promise<string> {
  const value = await git(run, cwd, ["rev-parse", "--git-common-dir"]);
  const absolute = value.startsWith("/") ? value : `${cwd}/${value}`;
  return canonicalPath(absolute);
}

async function isAncestor(
  run: DeliveryCommandRunner,
  cwd: string,
  source: string,
  target: string,
): Promise<boolean> {
  try {
    await git(run, cwd, ["merge-base", "--is-ancestor", source, target]);
    return true;
  } catch {
    return false;
  }
}

interface GhPullRequest {
  readonly number?: number;
  readonly url: string;
  readonly state: string;
  readonly headRefOid?: string;
  readonly mergeCommit?: { readonly oid?: string } | null;
  readonly mergedAt?: string | null;
}

function pullRequestView(raw: GhPullRequest): DeliveryPullRequestView {
  const state = raw.state === "MERGED" ? "merged" : raw.state === "CLOSED" ? "closed" : "open";
  return {
    url: raw.url,
    state,
    ...(raw.number ? { number: raw.number } : {}),
    ...(raw.mergeCommit?.oid ? { mergeCommitSha: raw.mergeCommit.oid } : {}),
    ...(raw.mergedAt ? { mergedAt: raw.mergedAt } : {}),
    ...(raw.headRefOid ? { headSha: raw.headRefOid } : {}),
  };
}

export class GitDeliveryIntegrationHost implements DeliveryIntegrationHost {
  constructor(private readonly run: DeliveryCommandRunner = runDeliveryCommand) {}

  publishedHeadCovers(input: {
    readonly repositoryRoot: string;
    readonly reviewedSha: string;
    readonly publishedSha: string;
    readonly requestId: string;
  }): Promise<boolean> {
    return publishedHeadCovers(this.run, input);
  }

  private async pullRequests(input: {
    readonly evidence: DeliveryEvidence;
    readonly policy: DeliveryPolicy;
    readonly preflight: DeliveryIntegrationPreflight;
  }): Promise<readonly DeliveryPullRequestView[]> {
    const { evidence, policy, preflight } = input;
    if (!preflight.sourceBranch) throw new Error("A named, pushed source branch is required for pull-request integration");
    const root = evidence.repository.root;
    if (!root) throw new Error("Repository root is required for GitHub reconciliation");
    const output = await this.run(
      "gh",
      [
        "pr", "list", "--head", preflight.sourceBranch, "--base", policy.targetBranch,
        "--state", "all", "--limit", "10",
        "--json", "number,url,state,headRefOid,mergeCommit,mergedAt",
      ],
      root,
    );
    const rows = JSON.parse(output) as GhPullRequest[];
    return rows.map(pullRequestView);
  }

  async inspect(input: {
    readonly evidence: DeliveryEvidence;
    readonly policy: DeliveryPolicy;
  }): Promise<DeliveryIntegrationPreflight> {
    const { evidence, policy } = input;
    if (!evidence.repository.root) throw new Error("The repository root is not recorded");
    const sourceWorktree = deliverySourceWorktree(evidence);
    if (!sourceWorktree) throw new Error("The verified source worktree is not recorded");
    const root = canonicalPath(evidence.repository.root);
    const worktree = canonicalPath(sourceWorktree.path);
    const rootTop = canonicalPath(await git(this.run, root, ["rev-parse", "--show-toplevel"]));
    const sourceTop = canonicalPath(await git(this.run, worktree, ["rev-parse", "--show-toplevel"]));
    if (rootTop !== root) throw new Error("The recorded repository root is not its git top level");
    if (sourceTop !== worktree) throw new Error("The recorded source path is not a git worktree top level");
    if (await sharedCommonDir(this.run, root) !== await sharedCommonDir(this.run, worktree)) {
      throw new Error("The recorded source worktree belongs to another repository");
    }
    const rootRemote = repoIdentityFromRemote(await git(this.run, root, ["remote", "get-url", "origin"]));
    const worktreeRemote = repoIdentityFromRemote(await git(this.run, worktree, ["remote", "get-url", "origin"]));
    if (!rootRemote || rootRemote !== worktreeRemote) throw new Error("Repository remote identity could not be verified");
    const sourceSha = await git(this.run, worktree, ["rev-parse", "HEAD"]);
    const sourceBranch = await git(this.run, worktree, ["rev-parse", "--abbrev-ref", "HEAD"]);
    const targetBranch = await git(this.run, root, ["rev-parse", "--abbrev-ref", "HEAD"]);
    if (targetBranch !== policy.targetBranch) throw new Error("The repository root must check out the configured target branch");
    const status = await git(this.run, worktree, ["status", "--porcelain=v1", "--untracked-files=all"]);
    const targetSha = await git(this.run, root, ["rev-parse", policy.targetBranch]);
    return {
      repositoryId: rootRemote,
      sourceSha,
      ...(sourceBranch !== "HEAD" ? { sourceBranch } : {}),
      targetBranch: policy.targetBranch,
      targetSha,
      worktreePath: worktree,
      worktreeClean: !hasSourceDirtyStatus(status),
      implementationAlreadyPresent: await isAncestor(this.run, root, sourceSha, targetSha),
    };
  }

  async reconcile(input: {
    readonly evidence: DeliveryEvidence;
    readonly policy: DeliveryPolicy;
    readonly preflight: DeliveryIntegrationPreflight;
  }): Promise<DeliveryIntegrationHostResult> {
    if (input.policy.integrationMode === "direct_merge") {
      if (input.preflight.implementationAlreadyPresent) {
        return { state: "integrated", resultingSha: input.preflight.targetSha };
      }
      return { state: "failed", failure: "not_integrated:source_is_not_an_ancestor_of_target" };
    }
    const observed = await this.pullRequests(input);
    const pullRequests = input.evidence.publication
      ? observed.filter((entry) => entry.url === input.evidence.publication!.pullRequestUrl)
      : observed;
    const merged = pullRequests.find((entry) => entry.state === "merged");
    if (merged) {
      const resultingSha = merged.mergeCommitSha ?? merged.headSha;
      if (!resultingSha) throw new Error("The merged pull request has no authoritative resulting commit");
      return { state: "integrated", resultingSha, pullRequest: merged };
    }
    const open = pullRequests.find((entry) => entry.state === "open");
    if (open) {
      if (open.headSha && open.headSha !== input.preflight.sourceSha) {
        return { state: "failed", failure: "not_integrated:pull_request_needs_update" };
      }
      return { state: "pending", pullRequest: open };
    }
    const closed = pullRequests.find((entry) => entry.state === "closed");
    if (closed) {
      return { state: "failed", failure: "pull_request_closed_unmerged", pullRequest: closed };
    }
    return { state: "failed", failure: "not_integrated:pull_request_unpublished" };
  }

  async directMerge(input: {
    readonly evidence: DeliveryEvidence;
    readonly policy: DeliveryPolicy;
    readonly preflight: DeliveryIntegrationPreflight;
  }): Promise<DeliveryIntegrationHostResult> {
    const root = input.evidence.repository.root!;
    const observed = await git(this.run, root, ["rev-parse", input.policy.targetBranch]);
    if (observed !== input.preflight.targetSha) {
      return {
        state: "failed",
        failure: MERGE_FAILURE_MESSAGES.target_changed,
        failureCode: "target_changed",
      };
    }
    const targetRef = await git(this.run, root, ["symbolic-ref", "--quiet", "HEAD"]).catch(() => "");
    if (targetRef !== `refs/heads/${input.policy.targetBranch}`) {
      return {
        state: "failed",
        failure: MERGE_FAILURE_MESSAGES.target_changed,
        failureCode: "target_changed",
      };
    }
    const ongoingMerge = await git(this.run, root, ["rev-parse", "--verify", "MERGE_HEAD"]).catch(() => "");
    if (ongoingMerge) {
      return { state: "failed", failure: "The target already has a merge in progress", failureCode: "merge_error" };
    }
    if (hasSourceDirtyStatus(await git(this.run, root, ["status", "--porcelain=v1", "--untracked-files=all"]))) {
      return {
        state: "failed",
        failure: MERGE_FAILURE_MESSAGES.dirty_target,
        failureCode: "dirty_target",
      };
    }
    try {
      await git(this.run, root, ["merge", "--no-edit", "--no-overwrite-ignore", input.preflight.sourceSha]);
    } catch (error) {
      // Read unmerged paths while the merge is still in progress, then abort so
      // the target worktree is never left with conflict markers.
      const unmerged = await git(this.run, root, ["diff", "--name-only", "--diff-filter=U", "-z"]).catch(() => "");
      const conflictPaths = [...new Set(unmerged.split("\0").filter(isDeliveryConflictPath))]
        .slice(0, DELIVERY_MAX_CONFLICT_PATHS);
      const failureCode = classifyDirectMergeFailure(error, conflictPaths);
      let failure = MERGE_FAILURE_MESSAGES[failureCode];
      try {
        await git(this.run, root, ["merge", "--abort"]);
      } catch {
        // A failure before Git started a merge has nothing to abort.
        const mergeHead = await git(this.run, root, ["rev-parse", "--verify", "MERGE_HEAD"]).catch(() => "");
        if (mergeHead) failure += "; Git could not abort the merge";
      }
      return {
        state: "failed",
        failure,
        failureCode,
        ...(conflictPaths.length > 0 ? { conflictPaths } : {}),
      };
    }
    const resultingSha = await git(this.run, root, ["rev-parse", input.policy.targetBranch]);
    if (!(await isAncestor(this.run, root, input.preflight.sourceSha, resultingSha))) {
      return {
        state: "failed",
        failure: "direct_merge_result_did_not_contain_source",
        failureCode: "merge_error",
      };
    }
    return { state: "integrated", resultingSha };
  }

  async publishPullRequest(input: {
    readonly evidence: DeliveryEvidence;
    readonly policy: DeliveryPolicy;
    readonly preflight: DeliveryIntegrationPreflight;
    readonly title: string;
    readonly body: string;
  }): Promise<DeliveryIntegrationHostResult> {
    const sourceBranch = input.preflight.sourceBranch;
    if (!sourceBranch) return { state: "failed", failure: "pull_request_source_branch_missing" };
    const root = input.evidence.repository.root!;
    try {
      await git(this.run, root, ["-C", input.preflight.worktreePath, "push", "origin", sourceBranch]);
    } catch (error) {
      return { state: "failed", failure: cleanMessage(error, "pull_request_push_failed") };
    }
    const existing = await this.pullRequests(input).catch(() => []);
    const open = existing.find((entry) => entry.state === "open");
    if (open?.number) {
      try {
        await this.run(
          "gh",
          ["pr", "edit", String(open.number), "--title", input.title, "--body", input.body],
          root,
        );
        const reconciled = await this.reconcile(input);
        if (reconciled.state !== "failed") return reconciled;
      } catch (error) {
        return { state: "failed", failure: cleanMessage(error, "pull_request_update_unavailable") };
      }
      return { state: "failed", failure: "pull_request_update_unverified; reconcile before retry" };
    }
    try {
      const output = await this.run(
        "gh",
        [
          "pr", "create", "--head", sourceBranch, "--base", input.policy.targetBranch,
          "--title", input.title, "--body", input.body,
        ],
        root,
      );
      const url = output.split(/\s+/).find((part) => /^https:\/\//.test(part));
      if (!url) return { state: "failed", failure: `pull_request_created_but_url_unavailable: reconcile before retry` };
    } catch (error) {
      // Creation may have landed despite an unavailable receipt. Reconcile the
      // exact head/base pair before doing anything else; never create again here.
      const existing = await this.pullRequests(input);
      const found = existing.find((entry) => entry.state === "open" || entry.state === "merged");
      if (found) {
        return found.state === "merged"
          ? { state: "integrated", resultingSha: found.mergeCommitSha ?? found.headSha!, pullRequest: found }
          : { state: "pending", pullRequest: found };
      }
      return { state: "failed", failure: cleanMessage(error, "pull_request_creation_unavailable") };
    }
    const reconciled = await this.reconcile(input);
    if (reconciled.state === "failed") {
      return { state: "failed", failure: "pull_request_effect_unverified; reconcile before retry" };
    }
    return reconciled;
  }
}
