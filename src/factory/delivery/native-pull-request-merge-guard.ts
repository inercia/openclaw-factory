import { parsePullRequestUrl } from "./native-pr-automations.ts";
import type { DeliveryPolicyState } from "./delivery-policy.ts";
import type { DeliveryReadiness } from "./delivery-record-state.ts";
import { ticketLinkOfRow } from "../../shared/session-link.ts";
import type { NativePrAutomationBlockReason } from "./native-pr-automation-status.ts";

export interface FactoryMergeHookEvent {
  readonly toolName: string;
  readonly params: Readonly<Record<string, unknown>>;
}

export interface FactoryMergeHookContext {
  readonly sessionKey?: string;
  readonly getSessionExtension?: (namespace: string) => unknown;
}

export interface FactoryMergeBindingTarget {
  readonly workspaceId: string;
  readonly ticketId: string;
  readonly pullRequestUrl: string;
}

export interface FactoryMergeFacts {
  readonly workspaceId: string;
  readonly ticketId: string;
  readonly ticketStatus: string;
  readonly policy: DeliveryPolicyState;
  readonly integrationMode: "direct_merge" | "pull_request" | "none";
  readonly publication: {
    readonly pullRequestUrl: string;
    readonly sourceSha: string;
  };
  readonly readiness: DeliveryReadiness;
}

export interface FactoryNativeMergeGuardDependencies {
  /** Fresh configured-store inventory used to identify explicit PR targets. */
  readonly readBindings: () => Promise<readonly FactoryMergeBindingTarget[]>;
  /** Fresh ticket, policy, publication and exact-head readiness read. */
  readonly readFacts: (
    workspaceId: string,
    ticketId: string,
  ) => Promise<FactoryMergeFacts | undefined>;
  readonly recordBlockReason?: (input: NativePrAutomationBlockReason) => void;
}

export interface FactoryMergeHookResult {
  readonly block: true;
  readonly blockReason: string;
}

export type FactoryMergeHookRegistrar = (
  hook: "before_tool_call",
  handler: (
    event: FactoryMergeHookEvent,
    ctx: FactoryMergeHookContext,
  ) => FactoryMergeHookResult | undefined | Promise<FactoryMergeHookResult | undefined>,
  options?: { readonly matcher?: readonly ["github_publish", ...string[]] },
) => unknown;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sameSha(left: string, right: string): boolean {
  return left.toLowerCase() === right.toLowerCase();
}

export function canonicalPullRequestUrl(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const parsed = parsePullRequestUrl(value.trim());
  return parsed
    ? `https://github.com/${parsed.owner.toLowerCase()}/${parsed.repo.toLowerCase()}/pull/${parsed.number}`
    : undefined;
}

function sessionTicket(
  ctx: FactoryMergeHookContext,
): { readonly workspaceId: string; readonly ticketId: string } | undefined {
  const value = ctx.getSessionExtension?.("ticket");
  const row = {
    pluginExtensions: [
      isRecord(value)
        ? { pluginId: "factory", namespace: "ticket", value }
        : undefined,
    ].filter(Boolean),
  };
  const link = ticketLinkOfRow(row);
  return link && (link.role === undefined || link.role === "primary")
    ? { workspaceId: link.workspaceId, ticketId: link.ticketId }
    : undefined;
}

function defer(reason: string): FactoryMergeHookResult {
  return {
    block: true,
    blockReason: `Factory merge deferred: ${reason}. Do not retry in a tight loop; resolve the listed Factory gate first.`,
  };
}

function verificationFailure(): FactoryMergeHookResult {
  return defer("Factory could not verify merge gates from a fresh ticket and delivery read");
}

