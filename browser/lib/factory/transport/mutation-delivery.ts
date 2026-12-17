import { WritesNotEnabledError } from "../adapter.ts";
import { retryFactoryBusy } from "../busy-retry.ts";
import {
  isDeliveryRecoveryActionId,
  isPromptRecoveryAction,
} from "../../../../src/shared/delivery-blockers.ts";
import type { ViewerDeliveryRecoveryResult, ViewerDeliveryStatus } from "../types.ts";
import type { DeliveryRecovery } from "../../../../src/shared/contracts.ts";
import { requireIntegrationDispatchAccepted } from "../integration-dispatch.ts";
import {
  WRITE_ALIASES,
  asRecord,
  sourceOverrideOf,
  publishedReadinessReceipt,
  repositoryIdentity,
  publicationWorkspace,
} from "./helpers.ts";
import { UNHANDLED_MUTATION, type MutationControllerScope } from "./mutation-scope.ts";

export async function requestMutationDeliveryMutations(
  scope: MutationControllerScope,
  method: string,
  params?: unknown,
): Promise<unknown> {
  const request = (nestedMethod: string, nestedParams?: unknown) =>
    requestMutationDeliveryMutations(scope, nestedMethod, nestedParams);
  const {
    now, call, capabilitiesOf, snapshot, issueTarget, requireId, liveRowOf,
    liveCardOf, localBoardKey, findRow, cardOf, recoveriesInFlight,
    recoveryReceipts,
  } = scope;
  switch (method) {
      case WRITE_ALIASES.recoverIntegration: {
        const capability = await capabilitiesOf();
        if (!capability.enabled || !capability.delivery?.integration) {
          throw new WritesNotEnabledError(method);
        }
        const id = requireId((params as { id?: unknown } | undefined)?.id);
        const { workspaceId, issueId } = await issueTarget(id);
        const key = JSON.stringify([workspaceId, issueId]);
        const pending = recoveriesInFlight.get(key);
        if (pending) return pending;
        const run = (async () => {
          const live = await liveRowOf(workspaceId, issueId);
          const policyRevision = (await snapshot(true)).delivery?.revision;
          const evidence = live.delivery;
          if (live.status === "closed" && evidence?.integration?.state === "integrated" &&
              evidence.integration.mode === "agent_assisted" && evidence.integration.recovery?.state === "resolved") {
            return { ...evidence.integration.recovery, integrated: true };
          }
          if (!live.assignee || live.status !== "ready_to_integrate" ||
              evidence?.status !== "valid" || !evidence.revision || !policyRevision) {
            throw Object.assign(new Error("Recovery requires a current delivery policy, evidence and assigned ticket"), {
              code: "DELIVERY_BLOCKED",
            });
          }
          const attemptId = evidence.integration?.recovery?.attemptId ?? `dispatch-${evidence.revision}`;
          const request = (expectedEvidenceRevision: string, dispatch?: {
            dispatchToken: string;
            sessionKey: string;
            promptId?: string;
            complete?: boolean;
          } | { complete: true }) => call("factory.write.delivery.recovery", {
            workspaceId, issueId, attemptId, expectedEvidenceRevision,
            expectedStatus: live.status, expectedAssignee: live.assignee,
            expectedPolicyRevision: policyRevision, ...dispatch,
          }) as Promise<{
            recovery?: DeliveryRecovery;
            revision: string;
            repositoryRoot: string;
            sourceBranch?: string;
            blocked?: string;
            state?: "integrated";
          }>;

          const current = await retryFactoryBusy(() => request(evidence.revision!));
          const recovery = current.recovery;
          if (!recovery || !recovery.integrationWorktree || !current.repositoryRoot) {
            throw new Error("Recovery workspace is unavailable");
          }
          if ((recovery.state === "running" || recovery.state === "resolved") && recovery.sessionKey && recovery.promptId) {
            const completed = await retryFactoryBusy(() => request(current.revision, { complete: true }))
              .catch((error: unknown) => {
                // The Gateway may be verifying the same receipt independently.
                if ((error as { code?: string })?.code !== "CONFLICT") throw error;
                return { recovery, blocked: "report_missing", state: undefined };
              });
            const observed = completed.recovery ?? recovery;
            if (completed.state === "integrated") return { ...observed, integrated: true };
            return completed.blocked ? { ...observed, blocked: completed.blocked } : observed;
          }
          const receiptKey = JSON.stringify([workspaceId, issueId, attemptId]);
          const confirm = async (revision: string, sessionKey: string, token: string) => {
            const confirmed = await retryFactoryBusy(() => request(revision, {
              sessionKey, dispatchToken: token, promptId: token,
            }));
            recoveryReceipts.delete(receiptKey);
            return confirmed.recovery;
          };
          if (recovery.dispatch) {
            const { token, sessionKey } = recovery.dispatch;
            if (recoveryReceipts.get(receiptKey) === token) return confirm(current.revision, sessionKey, token);
            return { ...recovery, blocked: "dispatch_pending: Waiting for the Gateway to verify the original recovery prompt." };
          }
          if (recovery.state !== "requested") throw new Error("Recovery is not awaiting dispatch");

          const dispatched = await call("factory.write.ticket.phaseDispatch", {
            workspaceId,
            ticketId: issueId,
            phase: "integration",
            initiator: "manual",
            recovery: {
              action: "integration_recovery",
              readinessRevision: evidence.revision,
            },
            reconcileOnly: true,
          }) as { state: string; sessionKey?: string; code?: string; reason?: string };
          if (dispatched.state !== "accepted") {
            return { ...recovery, blocked: `dispatch_${dispatched.state}: ${dispatched.reason ?? dispatched.code ?? "not accepted"}` };
          }
          const observed = (await retryFactoryBusy(() => request(current.revision))).recovery;
          return observed?.dispatch
            ? { ...observed, blocked: "dispatch_pending: Waiting for the Gateway to verify the original recovery prompt." }
            : observed;
        })();
        recoveriesInFlight.set(key, run);
        try {
          return await run;
        } finally {
          recoveriesInFlight.delete(key);
        }
      }
      case WRITE_ALIASES.deliveryRecover: {
        if (!(await capabilitiesOf()).enabled) throw new WritesNotEnabledError(method);
        const input = (params ?? {}) as {
          id?: unknown;
          action?: unknown;
          blockerCode?: unknown;
        };
        const viewIssueId = requireId(input.id);
        if (!isDeliveryRecoveryActionId(input.action)) {
          throw Object.assign(new Error("Unknown delivery recovery action"), {
            code: "INVALID_REQUEST",
          });
        }
        const action = input.action;
        const blockerCode = typeof input.blockerCode === "string" && input.blockerCode
          ? input.blockerCode
          : undefined;
        const effect: ViewerDeliveryRecoveryResult["effect"] =
          isPromptRecoveryAction(action) ? "prompt" : "read";
        const failure = (error: unknown): { code: string; message: string } => {
          const value = error as { code?: unknown; message?: unknown } | undefined;
          return {
            code: typeof value?.code === "string" && value.code ? value.code : "UNAVAILABLE",
            message: error instanceof Error
              ? error.message
              : typeof value?.message === "string" && value.message
                ? value.message
                : "The recovery request could not be sent",
          };
        };
        const rejected = (error: unknown): ViewerDeliveryRecoveryResult => {
          const fact = failure(error);
          return {
            action,
            outcome: "rejected",
            effect,
            ...(blockerCode ? { blockerCode } : {}),
            feedback: {
              tone: "warning",
              title: "Recovery request refused",
              message: fact.message,
            },
            code: fact.code,
          };
        };

        const { workspaceId, issueId } = await issueTarget(viewIssueId);
        let live: Awaited<ReturnType<typeof liveRowOf>>;
        try {
          live = await liveRowOf(workspaceId, issueId);
        } catch (error) {
          return rejected(error);
        }
        if (!live.assignee) {
          return rejected(Object.assign(
            new Error(`Assign the ticket first: ${issueId} has no assignee now`),
            { code: "UNASSIGNED" },
          ));
        }
        const capability = await capabilitiesOf();
        const current = await snapshot();
        const policyRevision = current.delivery?.status === "initialized"
          ? current.delivery.revision
          : undefined;
        if (!policyRevision) {
          return rejected(Object.assign(
            new Error("The live delivery policy is unavailable; reload the board before recovering"),
            { code: "DELIVERY_BLOCKED" },
          ));
        }

        // Fresh readiness: the action is validated against the facts the
        // gateway sees now, not a cached projection the caller rendered from.
        let observed: ViewerDeliveryStatus;
        try {
          observed = await call("factory.viewer.delivery.status", {
            workspaceId,
            issueId,
            ...(action === "retry_readiness" ? { refresh: true } : {}),
          }) as ViewerDeliveryStatus;
        } catch (error) {
          return rejected(error);
        }
        const observedRevision = typeof observed?.readinessRevision === "string"
          ? observed.readinessRevision
          : "";
        if (!observedRevision) {
          return rejected(Object.assign(
            new Error("The current delivery readiness is unavailable; refresh the board and retry"),
            { code: "DELIVERY_BLOCKED" },
          ));
        }

        let granted: {
          prompt?: unknown;
          readinessRevision?: unknown;
          blockerCodes?: unknown;
        };
        try {
          granted = await call("factory.write.delivery.recover", {
            workspaceId,
            issueId,
            action,
            ...(blockerCode ? { blockerCode } : {}),
            expectedStatus: live.status,
            expectedAssignee: live.assignee,
            expectedReadinessRevision: observedRevision,
            expectedPolicyRevision: policyRevision,
          }) as typeof granted;
        } catch (error) {
          return rejected(error);
        }

        if (action === "retry_readiness") {
          // Safe re-read only: refresh this client's cache and report what
          // the fresh read says. No evidence, requirement or status changed.
          scope.clearDeliveryReads();
          const fresh = await call("factory.viewer.delivery.status", {
            workspaceId,
            issueId,
            refresh: true,
          }).catch(() => undefined) as ViewerDeliveryStatus | undefined;
          const remaining = Array.isArray(fresh?.blockers) ? fresh.blockers.length : undefined;
          return {
            action,
            outcome: "accepted",
            effect: "read",
            ...(blockerCode ? { blockerCode } : {}),
            ...(typeof fresh?.readinessRevision === "string"
              ? { readinessRevision: fresh.readinessRevision }
              : {}),
            feedback: {
              tone: "info",
              title: "Readiness re-read",
              message: remaining === 0
                ? "Readiness refreshed: no blocker remains."
                : remaining === undefined
                  ? "The readiness re-read was requested; refresh the board to see it."
                  : `Readiness refreshed: ${remaining} blocker(s) remain.`,
            },
          };
        }

        const prompt = typeof granted.prompt === "string" && granted.prompt
          ? granted.prompt
          : "";
        if (!prompt) {
          return rejected(Object.assign(
            new Error("The server accepted the action without a prompt; refresh and retry"),
            { code: "DELIVERY_BLOCKED" },
          ));
        }
        const boardKey = localBoardKey(workspaceId, findRow(current, viewIssueId)?.boardKey);
        try {
          const resolved = await call("factory.write.ticket.phaseDispatch", {
            workspaceId,
            ticketId: issueId,
            phase: "recovery",
            initiator: "manual",
            recovery: {
              action,
              ...(blockerCode ? { blockerCode } : {}),
              readinessRevision: observedRevision,
            },
          }) as { state: string; sessionKey?: string; code?: string; reason?: string };
          if (resolved.state !== "accepted" || !resolved.sessionKey) {
            return rejected(Object.assign(new Error(resolved.reason ?? "Recovery dispatch was not accepted"), {
              code: resolved.code ?? "PHASE_DISPATCH_FAILED",
            }));
          }
          return {
            action,
            outcome: "accepted",
            effect: "prompt",
            ...(blockerCode ? { blockerCode } : {}),
            sessionKey: resolved.sessionKey,
            ...(typeof observed.headSha === "string" && observed.headSha
              ? { sha: observed.headSha }
              : {}),
            readinessRevision: observedRevision,
            feedback: {
              tone: "info",
              title: "Recovery request sent",
              message: "The request reached the ticket's session. Evidence stays unchanged until the agent records the required CHECK or REVIEW.",
            },
          } satisfies ViewerDeliveryRecoveryResult;
        } catch (error) {
          const fact = failure(error);
          // A previous accepted request for this episode is not a new send:
          // the ledger's budget/reconciliation refusal means it is running.
          if (fact.code === "DISPATCH_BUDGET_EXHAUSTED" ||
              fact.code === "ORDER_RECONCILIATION_REQUIRED") {
            return {
              action,
              outcome: "running",
              effect: "prompt",
              ...(blockerCode ? { blockerCode } : {}),
              readinessRevision: observedRevision,
              feedback: {
                tone: "info",
                title: "Request already sent",
                message: "A request for this blocker was already sent. Wait for the agent to respond before sending another.",
              },
              code: fact.code,
            };
          }
          return rejected(error);
        }
      }
      case WRITE_ALIASES.requestReview: {
        const capability = await capabilitiesOf();
        if (!capability.enabled || !capability.delivery?.requestReview) throw new WritesNotEnabledError(method);
        const { workspaceId, issueId } = await issueTarget(requireId((params as { id?: unknown } | undefined)?.id));
        const dispatched = await call("factory.write.ticket.phaseDispatch", {
          workspaceId,
          ticketId: issueId,
          phase: "review",
          initiator: "manual",
        }) as { state: string; sessionKey?: string; code?: string; reason?: string };
        if (dispatched.state !== "accepted" || !dispatched.sessionKey) {
          throw Object.assign(new Error(dispatched.reason ?? "Review dispatch was not accepted"), {
            code: dispatched.code ?? "PHASE_DISPATCH_FAILED",
          });
        }
        return { sessionKey: dispatched.sessionKey };
      }
      case WRITE_ALIASES.reviewDecision: {
        const capability = await capabilitiesOf();
        if (!capability.enabled || !capability.delivery?.reviewDecision) throw new WritesNotEnabledError(method);
        const input = (params ?? {}) as Record<string, unknown>;
        const { workspaceId, issueId } = await issueTarget(requireId(input.id));
        return call("factory.write.delivery.review", {
          workspaceId,
          issueId,
          expectedStatus: "in_review",
          expectedSha: input.expectedSha,
          expectedReadinessRevision: input.expectedReadinessRevision,
          result: input.result,
          text: input.text,
        });
      }
      case WRITE_ALIASES.requestChanges: {
        if (!(await capabilitiesOf()).enabled) throw new WritesNotEnabledError(method);
        const input = (params ?? {}) as Record<string, unknown>;
        const { workspaceId, issueId } = await issueTarget(requireId(input.id));
        const moved = await request(WRITE_ALIASES.move, {
          id: input.id,
          status: "in_progress",
          expectedStatus: "in_review",
        });
        if (!moved) throw new Error("The review could not be returned to implementation");
        const dispatched = await call("factory.write.ticket.phaseDispatch", {
          workspaceId,
          ticketId: issueId,
          phase: "recovery",
          initiator: "manual",
          recovery: {
            action: "phase_recovery",
            phase: "requested_changes",
            readinessRevision: input.expectedReadinessRevision,
          },
        }) as { state: string; sessionKey?: string; code?: string; reason?: string };
        if (dispatched.state !== "accepted" || !dispatched.sessionKey) {
          throw Object.assign(new Error(dispatched.reason ?? "Fixes dispatch was not accepted"), {
            code: dispatched.code ?? "PHASE_DISPATCH_FAILED",
          });
        }
        return { moved, sessionKey: dispatched.sessionKey };
      }
      case WRITE_ALIASES.reconcilerConfirm: {
        if (!(await capabilitiesOf()).enabled) throw new WritesNotEnabledError(method);
        const workspaceId = await scope.resolveWorkspace();
        const entries = (params as { entries?: unknown } | undefined)?.entries;
        if (!Array.isArray(entries)) throw new Error("entries must be an array");
        return call("factory.write.delivery.reconciler.confirm", { workspaceId, entries });
      }
      case WRITE_ALIASES.requestVerification: {
        if (!(await capabilitiesOf()).enabled) throw new WritesNotEnabledError(method);
        const viewIssueId = requireId((params as { id?: unknown } | undefined)?.id);
        const { workspaceId, issueId } = await issueTarget(viewIssueId);
        const resolved = await call("factory.write.ticket.phaseDispatch", {
          workspaceId,
          ticketId: issueId,
          phase: "verify",
          initiator: "manual",
        }) as { state: string; sessionKey?: string; sourceSha?: string; code?: string; reason?: string };
        if (resolved.state !== "accepted" || !resolved.sessionKey) {
          throw Object.assign(new Error(resolved.reason ?? "Verification dispatch was not accepted"), { code: resolved.code });
        }
        return { sessionKey: resolved.sessionKey, sha: resolved.sourceSha };
      }
      case WRITE_ALIASES.integrate:
      case WRITE_ALIASES.recordIntegration: {
        const capability = await capabilitiesOf();
        if (!capability.enabled || !capability.delivery?.integration) {
          throw new WritesNotEnabledError(method);
        }
        const input = (params ?? {}) as { id?: unknown; body?: unknown; sourceOverride?: unknown };
        const sourceOverride = sourceOverrideOf(params);
        const viewIssueId = requireId(input.id);
        const card = await liveCardOf(viewIssueId);
        const delivery = card.metadata?.delivery;
        const current = await snapshot(true);
        // Delivery gates are read from progress records (CHECK/REVIEW). The
        // per-ticket legacy evidence record can legitimately be absent; the
        // gateway recomputes readiness from records before integrating.
        if (!current.delivery?.revision || !card.agentId) {
          throw Object.assign(new Error("The delivery policy or the ticket assignee is unavailable"), {
            code: "DELIVERY_BLOCKED",
          });
        }
        const { workspaceId, issueId } = await issueTarget(viewIssueId);
        if ((method === WRITE_ALIASES.integrate || method === WRITE_ALIASES.recordIntegration) &&
            card.status === "ready_to_integrate" && current.delivery.policy?.integrationMode !== "pull_request") {
          const resolved = await call("factory.write.ticket.phaseDispatch", {
            workspaceId,
            ticketId: issueId,
            phase: "integration",
            initiator: "manual",
            ...(method === WRITE_ALIASES.recordIntegration ? { reconcileOnly: true } : {}),
          }) as { state: string; sessionKey?: string; code?: string; reason?: string };
          requireIntegrationDispatchAccepted(resolved);
          return { state: "pending", sessionKey: resolved.sessionKey };
        }
        if (
          current.delivery?.policy?.integrationMode === "pull_request" &&
          !delivery?.publication &&
          !sourceOverride
        ) {
          if (delivery?.status !== "valid" || !delivery.revision) {
            throw Object.assign(new Error("Broker publication requires valid delivery evidence"), {
              code: "DELIVERY_BLOCKED",
            });
          }
          const resolved = await call("factory.write.ticket.phaseDispatch", {
            workspaceId,
            ticketId: issueId,
            phase: "publication",
            initiator: "manual",
          }) as { state: string; sessionKey?: string; agentId?: string; code?: string; reason?: string };
          requireIntegrationDispatchAccepted(resolved);
          const readiness = await call("sessions.github.readiness", { sessionKey: resolved.sessionKey });
          const receipt = publishedReadinessReceipt(readiness);
          if (receipt) {
            const session = await call("sessions.describe", { key: resolved.sessionKey });
            const workspacePath = publicationWorkspace(session);
            if (!workspacePath) {
              throw Object.assign(new Error("The broker publication workspace is unavailable"), {
                code: "DELIVERY_BLOCKED",
              });
            }
            await call("factory.write.delivery.publication", {
              workspaceId,
              issueId,
              expectedStatus: card.status,
              expectedAssignee: card.agentId,
              expectedEvidenceRevision: delivery.revision,
              publishingSession: {
                sessionKey: resolved.sessionKey,
                ...(resolved.agentId ? { agentId: resolved.agentId } : {}),
              },
              requestId: receipt.requestId,
              pullRequestUrl: receipt.url,
              repositoryId: repositoryIdentity(receipt.repository),
              workspacePath,
              branch: receipt.branch,
              sourceSha: receipt.headCommit,
              boundAt: new Date().toISOString(),
            });
            const recorded = (await liveCardOf(viewIssueId)).metadata?.delivery;
            if (recorded?.status === "valid" && recorded.publication) {
              return {
                card: cardOf(await snapshot(true), viewIssueId),
                state: "published",
                sessionKey: resolved.sessionKey,
              };
            }
            throw Object.assign(new Error("The broker publication evidence could not be recorded"), {
              code: "DELIVERY_BLOCKED",
            });
          }
          return {
            card: cardOf(await snapshot(true), viewIssueId),
            state: "pending",
            sessionKey: resolved.sessionKey,
          };
        }
        const integrationCard = await liveCardOf(viewIssueId);
        const integrationEvidence = integrationCard.metadata?.delivery;
        const integrationEvidenceRevision =
          integrationEvidence?.status === "valid" && typeof integrationEvidence.revision === "string"
            ? integrationEvidence.revision
            : "absent";
        if (!integrationCard.agentId) {
          throw Object.assign(new Error("The ticket assignee is unavailable"), {
            code: "DELIVERY_BLOCKED",
          });
        }
        const recoverable = (record: Awaited<ReturnType<typeof liveRowOf>>["delivery"]) =>
          record?.integration?.state === "failed" &&
          record.integration.mode === "direct_merge" &&
          (record.integration.failureCode === "conflict" || record.integration.failureCode === "dirty_target");
        const recoveryEnabled = method === WRITE_ALIASES.integrate && !sourceOverride &&
          current.delivery.policy?.integration?.recovery !== "manual";
        const recover = async () => {
          const requestRecovery = () => request(WRITE_ALIASES.recoverIntegration, { id: viewIssueId }) as
            Promise<(DeliveryRecovery & { blocked?: string; integrated?: boolean }) | undefined>;
          let recovery: Awaited<ReturnType<typeof requestRecovery>>;
          // Retry only a known non-dispatch; an uncertain send is never replayed.
          for (let attempt = 0; attempt < 120; attempt += 1) {
            try {
              recovery = await requestRecovery();
              break;
            } catch (error) {
              if ((error as { code?: string })?.code !== "SESSION_ACTIVE" || attempt === 119) throw error;
              await new Promise<void>((resolve) => setTimeout(resolve, 5_000));
            }
          }
          for (let attempt = 0; attempt < 180 && recovery &&
              (recovery.state === "running" || /^(?:dispatch_pending|report_missing|check_missing|review_missing)/.test(recovery.blocked ?? ""));
              attempt += 1) {
            await new Promise<void>((resolve) => setTimeout(resolve, 5_000));
            recovery = await requestRecovery();
          }
          if (!recovery?.integrated) {
            const reason = recovery?.error ?? recovery?.blocked;
            const message = reason?.startsWith("dispatch_pending:")
              ? "The Gateway could not verify acceptance of the original recovery prompt. The attempt was retained and no second prompt was sent."
              : reason && reason !== "report_missing"
                ? reason
                : "Agent recovery has not completed. The integration attempt was retained.";
            throw Object.assign(new Error(message), { code: "DELIVERY_BLOCKED" });
          }
          return { card: cardOf(await snapshot(true), viewIssueId), recovery };
        };
        if (recoveryEnabled && integrationEvidence?.integration?.state === "failed") {
          const prior = (await liveRowOf(workspaceId, issueId)).delivery;
          if (recoverable(prior)) return recover();
        }
        try {
          await call("factory.write.delivery.integration", {
            workspaceId,
            issueId,
            expectedStatus: integrationCard.status,
            expectedAssignee: integrationCard.agentId,
            expectedEvidenceRevision: integrationEvidenceRevision,
            expectedPolicyRevision: current.delivery.revision,
            title: card.title,
            body: typeof input.body === "string" ? input.body : card.title,
            ...(method === WRITE_ALIASES.recordIntegration ? { reconcileOnly: true } : {}),
            ...(sourceOverride ? { sourceOverride } : {}),
          });
        } catch (error) {
          if (!recoveryEnabled || (error as { code?: string })?.code !== "DELIVERY_BLOCKED") throw error;
          const fresh = (await liveRowOf(workspaceId, issueId)).delivery;
          if (!recoverable(fresh)) throw error;
          return recover();
        }
        return { card: cardOf(await snapshot(true), viewIssueId) };
      }
      case WRITE_ALIASES.land: {
        const capability = await capabilitiesOf();
        if (!capability.enabled || !capability.delivery?.integration) {
          throw new WritesNotEnabledError(method);
        }
        const input = (params ?? {}) as {
          id?: unknown;
          action?: unknown;
          mergeMethod?: unknown;
        };
        const action = input.action;
        if (action !== "ready" && action !== "close" && action !== "merge") {
          throw Object.assign(new Error("Landing action must be ready, close or merge"), {
            code: "INVALID_REQUEST",
          });
        }
        if (action === "merge" && !["merge", "squash", "rebase"].includes(String(input.mergeMethod))) {
          throw Object.assign(new Error("A merge, squash or rebase merge method is required"), {
            code: "INVALID_REQUEST",
          });
        }
        const viewIssueId = requireId(input.id);
        const card = await liveCardOf(viewIssueId);
        const delivery = card.metadata?.delivery;
        const publication = delivery?.status === "valid" ? delivery.publication : undefined;
        if (!publication) {
          throw Object.assign(new Error("An observed broker publication is required before landing"), {
            code: "DELIVERY_BLOCKED",
          });
        }
        const sessionKey = publication.publishingSessionKey;
        const inspect = await call("sessions.github.action", {
          action: "inspect",
          sessionKey,
          publishingSessionKey: sessionKey,
          requestId: publication.requestId,
          expectedHeadCommit: publication.sourceSha,
        }) as Record<string, unknown>;
        if (inspect.publishingSessionKey !== sessionKey) {
          throw Object.assign(new Error("The broker selected another publishing session"), {
            code: "DELIVERY_BLOCKED",
          });
        }
        const observedPublication = asRecord(inspect.publication);
        if (observedPublication && observedPublication.requestId !== publication.requestId) {
          throw Object.assign(new Error("The broker publication receipt changed; re-read the ticket"), {
            code: "CONFLICT",
          });
        }
        let state = typeof inspect.state === "string" ? inspect.state : "unknown";
        let headCommit = typeof inspect.headCommit === "string" ? inspect.headCommit : "";
        if (!/^[a-f0-9]{40}$/.test(headCommit)) {
          throw Object.assign(new Error("The broker did not return a current pull-request head"), {
            code: "DELIVERY_BLOCKED",
          });
        }
        const invoke = async (selectedAction: "ready" | "close" | "merge") => {
          const result = await call("sessions.github.action", {
            action: selectedAction,
            sessionKey,
            publishingSessionKey: sessionKey,
            requestId: publication.requestId,
            expectedHeadCommit: headCommit,
            ...(selectedAction === "merge" ? { mergeMethod: input.mergeMethod } : {}),
          }) as Record<string, unknown>;
          state = typeof result.state === "string" ? result.state : state;
          headCommit = typeof result.headCommit === "string" ? result.headCommit : headCommit;
          return result;
        };
        if (action === "ready") {
          if (state === "draft") await invoke("ready");
          else if (state !== "open") throw new Error(`The pull request cannot be readied from ${state} state`);
        } else if (action === "close") {
          if (state === "merged") throw new Error("The merged pull request cannot be closed");
          if (state !== "closed") await invoke("close");
        } else {
          if (state === "closed") throw new Error("The pull request was closed without merge");
          if (state === "draft") await invoke("ready");
          if (state !== "merged") await invoke("merge");
        }

        if (action === "merge") {
          const { workspaceId, issueId } = await issueTarget(viewIssueId);
          const policy = (await snapshot(true)).delivery;
          await call("factory.write.delivery.integration", {
            workspaceId,
            issueId,
            expectedStatus: card.status,
            expectedAssignee: card.agentId,
            expectedEvidenceRevision: delivery!.revision,
            expectedPolicyRevision: policy?.revision,
            title: card.title,
            body: card.title,
          });
        }
        return { card: cardOf(await snapshot(true), viewIssueId), state };
      }
  }
  return UNHANDLED_MUTATION;
}
