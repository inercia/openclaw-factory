/** Bounded GitHub GraphQL observation for one exact pull request. */

import { createHash } from "node:crypto";

import type { DeliveryCommandRunner } from "./delivery-integration-host.ts";

const REVIEW_LIMIT = 50;
const THREAD_LIMIT = 100;
const CHECK_LIMIT = 100;
const COMMENT_BODY_LIMIT = 4_000;

export const PULL_REQUEST_OBSERVATION_QUERY = `
query PullRequestObservation($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    nameWithOwner
    pullRequest(number: $number) {
      url
      number
      baseRefName
      headRefName
      headRefOid
      state
      isDraft
      mergeable
      mergeStateStatus
      reviewDecision
      mergeCommit { oid }
      autoMergeRequest { enabledAt mergeMethod }
      reviews(last: ${REVIEW_LIMIT}) {
        nodes {
          id
          author { login }
          authorAssociation
          state
          commit { oid }
          submittedAt
        }
      }
      reviewThreads(first: ${THREAD_LIMIT}) {
        nodes {
          id
          isResolved
          isOutdated
          path
          comments(first: 1) {
            nodes { author { login } authorAssociation body createdAt url }
          }
        }
      }
      commits(last: 1) {
        nodes {
          commit {
            statusCheckRollup {
              contexts(first: ${CHECK_LIMIT}) {
                nodes {
                  __typename
                  ... on CheckRun { name status conclusion detailsUrl }
                  ... on StatusContext { context state targetUrl }
                }
              }
            }
          }
        }
      }
    }
  }
}`;

export interface PullRequestObservationReview {
  /** GraphQL node id, used by later correction rounds for idempotent handling. */
  readonly id: string;
  readonly author: string | null;
  readonly authorAssociation: string | null;
  readonly state: string;
  readonly commitId: string | null;
  readonly submittedAt: string | null;
}

export interface PullRequestObservationComment {
  readonly author: string | null;
  readonly authorAssociation: string | null;
  readonly body: string;
  readonly createdAt: string | null;
  readonly url: string | null;
}

export interface PullRequestObservationThread {
  readonly id: string;
  readonly isResolved: boolean;
  readonly isOutdated: boolean;
  readonly path: string | null;
  readonly author: string | null;
  readonly firstComment: PullRequestObservationComment | null;
}

export interface PullRequestObservationCheck {
  readonly name: string;
  readonly state: string;
  readonly conclusion: string | null;
  readonly url: string | null;
}

export interface PullRequestObservation {
  readonly url: string;
  readonly number: number;
  readonly repository: string;
  readonly base: string;
  readonly head: string;
  readonly headSha: string;
  readonly state: "open" | "closed" | "merged";
  readonly isDraft: boolean;
  readonly mergeable: string;
  readonly mergeStateStatus: string;
  readonly reviewDecision: string | null;
  readonly reviews: readonly PullRequestObservationReview[];
  readonly threads: readonly PullRequestObservationThread[];
  readonly checks: readonly PullRequestObservationCheck[];
  readonly mergeCommitSha: string | null;
  readonly autoMerge?: {
    readonly enabledAt: string;
    readonly mergeMethod: string;
  };
  readonly observedAt: string;
}

export type ObservePullRequestResult =
  | { readonly ok: true; readonly observation: PullRequestObservation; readonly revision: string }
  | {
      readonly ok: false;
      readonly kind: "unavailable" | "rate_limited" | "not_found";
      readonly retryAfterSeconds?: number;
    };

export interface ObservePullRequestInput {
  readonly run: DeliveryCommandRunner;
  readonly repositoryRoot: string;
  readonly pullRequestUrl: string;
}

interface GraphqlError {
  readonly type?: string;
  readonly message?: string;
  readonly extensions?: {
    readonly code?: string;
    readonly resetAt?: string;
  };
}

interface GraphqlPayload {
  readonly data?: {
    readonly repository?: {
      readonly nameWithOwner?: string;
      readonly pullRequest?: RawPullRequest | null;
    } | null;
  };
  readonly errors?: readonly GraphqlError[];
}