/** Evaluate one fresh Factory-bound merge target against the store-owned gates. */
export function evaluateFactoryMergeGate(
  expectedHeadCommit: unknown,
  facts: FactoryMergeFacts,
): FactoryMergeHookResult | undefined {
  if (facts.ticketStatus === "closed") return defer(`ticket ${facts.ticketId} is closed`);
  if (facts.ticketStatus === "blocked") return defer(`ticket ${facts.ticketId} is blocked`);
  if (facts.policy.status !== "initialized") {
    return defer("the store delivery policy is unavailable or invalid");
  }
  if (facts.integrationMode !== "pull_request") {
    return defer(`ticket ${facts.ticketId} does not permit pull-request landing`);
  }
  if (facts.policy.policy.pullRequest.merge !== "automatic") {
    return defer("pull_request.merge is manual");
  }
  if (facts.policy.policy.integration.trigger !== "automatic") {
    return defer("integration.trigger is explicit; native Auto-merge is an automatic landing trigger");
  }
  if (typeof expectedHeadCommit !== "string" || !/^[0-9a-f]{40}$/i.test(expectedHeadCommit)) {
    return defer("expectedHeadCommit is missing or invalid");
  }
  const expectedHead = expectedHeadCommit.toLowerCase();
  if (!sameSha(expectedHead, facts.readiness.headSha)) {
    return defer("expectedHeadCommit does not match the current verified Factory head");
  }
  if (!sameSha(expectedHead, facts.publication.sourceSha)) {
    return defer("expectedHeadCommit does not match the retained publication binding");
  }
  if (facts.readiness.check?.result !== "OK") {
    return defer(facts.readiness.check?.result === "FAILED"
      ? "the current-head CHECK failed"
      : "a successful current-head CHECK is missing");
  }
  if (facts.policy.policy.review.required && facts.readiness.effectiveReview?.result !== "OK") {
    return defer(facts.readiness.effectiveReview?.result === "FAILED"
      ? "the required Factory review rejected the current head"
      : "the required Factory review is missing for the current head");
  }
  const blockers = [...new Set(facts.readiness.blockers)];
  if (blockers.length > 0) {
    return defer(`readiness blockers remain: ${blockers.join(", ")}`);
  }
  return undefined;
}

/**
 * Gate only agent-tool merges. GitHub-side human merges and GitHub native
 * auto-merge execute outside this hook and remain reconciliation inputs.
 */
export async function guardFactoryNativePullRequestMerge(
  event: FactoryMergeHookEvent,
  ctx: FactoryMergeHookContext,
  deps: FactoryNativeMergeGuardDependencies,
): Promise<FactoryMergeHookResult | undefined> {
  if (event.toolName !== "github_publish" || event.params.action !== "merge") return undefined;

  const explicitUrl = canonicalPullRequestUrl(event.params.pullRequestUrl);
  let target: { readonly workspaceId: string; readonly ticketId: string } | undefined;
  if (explicitUrl) {
    let bindings: readonly FactoryMergeBindingTarget[];
    try {
      bindings = await deps.readBindings();
    } catch {
      return verificationFailure();
    }
    const matches = bindings.filter((binding) =>
      canonicalPullRequestUrl(binding.pullRequestUrl) === explicitUrl);
    if (matches.length === 0) return undefined;
    if (matches.length !== 1) {
      return defer("the pull request maps to more than one Factory ticket");
    }
    target = matches[0];
  } else if (event.params.pullRequestUrl === undefined) {
    target = sessionTicket(ctx);
    if (!target) return undefined;
  } else {
    return undefined;
  }

  let facts: FactoryMergeFacts | undefined;
  const record = (result: FactoryMergeHookResult | undefined) => {
    if (result?.block && target) {
      deps.recordBlockReason?.({
        workspaceId: target.workspaceId,
        ticketId: target.ticketId,
        concern: "autoMerge",
        reason: result.blockReason,
      });
    }
    return result;
  };
  try {
    facts = await deps.readFacts(target.workspaceId, target.ticketId);
  } catch {
    return record(verificationFailure());
  }
  if (!facts) return record(explicitUrl ? verificationFailure() : undefined);
  if (explicitUrl && canonicalPullRequestUrl(facts.publication.pullRequestUrl) !== explicitUrl) {
    return record(verificationFailure());
  }
  return record(evaluateFactoryMergeGate(event.params.expectedHeadCommit, facts));
}

export function registerFactoryNativePullRequestMergeGuard(input: {
  readonly api: { readonly on?: FactoryMergeHookRegistrar };
  readonly dependencies: FactoryNativeMergeGuardDependencies;
  readonly isCurrent?: () => boolean;
}): boolean {
  if (typeof input.api.on !== "function") return false;
  input.api.on(
    "before_tool_call",
    (event, ctx) => {
      if (input.isCurrent && !input.isCurrent()) return undefined;
      return guardFactoryNativePullRequestMerge(event, ctx, input.dependencies);
    },
    { matcher: ["github_publish"] },
  );
  return true;
}
