import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { readDeliveryEvidenceMetadata, serializeDeliveryEvidence } from "../delivery/delivery-evidence.ts";
import { advanceDeliveryRecovery, RecoveryVerificationError, verifyDeliveryRecovery } from "../delivery/delivery-recovery.ts";
import { isBusyPolicyRead, readDeliveryPolicy } from "../delivery/delivery-policy.ts";
import { deliveryEvidenceRevision } from "../delivery/delivery-transitions.ts";
import {
  allowedDeliveryRecoveryActions,
  buildBlockerRecoveryPrompt,
  deliveryBlockerViews,
  deliveryReadinessRevision,
  isDeliveryRecoveryActionId,
  isPromptRecoveryAction,
  nonCodeReadinessRevision,
  type DeliveryBlockerContext,
  type DeliveryRecoveryActionId,
  type DeliveryRecoveryCapabilities,
} from "../../shared/delivery-blockers.ts";
import { deliveryActor } from "../../shared/delivery-actors.ts";
import {
  latestDeliveryRecord,
  latestIntegrationCheck,
  latestRecoveryReport,
  parseDeliveryRecords,
  resolveDeliveryRecords,
} from "../../shared/delivery-records.ts";
import type { FactoryViewerCaller, FactoryViewerGatewayOptions } from "./contracts.ts";
import type { WriteContext } from "./context.ts";
import type { DeliveryState } from "./delivery-state.ts";
import {
  ViewerFailure,
  assertAllowed,
  assertKeys,
  hasWriteScope,
  isRecord,
  mapWriteFailure,
  publicFailure,
  readIssueId,
} from "./rpc.ts";