interface RawPullRequest {
  readonly url?: string;
  readonly number?: number;
  readonly baseRefName?: string;
  readonly headRefName?: string;
  readonly headRefOid?: string;
  readonly state?: string;
  readonly isDraft?: boolean;
  readonly mergeable?: string;
  readonly mergeStateStatus?: string;
  readonly reviewDecision?: string | null;
  readonly mergeCommit?: { readonly oid?: string } | null;
  readonly autoMergeRequest?: { readonly enabledAt?: string; readonly mergeMethod?: string } | null;
  readonly reviews?: { readonly nodes?: readonly RawReview[] | null } | null;
  readonly reviewThreads?: { readonly nodes?: readonly RawThread[] | null } | null;
  readonly commits?: {
    readonly nodes?: readonly {
      readonly commit?: {
        readonly statusCheckRollup?: {
          readonly contexts?: { readonly nodes?: readonly RawCheck[] | null } | null;
        } | null;
      } | null;
    }[] | null;
  } | null;
}

interface RawReview {
  readonly id?: string;
  readonly author?: { readonly login?: string } | null;
  readonly authorAssociation?: string | null;
  readonly state?: string;
  readonly commit?: { readonly oid?: string } | null;
  readonly submittedAt?: string | null;
}

interface RawThread {
  readonly id?: string;
  readonly isResolved?: boolean;
  readonly isOutdated?: boolean;
  readonly path?: string | null;
  readonly comments?: { readonly nodes?: readonly RawComment[] | null } | null;
}

interface RawComment {
  readonly author?: { readonly login?: string } | null;
  readonly authorAssociation?: string | null;
  readonly body?: string | null;
  readonly createdAt?: string | null;
  readonly url?: string | null;
}

interface RawCheck {
  readonly __typename?: string;
  readonly name?: string;
  readonly status?: string;
  readonly conclusion?: string | null;
  readonly detailsUrl?: string | null;
  readonly context?: string;
  readonly state?: string;
  readonly targetUrl?: string | null;
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, entry]) => entry !== undefined)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
    return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

export function pullRequestObservationRevision(observation: PullRequestObservation): string {
  const { observedAt: _observedAt, ...revisioned } = observation;
  return createHash("sha256").update(canonicalJson(revisioned), "utf8").digest("hex");
}

function truncateComment(body: string | null | undefined): string {
  return Array.from(body ?? "").slice(0, COMMENT_BODY_LIMIT).join("");
}

function normalizeState(state: string): "open" | "closed" | "merged" | null {
  if (state === "OPEN") return "open";
  if (state === "CLOSED") return "closed";
  if (state === "MERGED") return "merged";
  return null;
}

function normalizeReview(review: RawReview): PullRequestObservationReview | null {
  if (!review.id || !review.state) return null;
  return {
    id: review.id,
    author: review.author?.login ?? null,
    authorAssociation: review.authorAssociation ?? null,
    state: review.state,
    commitId: review.commit?.oid ?? null,
    submittedAt: review.submittedAt ?? null,
  };
}

function normalizeThread(thread: RawThread): PullRequestObservationThread | null {
  if (!thread.id) return null;
  const rawComment = thread.comments?.nodes?.[0];
  const firstComment = rawComment ? {
    author: rawComment.author?.login ?? null,
    authorAssociation: rawComment.authorAssociation ?? null,
    body: truncateComment(rawComment.body),
    createdAt: rawComment.createdAt ?? null,
    url: rawComment.url ?? null,
  } : null;
  return {
    id: thread.id,
    isResolved: thread.isResolved ?? false,
    isOutdated: thread.isOutdated ?? false,
    path: thread.path ?? null,
    author: firstComment?.author ?? null,
    firstComment,
  };
}

