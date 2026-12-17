import { WritesNotEnabledError } from "../adapter.ts";
import { retryFactoryBusy } from "../busy-retry.ts";
import {
  buildDiscussPrompt,
  buildIntegrationPrompt,
  buildIntegrationRecoveryPrompt,
  buildResumePrompt,
  buildStartPrompt,
  buildUnblockPrompt,
  buildVerificationPrompt,
  launchWorkspaceOf,
  withWorkspaceGuidance,
  type LaunchWorkspace,
} from "../prompts.ts";
import {
  type DispatchOrderContext,
  type TicketSessionGuard,
  type PreparedCreate,
} from "../session-launch.ts";
import { staleWorktreeRecoveryNote } from "../worktree-recovery.ts";
import {
  DEFAULT_NUDGE_PROMPT,
  buildDeliveryPhasePrompt,
  effectiveIntegrationHandoff,
  effectiveIntegrationMode,
  nudgeMessage,
} from "../../../../src/shared/nudge-policy.ts";
import {
  isDeliveryRecoveryActionId,
  isPromptRecoveryAction,
} from "../../../../src/shared/delivery-blockers.ts";
import {
  resolveSessionWorkspace,
  sessionWorkspaceLogLine,
  type ManagedWorktreePreflightResult,
  type WorktreeInspectionResult,
} from "../session-workspace.ts";
import type { ViewerDeliveryRecoveryResult, ViewerDeliveryStatus } from "../types.ts";
import type { DeliveryRecovery } from "../../../../src/shared/contracts.ts";
import {
  episodeOf,
  parseDispatchLedger,
  parseOrderComments,
  updateDispatchLedger,
  type OrderKind,
  type OrderRecord,
  type PromptDescriptor,
} from "../order-record.ts";
import { isAllStoresWorkspace } from "../../store-identity.ts";
import { buildMarkdownPrompt } from "../../../../src/shared/prompt-markdown.ts";

import {
  WRITE_ALIASES,
  PRIORITY_TO_NUMBER,
  asRecord,
  sourceOverrideOf,
  publishedReadinessReceipt,
  repositoryIdentity,
  publicationWorkspace,
  isAssigneeMismatch,
} from "./helpers.ts";
import {
  UNHANDLED_MUTATION,
  integrationAgentOf,
  type MutationControllerScope,
} from "./mutation-scope.ts";
import { requestMutationBoardMutations } from "./mutation-board.ts";
import { requestMutationDeliveryMutations } from "./mutation-delivery.ts";
import { requestMutationSessionMutations } from "./mutation-session.ts";
import { requestMutationTicketMutations } from "./mutation-ticket.ts";

import type { TransportContext } from "./snapshot-coordinator.ts";

export function createMutations(context: TransportContext) {
  const {
    now,
    call,
    resolveWorkspace,
    capabilitiesOf,
    snapshot,
    issueTarget,
    requireId,
    promptsForWorkspace,
    liveRowOf,
    liveCardOf,
    localBoardKey,
    findRow,
    labelsOf,
    cardOf,
    createToken,
  } = context;
  // Sessions created for a ticket whose link or prompt failed, so a retry
  // finishes that launch instead of starting a second one (ob-3i5.34).
  const launchAttempts = new Map<string, string>();
  const startsInFlight = new Map<string, Promise<unknown>>();
  const recoveriesInFlight = new Map<string, Promise<unknown>>();
  const recoveryReceipts = new Map<string, string>();
  const resumesInFlight = new Map<string, Promise<unknown>>();
  const discussionsInFlight = new Map<string, Promise<unknown>>();
  // A discussion session created by an attempt whose prompt failed stays
  // recoverable, so a retry links or prompts it instead of creating a second.
  const discussionAttempts = new Map<string, string>();
  // Repeated clicks are collapsed per ticket and per action: one in-flight
  // unarchive-or-resume decision, and a short guard after a confirmed send
  // (ob-3i5.65, ob-3i5.94).
  const RESUME_SEND_GUARD_MS = 15_000;
  const ticketSessionGuard: TicketSessionGuard = {
    inflight: new Map(),
    recent: new Map(),
    windowMs: RESUME_SEND_GUARD_MS,
    now,
  };
  /**
   * Host-side claim for manual Start. A failed or unavailable claim never
   * blocks the launch: convergence on read covers a lost claim.
   */
  const startClaim = {
    async run<T>(identity: string, work: () => Promise<T>): Promise<T> {
      const [workspaceId, ticketId, role] = identity.split("#");
      let token: string | undefined;
      try {
        const granted = await call("factory.write.session.claim", {
          workspaceId, ticketId, role, action: "acquire",
        }) as { held?: boolean; token?: string };
        if (granted?.held && granted.token) token = granted.token;
      } catch {
        // An older host without the RPC keeps the previous behavior.
      }
      try {
        return await work();
      } finally {
        if (token) {
          await call("factory.write.session.claim", { workspaceId, action: "release", token }).catch(() => undefined);
        }
      }
    },
  };
  const dispatchFacts = async (
    workspaceId: string,
    issueId: string,
    live: Awaited<ReturnType<typeof liveRowOf>>,
    kind: OrderKind,
    prompt: PromptDescriptor,
    actionIdentity?: string,
  ): Promise<DispatchOrderContext> => {
    const comments = await call("factory.viewer.issues.comments", { workspaceId, issueId }) as {
      comments?: unknown[];
      commentsError?: unknown;
    };
    if (comments.commentsError || !Array.isArray(comments.comments)) {
      throw Object.assign(new Error("The dispatch ledger could not be read; no prompt was sent"), {
        code: "ORDER_LEDGER_UNAVAILABLE",
      });
    }
    const phase = live.status;
    const workRevision =
      live.delivery?.status === "valid" && live.delivery.implementationSha
        ? live.delivery.implementationSha
        : `${live.assignee ?? "unassigned"}:${live.createdAt}`;
    const revision = actionIdentity
      ? `${encodeURIComponent(actionIdentity)}:${workRevision}`
      : workRevision;
    const recordPrompt = async (text: string) => {
      await call("factory.write.issue.comment", { workspaceId, issueId, text });
    };
    const privateOrders: OrderRecord[] = parseDispatchLedger(live.dispatchLedger).map((entry) => ({
      ...entry,
      from: entry.phase,
      trusted: true,
    }));
    return {
      status: live.status,
      kind,
      prompt,
      episode: episodeOf(phase, revision),
      orders: [
        ...parseOrderComments(comments.comments, "openclaw-factory-plugin"),
        ...privateOrders,
      ],
      budget: { state: "available", attempts: 0, limit: 1 },
      now: now(),
      recordPrompt,
      cache: async (order) => {
        await call("factory.write.issue.update", {
          workspaceId,
          issueId,
          expectedStatus: live.status,
          patch: { deliveryOrder: updateDispatchLedger(live.dispatchLedger, order) },
        });
      },
    };
  };

  const scope: MutationControllerScope = {
    ...context, launchAttempts, startsInFlight, recoveriesInFlight,
    recoveryReceipts, resumesInFlight, discussionsInFlight, discussionAttempts,
    ticketSessionGuard, startClaim, dispatchFacts,
  };
  const handlers = [
    requestMutationBoardMutations,
    requestMutationDeliveryMutations,
    requestMutationSessionMutations,
    requestMutationTicketMutations,
  ];

  return async function request(method: string, params?: unknown): Promise<unknown> {
    for (const handler of handlers) {
      const result = await handler(scope, method, params);
      if (result !== UNHANDLED_MUTATION) return result;
    }
    throw new WritesNotEnabledError(method);
  };
}