export function createDeliveryRecoveryWorkflows(
  context: WriteContext,
  delivery: DeliveryState,
) {
  const { options, schemaVersion, authorizer, requireWritableWorkspace, writer } = context;
  const { repository, snapshots } = options;
  const {
    requirementsFor,
    readTaskVerification,
    readDeliveryReadiness,
    requirementSourceOfRow,
    readReviewAgentCapability,
  } = delivery;
  const activeRecoveryWrites = new Set<string>();

  const completionStore = options.recoveryCompletionStore;
  const recoveryCompletionJobs = new Map<string, NodeJS.Timeout>();
  const activeCompletions = new Set<Promise<void>>();
  let completionStopped = false;
  const completionKey = (params: Record<string, unknown>) =>
    createHash("sha256").update(JSON.stringify([params.workspaceId, params.issueId, params.attemptId])).digest("hex");

  const followRecovery = (params: Record<string, unknown>, caller: FactoryViewerCaller) => {
    const interval = options.recoveryCompletionIntervalMs;
    const key = completionKey(params);
    if (!interval || completionStopped || recoveryCompletionJobs.has(key)) return;
    const { workspaceId, issueId, attemptId, expectedStatus, expectedAssignee, expectedPolicyRevision,
      sessionKey, promptId, dispatchToken } = params;
    const guards = { workspaceId, issueId, attemptId, expectedStatus, expectedAssignee, expectedPolicyRevision };
    const deadline = Date.now() + 15 * 60_000;
    const finish = async () => {
      await completionStore?.delete(key);
      recoveryCompletionJobs.delete(key);
    };
    const tick = async () => {
      try {
        await requireWritableWorkspace(guards, caller);
        const show = await repository.readFresh(workspaceId as string, { command: "show", id: issueId as string });
        if (!show.ok) throw new ViewerFailure("UNAVAILABLE", "The recovery ticket could not be read");
        const row = Array.isArray(show.value) ? show.value[0] : undefined;
        const evidence = readDeliveryEvidenceMetadata(isRecord(row) ? row.metadata : undefined);
        const recovery = evidence.status === "valid" ? evidence.evidence.integration?.recovery : undefined;
        if (!isRecord(row) || row.status !== expectedStatus || !recovery ||
            recovery.attemptId !== attemptId || recovery.state === "failed") {
          await finish();
          return;
        }
        const expectedEvidenceRevision = deliveryEvidenceRevision(evidence);
        if (recovery.state === "requested" && dispatchToken && recovery.dispatch?.token === dispatchToken &&
            recovery.dispatch?.sessionKey === sessionKey) {
          // A reservation is not proof of acceptance. Confirm only after
          // receiving a client receipt or observing the original run.
          if (promptId || await options.observeRecoveryRun?.(dispatchToken as string)) {
            await writeRecovery({
              ...guards, expectedEvidenceRevision, sessionKey, promptId: dispatchToken, dispatchToken,
            }, caller);
          }
        } else if (recovery.sessionKey === sessionKey && recovery.promptId === (promptId ?? dispatchToken)) {
          const completed = await writeRecovery({ ...guards, expectedEvidenceRevision, complete: true }, caller);
          snapshots.invalidate(workspaceId as string);
          if (("state" in completed && completed.state === "integrated") ||
              "blocked" in completed && !/^(report_missing|check_missing|review_missing)/.test(String(completed.blocked))) {
            await finish();
            return;
          }
        } else {
          await finish();
          return;
        }
      } catch (error) {
        const failure = publicFailure(error);
        const concurrent = failure.code === "CONFLICT" &&
          (failure.message === "A recovery write is already in progress" ||
           failure.message === "Recovery attempt or delivery evidence changed");
        if (failure.code !== "BUSY" && failure.code !== "UNAVAILABLE" && !concurrent) {
          options.log?.warn(`Factory recovery completion stopped: ${failure.message}`);
          await finish();
          return;
        }
      }
      if (!completionStopped && Date.now() < deadline) schedule();
      else recoveryCompletionJobs.delete(key);
    };
    const schedule = () => {
      recoveryCompletionJobs.set(key, setTimeout(() => {
        const run = tick().catch((error: unknown) => {
          recoveryCompletionJobs.delete(key);
          options.log?.warn(`Factory recovery completion could not be retained: ${publicFailure(error).message}`);
        });
        activeCompletions.add(run);
        void run.then(() => activeCompletions.delete(run));
      }, interval).unref());
    };
    schedule();
  };

  options.registerRecoveryCompletion?.(async () => {
    completionStopped = false;
    for (const { key, value } of await completionStore?.entries() ?? []) {
      if (!isRecord(value) || !isRecord(value.params) || !Array.isArray(value.scopes) ||
          !value.scopes.every((scope): scope is string => typeof scope === "string") ||
          typeof value.params.dispatchToken !== "string" ||
          (value.params.promptId !== undefined && value.params.promptId !== value.params.dispatchToken) ||
          typeof value.params.sessionKey !== "string" || completionKey(value.params) !== key) continue;
      const caller = { scopes: value.scopes };
      if (hasWriteScope(caller)) followRecovery(value.params, caller);
    }
  }, async () => {
    completionStopped = true;
    for (const timer of recoveryCompletionJobs.values()) clearTimeout(timer);
    await Promise.all(activeCompletions);
    recoveryCompletionJobs.clear();
  });

  const writeRecovery = async (params: Record<string, unknown>, caller: FactoryViewerCaller) => {
    assertKeys(params, [
      "workspaceId", "issueId", "expectedStatus", "expectedAssignee",
      "expectedEvidenceRevision", "expectedPolicyRevision", "attemptId", "reset",
      "dispatchToken", "sessionKey", "promptId", "complete",
    ]);
    const workspaceId = await requireWritableWorkspace(params, caller);
    const issueId = readIssueId(params, "issueId");
    const { attemptId, expectedAssignee, expectedStatus } = params;
    const reset = params.reset === true;
    const { dispatchToken, sessionKey, promptId } = params;
    const dispatch = dispatchToken !== undefined || sessionKey !== undefined || promptId !== undefined;
    if (dispatch && (reset || typeof dispatchToken !== "string" ||
        !/^[A-Za-z0-9_-]{1,80}$/.test(dispatchToken) ||
        typeof sessionKey !== "string" || !sessionKey.trim() || sessionKey.length > 512 ||
        (promptId !== undefined && promptId !== dispatchToken))) {
      throw new ViewerFailure("INVALID_REQUEST", "Recovery dispatch requires a token and session, and a matching prompt ID to confirm");
    }

    if (typeof attemptId !== "string" || !/^[A-Za-z0-9_-]{1,80}$/.test(attemptId) ||
        typeof expectedAssignee !== "string" || !expectedAssignee ||
        typeof expectedStatus !== "string" || !expectedStatus ||
        typeof params.expectedEvidenceRevision !== "string" ||
        typeof params.expectedPolicyRevision !== "string" ||
        (params.reset !== undefined && typeof params.reset !== "boolean") ||
        (params.complete !== undefined && typeof params.complete !== "boolean") ||
        (params.complete === true && (reset || dispatch))) {
      throw new ViewerFailure("INVALID_REQUEST", "Recovery requires an attempt ID and observed delivery guards");
    }
    const key = JSON.stringify([workspaceId, issueId]);
    if (activeRecoveryWrites.has(key)) {
      throw new ViewerFailure("CONFLICT", "A recovery write is already in progress");
    }
    activeRecoveryWrites.add(key);
    try {
      const observe = async () => {
        // Bypass viewer fallback caches for write preconditions.
        const policy = await readDeliveryPolicy({ read: repository.readFresh }, workspaceId);
        if (!policy.ok) {
          throw isBusyPolicyRead(policy)
            ? new ViewerFailure("BUSY", "The board is busy; retrying")
            : new ViewerFailure("UNAVAILABLE", "The delivery policy could not be read");
        }
        const show = await repository.readFresh(workspaceId, { command: "show", id: issueId });
        if (!show.ok) throw new ViewerFailure("UNAVAILABLE", "The recovery ticket could not be read");
        const row = Array.isArray(show.value) ? show.value[0] : undefined;
        if (!isRecord(row)) throw new ViewerFailure("NOT_FOUND", "Issue not found");
        if ((row.status !== expectedStatus && !(params.complete === true && row.status === "closed")) ||
            row.assignee !== expectedAssignee ||
            policy.state.status !== "initialized" ||
            policy.state.revision !== params.expectedPolicyRevision) {
          throw new ViewerFailure("CONFLICT", "Ticket ownership, status or delivery policy changed");
        }
        if (!reset && (expectedStatus !== "ready_to_integrate" ||
            policy.state.policy.integration.recovery === "manual")) {
          throw new ViewerFailure("DELIVERY_BLOCKED", "Agent recovery is not enabled for this ticket");
        }
        const evidence = readDeliveryEvidenceMetadata(row.metadata);
        if (evidence.status !== "valid" || !evidence.evidence.integration ||
            !evidence.evidence.repository.root) {
          throw new ViewerFailure("DELIVERY_BLOCKED", "Recovery has no valid integration evidence");
        }
        return {
          evidence, row, policy: policy.state,
          integration: evidence.evidence.integration,
          repositoryRoot: evidence.evidence.repository.root,
          revision: deliveryEvidenceRevision(evidence),
        };
      };
      const initial = await observe();
      const existing = initial.integration.recovery;
      if (existing && existing.attemptId !== attemptId) {
        throw new ViewerFailure("CONFLICT", "A different recovery attempt is already recorded");
      }
      const reusable = !reset && existing && existing.policyRevision === params.expectedPolicyRevision &&
          existing.state !== "failed" && initial.integration.state === "failed" &&
          (initial.integration.failureCode === "conflict" || initial.integration.failureCode === "dirty_target") &&
          existing.sourceSha === initial.integration.sourceSha &&
          existing.targetSha === initial.evidence.evidence.target.expectedBaseSha &&
          existing.targetBranch === initial.integration.targetBranch;
      const result = (recovery: typeof existing | null, duplicate: boolean, revision = initial.revision) => ({
        schemaVersion, workspaceId, recovery, duplicate, revision,
        repositoryRoot: initial.repositoryRoot,
        sourceBranch: initial.evidence.evidence.worktree?.branch,
      });
      if (params.complete === true) {
        if (existing && initial.integration.state === "integrated" &&
            initial.integration.mode === "agent_assisted" && existing.state === "resolved" &&
            existing.resultSha === initial.integration.resultingSha) {
          return { ...result(existing, true), state: "integrated" };
        }
        if (initial.row.status !== expectedStatus || !reusable || !existing || !existing.sessionKey || !existing.promptId ||
            !["running", "resolved"].includes(existing.state) ||
            initial.revision !== params.expectedEvidenceRevision) {
          throw new ViewerFailure("CONFLICT", "Recovery attempt or delivery evidence changed");
        }
        const comments = await repository.readFresh(workspaceId, { command: "comments", id: issueId });
        if (!comments.ok || !Array.isArray(comments.value)) {
          throw new ViewerFailure("UNAVAILABLE", "Recovery comments are unavailable");
        }
        const rows = comments.value.filter(isRecord).flatMap((comment) =>
          typeof comment.id === "string" && typeof comment.text === "string" && typeof comment.created_at === "string"
            ? [{
                id: comment.id,
                text: comment.text,
                created_at: comment.created_at,
                ...(typeof comment.author === "string" && comment.author ? { author: comment.author } : {}),
              }]
            : [],
        );
        // One completion record: a CHECK for the merge commit. A RECOVERY
        // report from an in-flight legacy attempt still wins, so old attempts
        // reconcile unchanged.
        const report = latestRecoveryReport(rows, existing.requestedAt) ??
          latestIntegrationCheck(rows, existing.requestedAt, [existing.sourceSha, existing.targetSha]);
        if (!report) return { ...result(existing, true), blocked: "report_missing" };
        let resultSha: string | undefined;
        let error: string | undefined;
        try {
          if (report.result !== "OK") throw new RecoveryVerificationError("invalid_result", "Recovery reported failure");
          resultSha = await repository.resolveDeliveryCommit({ repositoryRoot: initial.repositoryRoot, revision: report.sha });
          await verifyDeliveryRecovery({
            repository: initial.repositoryRoot, worktreesRoot: deliveryRecoveryRoot(options, workspaceId),
            ticketId: issueId, recovery: existing, resultSha,
            allowTargetResult: existing.state === "resolved" && !existing.error && existing.resultSha === resultSha,
          });
        } catch (cause) {
          error = cause instanceof RecoveryVerificationError ? `${cause.code}: ${cause.message}` : "invalid_result: Recovery commit could not be verified";
        }
        if (existing.resultSha && resultSha && existing.resultSha.toLowerCase() !== resultSha.toLowerCase()) {
          throw new ViewerFailure("CONFLICT", "Recovery attempt already recorded a different result");
        }
        const parsed = parseDeliveryRecords(rows);
        const resolved = await resolveDeliveryRecords(parsed.records, (revision) =>
          repository.resolveDeliveryCommit({ repositoryRoot: initial.repositoryRoot, revision }),
        );
        const check = resultSha ? latestDeliveryRecord(resolved.records, "check", resultSha) : undefined;
        const review = resultSha ? latestDeliveryRecord(resolved.records, "review", resultSha) : undefined;
        const recovery = error
          ? { ...existing, state: "failed" as const, ...(resultSha ? { resultSha } : {}), error }
          : { ...existing, state: "resolved" as const, resultSha: resultSha!,
              error: check?.result === "OK"
                ? initial.policy.policy.review.required && review?.result !== "OK"
                  ? "review_missing: The recovery result requires a successful REVIEW"
                  : undefined
                : check
                ? "check_failed: The latest CHECK for the recovery result failed"
                : "check_missing: A successful CHECK for the recovery result is required" };
        const duplicate = existing.state === recovery.state && existing.resultSha === recovery.resultSha &&
            existing.error === recovery.error;
        await assertAllowed(authorizer, caller, workspaceId);
        if ((await observe()).revision !== initial.revision) {
          throw new ViewerFailure("CONFLICT", "Recovery evidence changed during verification");
        }
        const evidence = serializeDeliveryEvidence({
          ...initial.evidence.evidence, integration: { ...initial.integration, recovery },
        }, initial.evidence.raw);
        if (!duplicate) {
          const written = await writer.write(workspaceId, {
            kind: "delivery", id: issueId, evidence,
            expectedStatus: expectedStatus as never, expectedAssignee,
          });
          if (!written.ok) mapWriteFailure(written.error);
        }
        const revision = duplicate ? initial.revision : deliveryEvidenceRevision(readDeliveryEvidenceMetadata({ openclawDelivery: evidence }));
        if (recovery.error) return { ...result(recovery, duplicate, revision), blocked: recovery.error };
        const coordinator = options.integrationCoordinator;
        if (!coordinator) return { ...result(recovery, duplicate, revision), blocked: "integration_unavailable: Integration coordinator is unavailable" };
        return coordinator.serializeTarget(initial.evidence.evidence.repository.id, recovery.targetBranch, async () => {
          const current = await observe();
          if (current.revision !== revision) throw new ViewerFailure("CONFLICT", "Recovery evidence changed before integration");
          const source = await readDeliveryReadiness(workspaceId, issueId, current.row, current.policy);
          if (!source.worktreeClean || source.headSha !== recovery.sourceSha ||
              source.repositoryId !== current.evidence.evidence.repository.id ||
              source.repositoryRoot !== current.repositoryRoot ||
              source.targetBranch !== recovery.targetBranch ||
              (source.requirements?.verification !== false && source.check?.result !== "OK") ||
              (current.policy.policy.review.required &&
                (source.review?.result !== "OK" || current.policy.policy.review.independent))) {
            throw new ViewerFailure("DELIVERY_BLOCKED", "The original source or its verification changed during recovery");
          }
          await assertAllowed(authorizer, caller, workspaceId);
          await advanceDeliveryRecovery({
            repository: current.repositoryRoot, worktreesRoot: deliveryRecoveryRoot(options, workspaceId),
            ticketId: issueId, recovery, resultSha: recovery.resultSha!,
            allowTargetResult: duplicate && existing.state === "resolved" && !existing.error,
          });
          const integrated = serializeDeliveryEvidence({
            ...current.evidence.evidence,
            integration: {
              mode: "agent_assisted", state: "integrated", targetBranch: recovery.targetBranch,
              sourceSha: recovery.sourceSha, resultingSha: recovery.resultSha,
              integratedAt: new Date().toISOString(), recovery,
            },
          }, current.evidence.raw);
          const written = await writer.write(workspaceId, {
            kind: "delivery", id: issueId, evidence: integrated, status: "closed",
            expectedStatus: expectedStatus as never, expectedAssignee,
          });
          if (!written.ok) mapWriteFailure(written.error);
          return { ...result(recovery, false, deliveryEvidenceRevision(readDeliveryEvidenceMetadata({ openclawDelivery: integrated }))), state: "integrated" };
        });
      }
      if (dispatch) {
        if (!reusable || !existing) {
          throw new ViewerFailure("CONFLICT", "Recovery attempt changed before dispatch");
        }
        if (promptId && existing.state === "running" && existing.promptId === promptId &&
            existing.sessionKey === sessionKey) {
          followRecovery(params, caller);
          return result(existing, true);
        }
        if (initial.revision !== params.expectedEvidenceRevision || existing.state !== "requested") {
          throw new ViewerFailure("CONFLICT", "Recovery dispatch state changed");
        }
        const reservation = existing.dispatch;
        if (promptId ? reservation?.token !== dispatchToken || reservation?.sessionKey !== sessionKey : reservation) {
          throw new ViewerFailure("CONFLICT", "A recovery prompt is already reserved or the receipt does not match");
        }
        const recovery = promptId
          ? { ...existing, state: "running" as const, dispatch: undefined, sessionKey: sessionKey as string, promptId: promptId as string }
          : { ...existing, dispatch: { token: dispatchToken as string, sessionKey: sessionKey as string } };
        await assertAllowed(authorizer, caller, workspaceId);
        if ((await observe()).revision !== initial.revision) {
          throw new ViewerFailure("CONFLICT", "Recovery evidence changed during dispatch");
        }
        const evidence = serializeDeliveryEvidence({
          ...initial.evidence.evidence,
          integration: { ...initial.integration, recovery },
        }, initial.evidence.raw);
        const trackCompletion = Boolean(promptId || options.observeRecoveryRun);
        if (trackCompletion && completionStore) {
          await completionStore.register(completionKey(params), {
            params: { workspaceId, issueId, attemptId, expectedStatus, expectedAssignee,
              expectedPolicyRevision: params.expectedPolicyRevision, sessionKey, dispatchToken,
              ...(promptId ? { promptId } : {}) },
            scopes: caller.scopes,
          });
          if (promptId) followRecovery(params, caller);
        }
        const written = await writer.write(workspaceId, {
          kind: "delivery", id: issueId, evidence,
          expectedStatus: expectedStatus as never, expectedAssignee,
        });
        if (!written.ok) mapWriteFailure(written.error);
        if (trackCompletion) followRecovery(params, caller);
        return result(recovery, false, deliveryEvidenceRevision(readDeliveryEvidenceMetadata({ openclawDelivery: evidence })));
      }
      if (reusable) {
        if (existing.promptId && existing.sessionKey) {
          followRecovery({ ...params, sessionKey: existing.sessionKey, promptId: existing.promptId }, caller);
        }
        return result(existing, true);
      }
      if (initial.revision !== params.expectedEvidenceRevision || (!reset && existing)) {
        throw new ViewerFailure("CONFLICT", "Delivery evidence changed; re-read or reset the attempt");
      }
      if (reset && !existing) {
        return { schemaVersion, workspaceId, recovery: null, duplicate: true };
      }

      const worktreesRoot = deliveryRecoveryRoot(options, workspaceId);
      let created;
      const cleanup = async (recovery: NonNullable<typeof existing>) => {
        if (!recovery.integrationWorktree) return;
        await repository.cleanupDeliveryRecovery({
          repository: initial.repositoryRoot, worktreesRoot, ticketId: issueId, recovery,
        });
      };
      if (!reset) {
        try {
          created = await repository.createDeliveryRecovery({
            ticketId: issueId, attemptId, evidence: initial.evidence.evidence, worktreesRoot,
          });
        } catch (error) {
          throw new ViewerFailure("DELIVERY_BLOCKED", error instanceof Error ? error.message : "Recovery setup failed");
        }
      }

      if (reset && existing) {
        try {
          await cleanup(existing);
        } catch {
          throw new ViewerFailure("DELIVERY_BLOCKED", "Recovery workspace could not be safely removed; the attempt was retained");
        }
      }
      let current;
      try {
        await assertAllowed(authorizer, caller, workspaceId);
        current = await observe();
        if (current.revision !== initial.revision) {
          throw new ViewerFailure("CONFLICT", "Delivery evidence changed while preparing recovery");
        }
      } catch (error) {
        if (created) await cleanup(created);
        throw error;
      }
      const recovery = created
        ? { ...created, policyRevision: params.expectedPolicyRevision }
        : undefined;
      // Keep the native status/assignee guard; bd does not atomically guard
      // evidence or policy against writers outside this Gateway.
      const evidence = serializeDeliveryEvidence({
        ...current.evidence.evidence,
        integration: { ...current.integration, recovery },
      }, current.evidence.raw);
      const written = await writer.write(workspaceId, {
        kind: "delivery",
        id: issueId,
        evidence,
        expectedStatus: expectedStatus as never,
        expectedAssignee,
      });
      if (!written.ok) {
        // An unavailable result may have committed; preserve the workspace.
        if (created && ["conflict", "invalid_request", "queue_full", "queue_timeout"].includes(written.error.code)) {
          await cleanup(created);
        }
        mapWriteFailure(written.error);
      }
      return result(recovery ?? null, false, deliveryEvidenceRevision(readDeliveryEvidenceMetadata({ openclawDelivery: evidence })));
    } finally {
      activeRecoveryWrites.delete(key);
    }
  };
  // Guarded recovery for a delivery blocker. This method
  // authorizes one blocker-specific effect for the exact ticket the caller
  // observed; it never writes evidence, requirements, status or metadata.
  const writeDeliveryRecover = async (
    params: Record<string, unknown>,
    caller: FactoryViewerCaller,
  ) => {
    assertKeys(params, [
      "workspaceId", "issueId", "action", "blockerCode",
      "expectedStatus", "expectedAssignee",
      "expectedReadinessRevision", "expectedPolicyRevision",
    ]);
    const workspaceId = await requireWritableWorkspace(params, caller);
    const issueId = readIssueId(params, "issueId");
    if (!isDeliveryRecoveryActionId(params.action)) {
      throw new ViewerFailure("INVALID_REQUEST", "Unknown delivery recovery action");
    }
    const action: DeliveryRecoveryActionId = params.action;
    const blockerCode = params.blockerCode;
    if (blockerCode !== undefined &&
        (typeof blockerCode !== "string" || !/^[a-z0-9_]{1,80}$/.test(blockerCode))) {
      throw new ViewerFailure("INVALID_REQUEST", "blockerCode must be a stable blocker id");
    }
    for (const key of [
      "expectedStatus", "expectedAssignee",
      "expectedReadinessRevision", "expectedPolicyRevision",
    ] as const) {
      if (typeof params[key] !== "string" || !(params[key] as string)) {
        throw new ViewerFailure("INVALID_REQUEST", `${key} is required`);
      }
    }

    // Fresh observation: a rendering read may be cached, an action that
    // messages an agent must judge the store as it is now.
    const policy = await readDeliveryPolicy({ read: repository.readFresh }, workspaceId);
    if (!policy.ok) {
      throw isBusyPolicyRead(policy)
        ? new ViewerFailure("BUSY", "The board is busy; retrying")
        : new ViewerFailure("UNAVAILABLE", "The delivery policy could not be read", "delivery_policy_unavailable");
    }
    if (policy.state.status !== "initialized") {
      throw new ViewerFailure(
        "DELIVERY_BLOCKED",
        "The store delivery policy is not initialized",
        "delivery_policy_unavailable",
      );
    }
    const show = await repository.readFresh(workspaceId, { command: "show", id: issueId });
    if (!show.ok) throw new ViewerFailure("UNAVAILABLE", "The ticket could not be read");
    const row = Array.isArray(show.value) ? show.value[0] : undefined;
    if (!isRecord(row)) throw new ViewerFailure("NOT_FOUND", "Issue not found");
    if (row.status !== params.expectedStatus) {
      throw new ViewerFailure(
        "CONFLICT",
        `The ticket is now ${String(row.status)}; re-read it before recovering`,
      );
    }
    if (row.assignee !== params.expectedAssignee) {
      throw new ViewerFailure("CONFLICT", "The ticket assignee changed; re-read it before recovering");
    }
    if (typeof row.assignee !== "string" || !row.assignee) {
      throw new ViewerFailure("UNASSIGNED", "Assign the ticket before recovering its delivery");
    }
    if (policy.state.revision !== params.expectedPolicyRevision) {
      throw new ViewerFailure("CONFLICT", "The delivery policy changed; re-read it before recovering");
    }

    const requirements = await requirementsFor(
      workspaceId,
      requirementSourceOfRow(row),
      policy.state,
    );
    const capabilities: DeliveryRecoveryCapabilities = {
      writesEnabled: Boolean(options.writer),
      sessionsEnabled: Boolean(options.writer),
      reviewAgent: await readReviewAgentCapability(),
      sourceRecovery: Boolean(options.deliveryEvidenceHost?.listWorktrees),
    };
    let blockerCodes: string[];
    let readinessRevision: string;
    let headSha: string | undefined;
    let readinessReadError: { code: string; message: string } | undefined;
    if (requirements.diagnostic) {
      blockerCodes = ["invalid_delivery_requirements"];
      readinessRevision = nonCodeReadinessRevision({
        integration: requirements.integration,
        verification: requirements.verification,
        verified: false,
        diagnostic: requirements.diagnostic,
      });
    } else if (!requirements.integration) {
      const verified = !requirements.verification ||
        (await readTaskVerification(workspaceId, issueId));
      blockerCodes = requirements.verification && !verified ? ["task_verification_missing"] : [];
      readinessRevision = nonCodeReadinessRevision({
        integration: false,
        verification: requirements.verification,
        verified,
      });
    } else {
      try {
        const readiness = await readDeliveryReadiness(
          workspaceId, issueId, row, policy.state, undefined, requirements,
        );
        blockerCodes = [...readiness.blockers];
        headSha = readiness.headSha;
        readinessRevision = deliveryReadinessRevision({
          headSha: readiness.headSha,
          targetSha: readiness.targetSha,
          worktreeClean: readiness.worktreeClean,
          ...(readiness.check ? { check: readiness.check } : {}),
          ...(readiness.staleCheck ? { staleCheck: readiness.staleCheck } : {}),
          ...(readiness.review ? { review: readiness.review } : {}),
          ...(readiness.agentReview ? { agentReview: readiness.agentReview } : {}),
          ...(readiness.humanReview ? { humanReview: readiness.humanReview } : {}),
          ...(readiness.effectiveReview ? { effectiveReview: readiness.effectiveReview } : {}),
          reviewRound: readiness.reviewRound,
          ...(readiness.reviewMaxRounds !== undefined
            ? { reviewMaxRounds: readiness.reviewMaxRounds }
            : {}),
          rejectedReviews: readiness.rejectedReviews,
          ...(readiness.staleReview ? { staleReview: readiness.staleReview } : {}),
          blockers: readiness.blockers,
          requirements,
        });
      } catch (error) {
        // A readable blocker is state, not a failed call. It still supports a
        // session continuation and a safe readiness retry; no other effect is
        // advertised for it.
        if (!(error instanceof ViewerFailure) || !error.blockerCode) throw error;
        blockerCodes = [error.blockerCode];
        readinessRevision = `blocked|${error.blockerCode}`;
        readinessReadError = { code: error.code, message: error.message };
      }
    }
    if (readinessRevision !== params.expectedReadinessRevision) {
      throw new ViewerFailure(
        "CONFLICT",
        "The delivery readiness changed; re-read the ticket before recovering",
      );
    }

    const context: DeliveryBlockerContext = {
      status: String(row.status),
      assignee: row.assignee,
      ...(headSha ? { headSha } : {}),
      requirements,
      reviewRequired: requirements.review,
      reviewReviewer: policy.state.policy.review.reviewer,
      integrationMode: requirements.mode,
      targetBranch: policy.state.policy.targetBranch,
      capabilities,
    };
    // Only the safe, ungated re-read is always accepted; every effective
    // action must be one the live blocker and host capability advertise.
    if (action !== "retry_readiness" &&
        !allowedDeliveryRecoveryActions(blockerCodes, context).includes(action)) {
      throw new ViewerFailure(
        "ACTION_NOT_APPLICABLE",
        `${action} does not resolve the current blocker (${blockerCodes.join(", ") || "none"})`,
      );
    }
    const role = action === "request_review"
      ? "reviewer"
      : action === "request_integration" ? "integrator" : "primary";
    const configuredAgent = role === "reviewer"
      ? policy.state.policy.review.agent
      : role === "integrator" ? policy.state.policy.integration.agent : undefined;
    const configuredAgentId = configuredAgent?.trim();
    const previewAgentId = configuredAgentId && configuredAgentId !== "inherit"
      ? configuredAgentId
      : row.assignee;
    const evidence = readDeliveryEvidenceMetadata(row.metadata);
    const roleSession = evidence.status === "valid"
      ? role === "primary"
        ? evidence.evidence.primarySession?.session
        : evidence.evidence.roleSessions?.find((entry) => entry.role === role)?.session
      : undefined;
    const previewSessionKey = roleSession?.sessionKey ??
      `agent:${previewAgentId}:factory:${Buffer.from(`${workspaceId}:${issueId}`).toString("base64url").slice(0, 80)}${role === "primary" ? "" : `:${role}`}`.toLowerCase();
    const views = deliveryBlockerViews(blockerCodes, context);
    const selectedBlocker = typeof blockerCode === "string" && blockerCodes.includes(blockerCode)
      ? blockerCode
      : blockerCodes[0] ?? "delivery_blocked";
    const detail = views.find((view) => view.code === selectedBlocker);
    const prompt = isPromptRecoveryAction(action)
      ? buildBlockerRecoveryPrompt({
          action,
          blockerCode: selectedBlocker,
          ...(detail ? { blockerMessage: detail.message } : {}),
          ticketId: issueId,
          title: typeof row.title === "string" && row.title ? row.title : issueId,
          assignee: row.assignee,
          actor: deliveryActor(role, roleSession?.agentId ?? previewAgentId, previewSessionKey),
          ...(headSha ? { sha: headSha } : {}),
          targetBranch: policy.state.policy.targetBranch,
          integrationMode: requirements.mode,
          reviewRequired: requirements.review,
        })
      : undefined;
    return {
      schemaVersion,
      workspaceId,
      issueId,
      action,
      outcome: "accepted",
      readinessRevision,
      blockerCodes,
      ...(headSha ? { headSha } : {}),
      ...(readinessReadError ? { readError: readinessReadError } : {}),
      ticketStatus: String(row.status),
      assignee: row.assignee,
      ...(prompt ? { prompt } : {}),
      feedback: action === "retry_readiness"
        ? {
            tone: "info",
            title: "Readiness re-read",
            message: "The delivery readiness was re-read; no evidence, requirement or status changed.",
          }
        : {
            tone: "info",
            title: "Recovery request ready",
            message: "Send this request to the responsible session. Evidence stays unchanged until the agent records the required CHECK or REVIEW.",
          },
      at: new Date().toISOString(),
    };
  };

  return { writeRecovery, writeDeliveryRecover };
}

export function deliveryRecoveryRoot(
  options: FactoryViewerGatewayOptions,
  workspaceId: string,
): string {
  return join(options.recoveryWorktreesRoot ?? join(homedir(), ".openclaw", "integration-recovery"), workspaceId);
}
