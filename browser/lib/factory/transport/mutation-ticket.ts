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
import type { TransportContext } from "./snapshot-coordinator.ts";

import { UNHANDLED_MUTATION, integrationAgentOf, type MutationControllerScope } from "./mutation-scope.ts";

export async function requestMutationTicketMutations(
  scope: MutationControllerScope,
  method: string,
  params?: unknown,
): Promise<unknown> {
  const {
    now, call, resolveWorkspace, resolveCreateWorkspace, capabilitiesOf, snapshot, issueTarget,
    requireId, promptsForWorkspace, liveRowOf, liveCardOf, localBoardKey,
    findRow, labelsOf, cardOf, createToken, launchAttempts, startsInFlight,
    recoveriesInFlight, recoveryReceipts, resumesInFlight, discussionsInFlight,
    discussionAttempts, ticketSessionGuard, startClaim, dispatchFacts,
  } = scope;
  switch (method) {
      case WRITE_ALIASES.create: {
        if (!(await capabilitiesOf()).create) throw new WritesNotEnabledError(method);
        const input = (params ?? {}) as Record<string, unknown>;
        const title = typeof input.title === "string" ? input.title.trim() : "";
        if (!title) throw Object.assign(new Error("title is required"), { code: "INVALID_REQUEST" });
        const workspaceId = await resolveCreateWorkspace(input.workspaceId);
        const priority =
          typeof input.priority === "string" ? PRIORITY_TO_NUMBER[input.priority] : undefined;
        const payload = (await call("factory.write.issue.create", {
          workspaceId,
          title,
          // The draft chooses the column; the store status is that column.
          status: typeof input.status === "string" ? input.status : "open",
          ...(priority === undefined ? {} : { priority }),
          ...(typeof input.notes === "string" && input.notes.trim()
            ? { description: input.notes }
            : {}),
          ...(Array.isArray(input.labels)
            ? { labels: input.labels.filter((label): label is string => typeof label === "string") }
            : {}),
          ...(typeof input.agentId === "string" && input.agentId
            ? { assignee: input.agentId }
            : {}),
          ...(typeof input.repository === "string" && input.repository.trim()
            ? {
                repository: input.repository.trim(),
                worktreeMode: input.worktreeMode === "none" ? "none" : "managed",
              }
            : {}),
          ...(input.integrationChoice === "merge" || input.integrationChoice === "pull_request" ||
              input.integrationChoice === "none"
            ? { integrationChoice: input.integrationChoice }
            : {}),
          ...(input.requireVerification === true || input.requireVerification === false
            ? { requireVerification: input.requireVerification }
            : {}),
          ...(input.requireIntegration === true || input.requireIntegration === false
            ? { requireIntegration: input.requireIntegration }
            : {}),
          ...(typeof input.boardId === "string" && input.boardId.trim()
            ? { boardId: input.boardId.trim() }
            : {}),
          // A retried create must reconcile, not duplicate.
          externalRef: `ui:${createToken()}`,
        })) as { result?: { id?: unknown } };
        const createdId = typeof payload?.result?.id === "string" ? payload.result.id : undefined;
        if (!createdId) throw Object.assign(new Error("bd did not return an id"), { code: "INVALID_OUTPUT" });
        await call("factory.viewer.snapshot.refresh", { workspaceId });
        const target = await call("factory.viewer.snapshot.read", { workspaceId });
        return { workspaceId, card: cardOf(target as Parameters<typeof cardOf>[0], createdId) };
      }
      case WRITE_ALIASES.move: {
        // Capability first: a disabled surface reports that, not a param error.
        if (!(await capabilitiesOf()).enabled) throw new WritesNotEnabledError(method);
        const input = (params ?? {}) as {
          id?: unknown;
          status?: unknown;
          expectedStatus?: unknown;
          reason?: unknown;
        };
        const viewIssueId = requireId(input.id);
        // ticket: the column status is the store status, no translation.
        const target = String(input.status);
        const { workspaceId, issueId } = await issueTarget(viewIssueId);
        // The status the person saw is the precondition; a client that does
        // not send it gets the status the store holds now, never a cached row.
        const current =
          typeof input.expectedStatus === "string" && input.expectedStatus
            ? input.expectedStatus
            : (await liveRowOf(workspaceId, issueId)).status;
        const live = await liveCardOf(viewIssueId);
        const held = await snapshot();
        await call("factory.write.issue.status", {
          workspaceId,
          issueId,
          status: target,
          expectedStatus: current,
          ...(typeof input.reason === "string" && input.reason.trim()
            ? { reason: input.reason.trim() }
            : {}),
          ...(target === "in_review" || target === "ready_to_integrate"
            ? {
                ...(live.metadata?.delivery?.revision
                  ? { expectedEvidenceRevision: live.metadata.delivery.revision }
                  : {}),
                ...(held.delivery?.revision
                  ? { expectedPolicyRevision: held.delivery.revision }
                  : {}),
              }
            : {}),
        });
        // The guarded write above is the admission result. A same-status write
        // is deliberately used by cascade delete to revalidate a record before
        // deletion, so a follow-up snapshot failure must not turn that
        // confirmed guard into a failed mutation.
        try {
          const next = await snapshot(true);
          // A move can target a record the visible snapshot does not carry (a
          // filtered-out descendant). The write still succeeded; reporting an
          // absent card lets the caller keep its own view instead of turning a
          // completed move into a NOT_FOUND error.
          const found = findRow(next, viewIssueId);
          return found ? { card: cardOf(next, viewIssueId) } : { card: null };
        } catch {
          return { card: null };
        }
      }
      case WRITE_ALIASES.archive: {
        if (!(await capabilitiesOf()).enabled) throw new WritesNotEnabledError(method);
        const input = (params ?? {}) as {
          id?: unknown;
          archived?: unknown;
          expectedStatus?: unknown;
        };
        const viewIssueId = requireId(input.id);
        const archived = input.archived !== false;
        const { workspaceId, issueId } = await issueTarget(viewIssueId);
        // factory has no archive: archived work is deferred, restoring reopens it.
        const current =
          typeof input.expectedStatus === "string" && input.expectedStatus
            ? input.expectedStatus
            : (await liveRowOf(workspaceId, issueId)).status;
        await call("factory.write.issue.status", {
          workspaceId,
          issueId,
          status: archived ? "deferred" : "open",
          expectedStatus: current,
        });
        const next = await snapshot(true);
        return { card: cardOf(next, viewIssueId) };
      }
      case WRITE_ALIASES.update: {
        const cap = await capabilitiesOf();
        if (!cap.enabled) throw new WritesNotEnabledError(method);
        const input = (params ?? {}) as {
          id?: unknown;
          patch?: unknown;
          expectedStatus?: unknown;
          expectedAssignee?: unknown;
          expectedUpdatedAt?: unknown;
        };
        const viewIssueId = requireId(input.id);
        const patch = (input.patch ?? {}) as Record<string, unknown>;
        const keys = Object.keys(patch);
        if (!keys.length) throw new WritesNotEnabledError(method);
        const { workspaceId, issueId } = await issueTarget(viewIssueId);
        if (typeof input.expectedUpdatedAt === "number") {
          const observed = await liveCardOf(viewIssueId);
          if (observed.updatedAt !== input.expectedUpdatedAt) {
            throw Object.assign(
              new Error("This ticket changed; refresh it before assigning a repository"),
              { code: "CONFLICT", card: observed },
            );
          }
        }

        // Assignment keeps its own command for claim semantics.
        if (keys.length === 1 && keys[0] === "agentId" && typeof patch.agentId === "string") {
          const expected =
            typeof input.expectedAssignee === "string"
              ? input.expectedAssignee
              : (await liveCardOf(viewIssueId)).agentId;
          try {
            // BUSY means the store refused the write before running bd, so the
            // change was not applied and retrying cannot duplicate it.
            await retryFactoryBusy(() =>
              call("factory.write.issue.assign", {
                workspaceId,
                issueId,
                assignee: patch.agentId,
                expectedAssignee: expected ?? "",
              }),
            );
          } catch (error) {
            // A real race: someone claimed or reassigned between the read and
            // the write. Report it as a conflict so the board reloads and the
            // person sees the new holder instead of a raw bd message.
            if (isAssigneeMismatch(error)) {
              await snapshot(true);
              throw Object.assign(
                new Error(
                  "The ticket's assignee changed while it was open; the list was refreshed, review the new holder and try again",
                ),
                { code: "CONFLICT", cause: error },
              );
            }
            throw error;
          }
          // The assignment is persisted. A follow-up read that fails must not
          // turn it into a reported failure and revert the person's change:
          // answer without a card and let the caller reload the canonical one.
          try {
            return { card: await retryFactoryBusy(() => liveCardOf(viewIssueId)) };
          } catch {
            return { card: null };
          }
        }

        const fieldPatch: Record<string, unknown> = {};
        for (const key of ["requireVerification", "requireIntegration"] as const) {
          const value = patch[key];
          if (value === true || value === false || value === null) fieldPatch[key] = value;
        }
        if (typeof patch.title === "string") fieldPatch.title = patch.title;
        if (typeof patch.description === "string") fieldPatch.description = patch.description;
        if (typeof patch.notes === "string") fieldPatch.notes = patch.notes;
        if (typeof patch.worktree === "string") fieldPatch.worktree = patch.worktree;
        if (typeof patch.worktreeBranch === "string") {
          fieldPatch.worktreeBranch = patch.worktreeBranch;
        }
        if (typeof patch.repository === "string") fieldPatch.repository = patch.repository;
        if (typeof patch.parent === "string") fieldPatch.parent = patch.parent;
        if (patch.worktreeMode === "managed" || patch.worktreeMode === "none") {
          fieldPatch.worktreeMode = patch.worktreeMode;
        }
        if (patch.integrationChoice === "merge" || patch.integrationChoice === "pull_request" ||
            patch.integrationChoice === "none" || patch.integrationChoice === "") {
          fieldPatch.integrationChoice = patch.integrationChoice;
        }
        if (typeof patch.workdir === "string") fieldPatch.workdir = patch.workdir;
        if (typeof patch.worktreeBaseRef === "string") {
          fieldPatch.worktreeBaseRef = patch.worktreeBaseRef;
        }
        if (typeof patch.worktreeName === "string") {
          fieldPatch.worktreeName = patch.worktreeName;
        }
        if (typeof patch.manualOnly === "boolean") fieldPatch.manualOnly = patch.manualOnly;
        if (typeof patch.priority === "string" && PRIORITY_TO_NUMBER[patch.priority] !== undefined) {
          fieldPatch.priority = PRIORITY_TO_NUMBER[patch.priority];
        }
        if (Array.isArray(patch.labels)) {
          // The ported editor sends the full list; send only the difference.
          const next = patch.labels.filter((label): label is string => typeof label === "string");
          const current = (await labelsOf(viewIssueId)) ?? [];
          const addLabels = next.filter((label) => !current.includes(label));
          const removeLabels = current.filter((label) => !next.includes(label));
          if (addLabels.length) fieldPatch.addLabels = addLabels;
          if (removeLabels.length) fieldPatch.removeLabels = removeLabels;
        }

        // Position and anything else has no ticket equivalent.
        const wired = new Set([
          "title",
          "description",
          "notes",
          "priority",
          "labels",
          "agentId",
          "worktree",
          "worktreeBranch",
          "repository",
          "parent",
          "worktreeMode",
          "integrationChoice",
          "requireVerification",
          "requireIntegration",
          "workdir",
          "worktreeBaseRef",
          "worktreeName",
          "manualOnly",
        ]);
        if (keys.some((key) => !wired.has(key))) throw new WritesNotEnabledError(method);
        if (!Object.keys(fieldPatch).length) throw new WritesNotEnabledError(method);

        await call("factory.write.issue.update", {
          workspaceId,
          issueId,
          ...(typeof input.expectedUpdatedAt === "number"
            ? { expectedUpdatedAt: input.expectedUpdatedAt }
            : {}),
          expectedStatus:
            typeof input.expectedStatus === "string" && input.expectedStatus
              ? input.expectedStatus
              : (await liveRowOf(workspaceId, issueId)).status,
          patch: fieldPatch,
        });
        return { card: await liveCardOf(viewIssueId) };
      }
      case WRITE_ALIASES.assignCascade: {
        if (!(await capabilitiesOf()).enabled) throw new WritesNotEnabledError(method);
        const input = (params ?? {}) as {
          id?: unknown;
          agentId?: unknown;
          expectedAssignee?: unknown;
          reassignExisting?: unknown;
        };
        const viewIssueId = requireId(input.id);
        if (typeof input.agentId !== "string" || !input.agentId) {
          throw Object.assign(new Error("agentId is required"), { code: "INVALID_REQUEST" });
        }
        const { workspaceId, issueId } = await issueTarget(viewIssueId);
        const expected =
          typeof input.expectedAssignee === "string"
            ? input.expectedAssignee
            : (await liveCardOf(viewIssueId)).agentId;
        try {
          const payload = (await call("factory.write.issue.assignCascade", {
            workspaceId,
            issueId,
            assignee: input.agentId,
            expectedAssignee: expected ?? "",
            ...(input.reassignExisting === true ? { reassignExisting: true } : {}),
          })) as { result?: unknown };
          return { card: await liveCardOf(viewIssueId), cascade: payload?.result ?? null };
        } catch (error) {
          // The epic moved before its own guarded write: nothing cascaded.
          if (isAssigneeMismatch(error)) {
            await snapshot(true);
            throw Object.assign(
              new Error(
                "The epic's assignee changed while it was open; the list was refreshed, review the new holder and try again",
              ),
              { code: "CONFLICT", cause: error },
            );
          }
          throw error;
        }
      }
      case WRITE_ALIASES.dependencyAdd:
      case WRITE_ALIASES.dependencyRemove: {
        if (!(await capabilitiesOf()).enabled) throw new WritesNotEnabledError(method);
        const input = (params ?? {}) as {
          id?: unknown;
          dependsOnId?: unknown;
          type?: unknown;
        };
        const issue = await issueTarget(requireId(input.id));
        const blocker = await issueTarget(requireId(input.dependsOnId));
        if (blocker.workspaceId !== issue.workspaceId) {
          throw Object.assign(new Error("Dependencies must remain inside one store"), {
            code: "CROSS_STORE_DEPENDENCY",
          });
        }
        const removing = method === WRITE_ALIASES.dependencyRemove;
        if (input.type !== undefined && removing) {
          throw Object.assign(new Error("Dependency removal does not accept a type"), {
            code: "INVALID_REQUEST",
          });
        }
        await call(
          removing
            ? "factory.write.issue.dependency.remove"
            : "factory.write.issue.dependency.add",
          {
            workspaceId: issue.workspaceId,
            issueId: issue.issueId,
            dependsOnId: blocker.issueId,
            ...(!removing && typeof input.type === "string" ? { type: input.type } : {}),
          },
        );
        await snapshot(true);
        return { changed: true };
      }
      case WRITE_ALIASES.delete: {
        const cap = await capabilitiesOf();
        if (!cap.enabled || !cap.allowDelete) throw new WritesNotEnabledError(method);
        const input = (params ?? {}) as {
          id?: unknown;
          allowOpenEpicChildren?: unknown;
        };
        const viewIssueId = requireId(input.id);
        const { workspaceId, issueId } = await issueTarget(viewIssueId);
        await call("factory.write.issue.delete", {
          workspaceId,
          issueId,
          confirmation: issueId,
          ...(input.allowOpenEpicChildren === true
            ? { allowOpenEpicChildren: true }
            : {}),
        });
        await snapshot(true);
        return { deleted: true };
      }
  }
  return UNHANDLED_MUTATION;
}