function normalizeCheck(check: RawCheck): PullRequestObservationCheck | null {
  if (check.__typename === "CheckRun") {
    if (!check.name || !check.status) return null;
    return {
      name: check.name,
      state: check.status,
      conclusion: check.conclusion ?? null,
      url: check.detailsUrl ?? null,
    };
  }
  if (check.__typename === "StatusContext") {
    if (!check.context || !check.state) return null;
    return {
      name: check.context,
      state: check.state,
      conclusion: check.state,
      url: check.targetUrl ?? null,
    };
  }
  return null;
}

function parsePullRequestUrl(value: string): { owner: string; name: string; number: number } | null {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.hostname.toLowerCase() !== "github.com") return null;
    const parts = url.pathname.split("/").filter(Boolean);
    if (parts.length !== 4 || parts[2] !== "pull" || !/^\d+$/.test(parts[3])) return null;
    const number = Number(parts[3]);
    if (!Number.isSafeInteger(number) || number <= 0) return null;
    return { owner: parts[0], name: parts[1], number };
  } catch {
    return null;
  }
}

function errorText(error: unknown): string {
  if (error instanceof Error) {
    const commandError = error as Error & { stdout?: unknown; stderr?: unknown };
    return [error.message, commandError.stderr, commandError.stdout]
      .filter((value) => typeof value === "string")
      .join("\n");
  }
  return String(error);
}

function parseJsonOutput(error: unknown): GraphqlPayload | null {
  if (!(error instanceof Error)) return null;
  const commandError = error as Error & { stdout?: unknown };
  if (typeof commandError.stdout !== "string") return null;
  try {
    return JSON.parse(commandError.stdout) as GraphqlPayload;
  } catch {
    return null;
  }
}

function headerValues(error: unknown): Record<string, unknown> {
  if (!(error instanceof Error)) return {};
  const commandError = error as Error & {
    headers?: Record<string, unknown>;
    response?: { headers?: Record<string, unknown> | { entries?: () => Iterable<[string, unknown]> } };
    cause?: { headers?: Record<string, unknown> };
  };
  const direct = commandError.headers ?? commandError.cause?.headers;
  if (direct) return direct;
  const responseHeaders = commandError.response?.headers;
  if (!responseHeaders) return {};
  const entries = (responseHeaders as { entries?: unknown }).entries;
  if (typeof entries === "function") {
    return Object.fromEntries((entries as () => Iterable<[string, unknown]>)());
  }
  return responseHeaders as Record<string, unknown>;
}

function retryAfterSeconds(error: unknown, errors: readonly GraphqlError[] = [], now = Date.now()): number | undefined {
  const headers = Object.fromEntries(
    Object.entries(headerValues(error)).map(([key, value]) => [key.toLowerCase(), value]),
  );
  const retryHeader = headers["retry-after"];
  if (typeof retryHeader === "string" || typeof retryHeader === "number") {
    const seconds = Number(retryHeader);
    if (Number.isFinite(seconds) && seconds >= 0) return Math.ceil(seconds);
  }
  const rateReset = headers["x-ratelimit-reset"];
  if (typeof rateReset === "string" || typeof rateReset === "number") {
    const seconds = Number(rateReset) - Math.floor(now / 1_000);
    if (Number.isFinite(seconds)) return Math.max(0, Math.ceil(seconds));
  }
  const resetAt = errors.find((entry) => entry.extensions?.resetAt)?.extensions?.resetAt;
  if (resetAt) {
    const reset = Date.parse(resetAt);
    if (Number.isFinite(reset)) return Math.max(0, Math.ceil((reset - now) / 1_000));
  }
  const text = errorText(error);
  const inline = /(?:retry-after|retry after)\s*[:=]\s*(\d+)/i.exec(text);
  return inline ? Number(inline[1]) : undefined;
}

