/** Read-only GitHub prerequisites for native pull-request auto-merge. */

import type { DeliveryPolicy, DeliveryPolicyState } from "./delivery-policy.ts";
import type { DeliveryCommandRunner } from "./delivery-integration-host.ts";

export const REPOSITORY_AUTO_MERGE_CACHE_MS = 60 * 60 * 1_000;

export interface RepositoryAutoMergePrerequisites {
  readonly repository: string;
  readonly targetBranch: string;
  readonly allowAutoMerge: boolean;
  readonly targetBranchProtected: boolean;
  readonly checkedAt: string;
}

export interface ObserveRepositoryAutoMergePrerequisitesInput {
  readonly run: DeliveryCommandRunner;
  readonly repositoryRoot: string;
  readonly pullRequestUrl: string;
  readonly targetBranch: string;
  readonly now?: Date | string | number;
}

function githubCoordinates(value: string): { readonly repository: string; readonly apiPath: string } {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("A valid GitHub pull-request URL is required");
  }
  const parts = url.pathname.split("/").filter(Boolean);
  if (url.protocol !== "https:" || url.hostname.toLowerCase() !== "github.com" ||
      parts.length !== 4 || parts[2] !== "pull" || !/^\d+$/.test(parts[3] ?? "")) {
    throw new Error("A valid GitHub pull-request URL is required");
  }
  const repository = `${parts[0]}/${parts[1]}`;
  return { repository, apiPath: `repos/${repository}` };
}

function errorText(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const commandError = error as Error & { readonly stdout?: unknown; readonly stderr?: unknown };
  return [error.message, commandError.stderr, commandError.stdout]
    .filter((entry): entry is string => typeof entry === "string")
    .join("\n");
}

function isNotFound(error: unknown): boolean {
  return /\bHTTP\s+404\b|\b404\s+Not Found\b|"status"\s*:\s*404/i.test(errorText(error));
}

function parseJsonObject(output: string, description: string): Record<string, unknown> {
  try {
    const value = JSON.parse(output) as unknown;
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      throw new Error("not an object");
    }
    return value as Record<string, unknown>;
  } catch {
    throw new Error(`GitHub returned an invalid ${description} response`);
  }
}

function checkedAt(now: Date | string | number | undefined): string {
  const value = now === undefined ? new Date() : now instanceof Date ? now : new Date(now);
  if (!Number.isFinite(value.getTime())) throw new TypeError("A valid time is required");
  return value.toISOString();
}

/**
 * Observe repository settings only. This function deliberately has no GitHub
 * mutation path: Factory never enables auto-merge and never merges a PR.
 */
export async function observeRepositoryAutoMergePrerequisites(
  input: ObserveRepositoryAutoMergePrerequisitesInput,
): Promise<RepositoryAutoMergePrerequisites> {
  const { repository, apiPath } = githubCoordinates(input.pullRequestUrl);
  const repositoryOutput = await input.run("gh", ["api", apiPath], input.repositoryRoot);
  const repositoryPayload = parseJsonObject(repositoryOutput, "repository");
  if (typeof repositoryPayload.allow_auto_merge !== "boolean") {
    throw new Error("GitHub repository response did not contain allow_auto_merge");
  }

  let targetBranchProtected = false;
  try {
    const protectionOutput = await input.run(
      "gh",
      ["api", `${apiPath}/branches/${encodeURIComponent(input.targetBranch)}/protection`],
      input.repositoryRoot,
    );
    const protection = parseJsonObject(protectionOutput, "branch protection");
    targetBranchProtected = protection.required_pull_request_reviews != null ||
      protection.required_status_checks != null;
  } catch (error) {
    if (!isNotFound(error)) throw error;
  }

  return {
    repository,
    targetBranch: input.targetBranch,
    allowAutoMerge: repositoryPayload.allow_auto_merge,
    targetBranchProtected,
    checkedAt: checkedAt(input.now),
  };
}

/** Stable readiness blockers derived only from a fresh retained observation. */
export function repositoryAutoMergeBlockers(input: {
  readonly policy: DeliveryPolicy;
  readonly integrationMode: DeliveryPolicy["integrationMode"] | "none" | "agent_assisted";
  readonly prerequisites?: RepositoryAutoMergePrerequisites;
  readonly now?: Date | string | number;
}): string[] {
  const nowMs = input.now === undefined
    ? Date.now()
    : input.now instanceof Date
      ? input.now.getTime()
      : new Date(input.now).getTime();
  if (input.policy.pullRequest.merge !== "automatic" || input.integrationMode !== "pull_request" ||
      !input.prerequisites ||
      input.prerequisites.targetBranch !== input.policy.targetBranch ||
      !Number.isFinite(nowMs) ||
      nowMs - Date.parse(input.prerequisites.checkedAt) < 0 ||
      nowMs - Date.parse(input.prerequisites.checkedAt) >= REPOSITORY_AUTO_MERGE_CACHE_MS) return [];
  const blockers: string[] = [];
  if (!input.prerequisites.allowAutoMerge) blockers.push("auto_merge_disallowed");
  if (!input.prerequisites.targetBranchProtected) blockers.push("target_branch_unprotected");
  return blockers;
}

export function appendRepositoryAutoMergeBlockers(
  blockers: readonly string[],
  policy: DeliveryPolicyState,
  integrationMode: DeliveryPolicy["integrationMode"] | "none" | "agent_assisted" | undefined,
  prerequisites: RepositoryAutoMergePrerequisites | undefined,
): readonly string[] {
  if (policy.status !== "initialized" || !integrationMode || !prerequisites) return blockers;
  return [...new Set([
    ...blockers,
    ...repositoryAutoMergeBlockers({
      policy: policy.policy,
      integrationMode,
      prerequisites,
    }),
  ])];
}