function failureFrom(error: unknown, errors: readonly GraphqlError[] = []): ObservePullRequestResult {
  const text = [errorText(error), ...errors.map((entry) => `${entry.type ?? ""} ${entry.extensions?.code ?? ""} ${entry.message ?? ""}`)]
    .join("\n");
  if (/RATE_LIMITED|HTTP\s+(?:403|429)\b|\b(?:403|429)\s+Too Many Requests\b/i.test(text)) {
    const retryAfter = retryAfterSeconds(error, errors);
    return { ok: false, kind: "rate_limited", ...(retryAfter !== undefined ? { retryAfterSeconds: retryAfter } : {}) };
  }
  if (/\bNOT_FOUND\b|HTTP\s+404\b/i.test(text)) return { ok: false, kind: "not_found" };
  return { ok: false, kind: "unavailable" };
}

function normalizeObservation(payload: GraphqlPayload): PullRequestObservation | null {
  const repository = payload.data?.repository;
  const pullRequest = repository?.pullRequest;
  if (!repository?.nameWithOwner || !pullRequest) return null;
  const state = normalizeState(pullRequest.state ?? "");
  if (
    !pullRequest.url || !pullRequest.number || !pullRequest.baseRefName || !pullRequest.headRefName ||
    !pullRequest.headRefOid || !state || pullRequest.isDraft === undefined ||
    !pullRequest.mergeable || !pullRequest.mergeStateStatus
  ) return null;
  const reviews = (pullRequest.reviews?.nodes ?? [])
    .map(normalizeReview)
    .filter((entry): entry is PullRequestObservationReview => entry !== null);
  const threads = (pullRequest.reviewThreads?.nodes ?? [])
    .map(normalizeThread)
    .filter((entry): entry is PullRequestObservationThread => entry !== null);
  const checks = (pullRequest.commits?.nodes?.[0]?.commit?.statusCheckRollup?.contexts?.nodes ?? [])
    .map(normalizeCheck)
    .filter((entry): entry is PullRequestObservationCheck => entry !== null);
  const autoMerge = pullRequest.autoMergeRequest;
  return {
    url: pullRequest.url,
    number: pullRequest.number,
    repository: repository.nameWithOwner,
    base: pullRequest.baseRefName,
    head: pullRequest.headRefName,
    headSha: pullRequest.headRefOid,
    state,
    isDraft: pullRequest.isDraft,
    mergeable: pullRequest.mergeable,
    mergeStateStatus: pullRequest.mergeStateStatus,
    reviewDecision: pullRequest.reviewDecision ?? null,
    reviews,
    threads,
    checks,
    mergeCommitSha: pullRequest.mergeCommit?.oid ?? null,
    ...(autoMerge?.enabledAt && autoMerge.mergeMethod
      ? { autoMerge: { enabledAt: autoMerge.enabledAt, mergeMethod: autoMerge.mergeMethod } }
      : {}),
    observedAt: new Date().toISOString(),
  };
}

/** Observe a bound pull request through `gh api graphql` without mutating provider state. */
export async function observePullRequest(input: ObservePullRequestInput): Promise<ObservePullRequestResult> {
  const coordinates = parsePullRequestUrl(input.pullRequestUrl);
  if (!coordinates) return { ok: false, kind: "not_found" };
  let output: string;
  try {
    output = await input.run(
      "gh",
      [
        "api", "graphql",
        "-f", `query=${PULL_REQUEST_OBSERVATION_QUERY}`,
        "-F", `owner=${coordinates.owner}`,
        "-F", `name=${coordinates.name}`,
        "-F", `number=${coordinates.number}`,
      ],
      input.repositoryRoot,
    );
  } catch (error) {
    return failureFrom(error, parseJsonOutput(error)?.errors ?? []);
  }

  let payload: GraphqlPayload;
  try {
    payload = JSON.parse(output) as GraphqlPayload;
  } catch {
    return { ok: false, kind: "unavailable" };
  }
  if (payload.errors?.length) return failureFrom(null, payload.errors);
  const observation = normalizeObservation(payload);
  if (!observation || observation.url !== input.pullRequestUrl) {
    if (!payload.data?.repository?.pullRequest) return { ok: false, kind: "not_found" };
    return { ok: false, kind: "unavailable" };
  }
  return { ok: true, observation, revision: pullRequestObservationRevision(observation) };
}
