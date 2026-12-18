import {
  bindPublicationWorkspace,
  evaluateDeliveryCompletion,
  readDeliveryEvidenceMetadata,
  serializeDeliveryEvidence,
} from "../delivery/delivery-evidence.ts";
import {
  deliveryBlockerViews,
  deliveryReadinessRevision,
  nonCodeReadinessRevision,
  type DeliveryBlockerContext,
  type DeliveryRecoveryCapabilities,
} from "../../shared/delivery-blockers.ts";
import type { DeliveryEvidenceHost } from "../delivery/delivery-evidence-writer.ts";
import { isBusyPolicyRead, readDeliveryPolicy } from "../delivery/delivery-policy.ts";
import { repositoryAutoMergeBlockers } from "../delivery/repository-auto-merge.ts";
import { deliveryEvidenceRevision } from "../delivery/delivery-transitions.ts";
import {
  runPostIntegrationCleanup,
  type PostIntegrationCleanupReport,
} from "../delivery/post-integration-cleanup.ts";

import {
  DeliverySetupError,
  seedDeliveryDefaults,
  readDeliverySetup,
  saveDeliverySetup,
} from "../delivery/delivery-setup.ts";
import type { FactoryViewerGatewayOptions } from "./contracts.ts";
import {
  METHODS,
  ISSUE_ID,
  ViewerFailure,
  assertAllowed,
  subscriberOf,
  assertKeys,
  readIssueId,
  isRecord,
  mapWriteFailure,
} from "./rpc.ts";
import type { ReadContext, WriteContext } from "./context.ts";
import { NonGitDelivery, type DeliveryState, type RequirementEntry } from "./delivery-state.ts";
import { createDeliveryRecoveryWorkflows, deliveryRecoveryRoot } from "./delivery-recovery-workflows.ts";
import { createDeliveryReviewWrite } from "./delivery-review-write.ts";
import { pullRequestObservationView } from "./pull-request-observation-view.ts";
import { nativePrAutomationDeliveryView } from "./native-pr-automation-view.ts";
import { recordFinalDeliveryComment } from "./final-delivery-write.ts";

export function registerDeliveryReads(context: ReadContext, delivery: DeliveryState): void {
  const { options, register, schemaVersion, authorizer, requireWorkspace, writableWorkspace } = context;
  const { registry, repository, snapshots } = options;
  const { configuredIds } = context;
  const {
    readPolicy,
    readReviewAgentCapability,
    expectedOverrideBranch,
    readSourceOverride,
    requirementSourceOfRow,
    requirementSourceOfIssue,
    snapshotRequirementIndex,
    readRequirements,
    readCachedDelivery,
  } = delivery;

  register(METHODS.deliverySetup, async (params, caller) => {
    assertKeys(params, ["workspaceId"]);
    const workspaceId = await requireWorkspace(params, caller);
    let delivery;
    try {
      delivery = await readDeliverySetup({ registry, repository }, workspaceId);
    } catch (error) {
      if (error instanceof DeliverySetupError && error.code === "busy") {
        throw new ViewerFailure("BUSY", error.message);
      }
      throw error;
    }
    await assertAllowed(authorizer, caller, workspaceId);
    const canSave = Boolean(options.writes?.enabled) &&
      ((options.writes?.workspaces.includes("*") && configuredIds().includes(workspaceId)) ||
        options.writes?.workspaces.includes(workspaceId));
    if (canSave && options.deliveryDefaults) {
      try {
        const seeded = await seedDeliveryDefaults(
          { registry, repository },
          workspaceId,
          options.deliveryDefaults,
        );
        delivery = seeded.reason ? { ...seeded.state, seedingReason: seeded.reason } : seeded.state;
        await assertAllowed(authorizer, caller, workspaceId);
      } catch (error) {
        const reason = error instanceof Error ? error.message : "delivery defaults not seeded";
        delivery = {
          ...delivery,
          seedingReason: reason.startsWith("delivery defaults not seeded:")
            ? reason
            : `delivery defaults not seeded: ${reason}`,
        };
      }
    } else if (!canSave) {
      const policy = await readDeliveryPolicy(repository, workspaceId);
      if (policy.ok && (policy.state.status === "uninitialized" ||
          (policy.state.status === "initialized" && policy.state.defaultsApplied.length))) {
        delivery = { ...delivery, seedingReason: "delivery defaults not seeded: writes disabled" };
      }
    }
    return { schemaVersion, workspaceId, delivery: { ...delivery, canSave } };
  });

  /**
   * The editable requirement settings of one ticket: what it overrides, what its
   * board defaults to, and the requirements every delivery read resolves. The
   * editor needs the board default to explain "Inherit"; the board projection
   * carries it for the bulk read and the ancestor row provides it here.
   */
  register(METHODS.deliveryRequirements, async (params, caller) => {
    assertKeys(params, ["workspaceId", "issueId", "refresh"]);
    if (params.refresh !== undefined && typeof params.refresh !== "boolean") {
      throw new ViewerFailure("INVALID_REQUEST", "refresh must be a boolean");
    }
    const workspaceId = await requireWorkspace(params, caller);
    const issueId = readIssueId(params, "issueId");
    const { show } = await repository.body(workspaceId, issueId);
    if (!show.ok) throw new ViewerFailure("UNAVAILABLE", "The issue could not be read");
    const row = Array.isArray(show.value) ? show.value[0] : undefined;
    if (!isRecord(row)) throw new ViewerFailure("NOT_FOUND", "Issue not found");
    const refresh = params.refresh === true;
    const policy = await readPolicy(workspaceId, { refresh });
    if (!policy.ok) {
      throw isBusyPolicyRead(policy)
        ? new ViewerFailure("BUSY", "The board is busy; retrying")
        : new ViewerFailure("UNAVAILABLE", "The delivery policy could not be read");
    }
    const source = requirementSourceOfRow(row);
    const entry = await readRequirements(
      workspaceId,
      { ...source, issueId },
      policy.state,
      { refresh },
    );
    await assertAllowed(authorizer, caller, workspaceId);
    return {
      schemaVersion,
      workspaceId,
      issueId,
      policy: entry.policy,
      overrides: { ...entry.overrides },
      board: { ...entry.board },
      ...(entry.requirements ? { requirements: entry.requirements } : {}),
    };
  });

  /**
   * Requirements for many tickets at once: the board does not call the
   * single-ticket read per card. The policy is resolved once and each ticket is
   * answered from one published snapshot, so N cards cost one policy read and
   * one snapshot read. Ids the snapshot does not carry are reported as missing,
   * never read one by one.
   */
  register(METHODS.deliveryRequirementsBulk, async (params, caller) => {
    assertKeys(params, ["workspaceId", "issueIds", "refresh"]);
    if (params.refresh !== undefined && typeof params.refresh !== "boolean") {
      throw new ViewerFailure("INVALID_REQUEST", "refresh must be a boolean");
    }
    const workspaceId = await requireWorkspace(params, caller);
    if (!Array.isArray(params.issueIds) || params.issueIds.length === 0) {
      throw new ViewerFailure("INVALID_REQUEST", "issueIds must be a non-empty array");
    }
    if (params.issueIds.length > MAX_BULK_REQUIREMENTS) {
      throw new ViewerFailure(
        "INVALID_REQUEST",
        `issueIds accepts at most ${MAX_BULK_REQUIREMENTS} tickets`,
      );
    }
    const issueIds: string[] = [];
    for (const value of params.issueIds) {
      if (typeof value !== "string" || !ISSUE_ID.test(value)) {
        throw new ViewerFailure("INVALID_REQUEST", "issueIds must contain issue IDs");
      }
      if (!issueIds.includes(value)) issueIds.push(value);
    }
    const refresh = params.refresh === true;
    const policy = await readPolicy(workspaceId, { refresh });
    if (!policy.ok) {
      throw isBusyPolicyRead(policy)
        ? new ViewerFailure("BUSY", "The board is busy; retrying")
        : new ViewerFailure("UNAVAILABLE", "The delivery policy could not be read");
    }
    // One view for every card: the snapshot already carries the rows and the
    // board epic's defaults, so no card needs its own read.
    const view = await snapshots.read(workspaceId, subscriberOf(caller));
    const index = snapshotRequirementIndex(view);
    const missing: string[] = [];
    const resolved = await Promise.all(issueIds.map(async (issueId) => {
      const issue = index.rows.get(issueId);
      if (!issue) {
        missing.push(issueId);
        return undefined;
      }
      const entry = await readRequirements(
        workspaceId,
        requirementSourceOfIssue(issue),
        policy.state,
        { view, index, refresh },
      );
      return [issueId, entry] as const;
    }));
    await assertAllowed(authorizer, caller, workspaceId);
    const byIssueId: Record<string, RequirementEntry> = {};
    for (const item of resolved) {
      if (item) byIssueId[item[0]] = item[1];
    }
    return {
      schemaVersion,
      workspaceId,
      policy: policy.state.status,
      byIssueId,
      ...(missing.length > 0 ? { missing: missing.sort() } : {}),
    };
  });

  register(METHODS.deliveryStatus, async (params, caller) => {
    assertKeys(params, ["workspaceId", "issueId", "sourceOverride", "refresh"]);
    const workspaceId = await requireWorkspace(params, caller);
    const issueId = readIssueId(params, "issueId");
    const override = readSourceOverride(params);
    // Recovery descriptors are host facts, not guesses: an action is offered
    // only when this Gateway can actually perform it.
    const capabilities: DeliveryRecoveryCapabilities = {
      writesEnabled: writableWorkspace(workspaceId) && Boolean(options.writer),
      sessionsEnabled: writableWorkspace(workspaceId) && Boolean(options.writer),
      reviewAgent: await readReviewAgentCapability(),
      sourceRecovery: Boolean(options.deliveryEvidenceHost?.listWorktrees) && writableWorkspace(workspaceId),
    };
    // A manual retry needs the facts as they are now, not a cached projection.
    if (params.refresh !== undefined && params.refresh !== true && params.refresh !== false) {
      throw new ViewerFailure("INVALID_REQUEST", "refresh must be a boolean");
    }
    const read = () => readCachedDelivery(workspaceId, issueId, override, {
      ...(params.refresh === true ? { refresh: true } : {}),
    });
    const loaded = await read().catch((error: unknown) => {
      if (!override && error instanceof NonGitDelivery) return error;
      // A readable delivery blocker is data, not a failed call: the caller
      // needs its stable code and actions to act instead of a bare error.
      if (error instanceof ViewerFailure && error.blockerCode) return error;
      throw error;
    });
    if (loaded instanceof NonGitDelivery) {
      const { requirements, verified, ticketStatus, assignee } = loaded;
      const codes = requirements.diagnostic
        ? ["invalid_delivery_requirements"]
        : requirements.verification && !verified ? ["task_verification_missing"] : [];
      await assertAllowed(authorizer, caller, workspaceId);
      return {
        schemaVersion, workspaceId, issueId,
        ready: codes.length === 0,
        ticketStatus,
        ...(assignee ? { assignee } : {}),
        requirements,
        blockers: codes,
        blockerDetails: deliveryBlockerViews(codes, {
          status: ticketStatus,
          ...(assignee ? { assignee } : {}),
          requirements,
          capabilities,
        }),
        readinessRevision: nonCodeReadinessRevision({
          integration: requirements.integration,
          verification: requirements.verification,
          verified,
          ...(requirements.diagnostic ? { diagnostic: requirements.diagnostic } : {}),
        }),
        diagnostics: [],
        legacy: false,
      };
    }
    if (loaded instanceof ViewerFailure) {
      // Show an actionable blocked state, not an opaque error. The observed
      // ticket facts make the actions specific; failing to read them only
      // narrows the offered actions.
      const code = loaded.blockerCode!;
      let ticketStatus = "";
      let assignee: string | undefined;
      try {
        const observed = await repository.readFresh(workspaceId, { command: "show", id: issueId });
        const row = observed.ok && Array.isArray(observed.value) ? observed.value[0] : undefined;
        if (isRecord(row)) {
          if (typeof row.status === "string") ticketStatus = row.status;
          if (typeof row.assignee === "string" && row.assignee) assignee = row.assignee;
        }
      } catch {
        // Keep the blocker; the actions degrade to the operator fallback.
      }
      await assertAllowed(authorizer, caller, workspaceId);
      return {
        schemaVersion, workspaceId, issueId,
        ready: false,
        blocked: true,
        ticketStatus,
        ...(assignee ? { assignee } : {}),
        blockers: [code],
        blockerDetails: deliveryBlockerViews([code], {
          status: ticketStatus,
          ...(assignee ? { assignee } : {}),
          capabilities,
        }),
        // The host's own explanation stays available: the projection narrows
        // the action, it does not hide why the read failed.
        readError: { code: loaded.code, message: loaded.message },
        readinessRevision: `blocked|${code}`,
        diagnostics: [],
        legacy: false,
      };
    }
    const { row, readiness, policy } = loaded;
    const evidence = readDeliveryEvidenceMetadata(row.metadata);
    const integration = evidence.status === "valid" ? evidence.evidence.integration : undefined;
    const publication = evidence.status === "valid" ? evidence.evidence.publication : undefined;
    const requirements = readiness.requirements;
    const ticketStatus = typeof row.status === "string" ? row.status : "";
    const assignee = typeof row.assignee === "string" && row.assignee ? row.assignee : undefined;
    const context: DeliveryBlockerContext = {
      status: ticketStatus,
      ...(assignee ? { assignee } : {}),
      headSha: readiness.headSha,
      targetSha: readiness.targetSha,
      targetBranch: readiness.targetBranch,
      ...(requirements ? { requirements } : {}),
      reviewRequired: requirements?.review ?? false,
      ...(policy.status === "initialized"
        ? {
            reviewReviewer: policy.policy.review.reviewer,
            integrationMode: requirements?.mode ?? policy.policy.integrationMode,
          }
        : {}),
      capabilities,
    };
    await assertAllowed(authorizer, caller, workspaceId);
    let prObservation = options.readPullRequestObservation
      ? await options.readPullRequestObservation({ workspaceId, ticketId: issueId }).catch(() => undefined)
      : undefined;
    // Never present a retained observation for a different binding if the
    // ticket's publication was changed while the store entry was being read.
    if (!publication || prObservation?.pullRequestUrl !== publication.pullRequestUrl) {
      prObservation = undefined;
    }
    const observationView = pullRequestObservationView(
      prObservation,
      options.deliveryGithubBotAllowlist ?? [],
    );
    const nativeAutomations = nativePrAutomationDeliveryView({
      workspaceId, ticketId: issueId, hasPublication: Boolean(publication),
      ...(prObservation ? { observation: prObservation } : {}),
    });
    const blockers = policy.status === "initialized" && requirements
      ? [...new Set([
          ...readiness.blockers,
          ...repositoryAutoMergeBlockers({
            policy: policy.policy,
            integrationMode: requirements.mode,
            ...(prObservation?.repositoryAutoMerge
              ? { prerequisites: prObservation.repositoryAutoMerge }
              : {}),
          }),
        ])]
      : readiness.blockers;
    return {
      schemaVersion,
      workspaceId,
      issueId,
      ready: blockers.length === 0,
      ticketStatus,
      ...(assignee ? { assignee } : {}),
      headSha: readiness.headSha,
      targetSha: readiness.targetSha,
      requirements,
      ...(readiness.check ? { check: readiness.check } : {}),
      ...(readiness.review ? { review: readiness.review } : {}),
      ...(readiness.agentReview ? { agentReview: readiness.agentReview } : {}),
      ...(readiness.humanReview ? { humanReview: readiness.humanReview } : {}),
      ...(readiness.effectiveReview ? { effectiveReview: readiness.effectiveReview } : {}),
      reviewRound: readiness.reviewRound,
      ...(readiness.reviewMaxRounds !== undefined
        ? { reviewMaxRounds: readiness.reviewMaxRounds }
        : {}),
      rejectedReviews: readiness.rejectedReviews,
      ...(readiness.staleCheck ? { staleCheck: readiness.staleCheck } : {}),
      ...(readiness.staleReview ? { staleReview: readiness.staleReview } : {}),
      ...(integration ? { integration } : {}),
      ...(publication ? { publication } : {}),
      ...(nativeAutomations ? { nativeAutomations } : {}),
      ...observationView,
      ...(prObservation?.handledReviewIds.length
        ? { handledReviewIds: prObservation.handledReviewIds }
        : {}),
      ...(prObservation?.handledThreadIds.length
        ? { handledThreadIds: prObservation.handledThreadIds }
        : {}),
      ...(readiness.coveredSourceSha ? { publicationHeadCovered: true } : {}),
      ...(prObservation?.lastObservedAt
        ? { lastObservedAt: prObservation.lastObservedAt }
        : {}),
      ...(prObservation?.nextPollAt ? { nextPollAt: prObservation.nextPollAt } : {}),
      blockers,
      blockerDetails: deliveryBlockerViews(blockers, context),
      readinessRevision: deliveryReadinessRevision({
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
        ...(readiness.staleReview ? { staleReview: readiness.staleReview } : {}),
        rejectedReviews: readiness.rejectedReviews,
        blockers,
        ...(requirements ? { requirements } : {}),
      }),
      diagnostics: readiness.diagnostics,
      legacy: readiness.legacy,
    };
  });

  // Recovery suggestions for a ticket whose primary session lost its worktree
  // link. They are read-only hints: an operator must still select one and pass
  // it back as an explicit source override, which is re-verified.
  register(METHODS.deliverySourceCandidates, async (params, caller) => {
    assertKeys(params, ["workspaceId", "issueId"]);
    const workspaceId = await requireWorkspace(params, caller);
    const issueId = readIssueId(params, "issueId");
    const { show } = await repository.body(workspaceId, issueId);
    if (!show.ok) throw new ViewerFailure("UNAVAILABLE", "The issue could not be read");
    const row = Array.isArray(show.value) ? show.value[0] : undefined;
    if (!isRecord(row)) throw new ViewerFailure("NOT_FOUND", "Issue not found");
    const metadata = isRecord(row.metadata) ? row.metadata : {};
    const repositoryRoot = metadata["factory.repo"];
    if (typeof repositoryRoot !== "string" || !repositoryRoot) {
      throw new ViewerFailure("DELIVERY_BLOCKED", "The ticket has no primary repository");
    }
    const host = options.deliveryEvidenceHost;
    if (!host?.listWorktrees) {
      throw new ViewerFailure("UNAVAILABLE", "Worktree discovery is unavailable");
    }
    let worktrees: Awaited<ReturnType<NonNullable<DeliveryEvidenceHost["listWorktrees"]>>>;
    try {
      worktrees = await host.listWorktrees({ repositoryRoot });
    } catch (error) {
      throw new ViewerFailure(
        "DELIVERY_BLOCKED",
        `Worktrees could not be listed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const branch = expectedOverrideBranch(issueId);
    const candidates = worktrees
      .filter((worktree) => worktree.branch === branch)
      .map((worktree) => ({
        worktreePath: worktree.path,
        branch: worktree.branch,
        headSha: worktree.headSha,
        dirty: worktree.dirty,
      }));
    await assertAllowed(authorizer, caller, workspaceId);
    return {
      schemaVersion,
      workspaceId,
      issueId,
      repositoryRoot,
      branch,
      candidates,
    };
  });

  register(METHODS.integrationPreview, async (params, caller) => {
    assertKeys(params, ["workspaceId", "issueId", "sourceOverride"]);
    const workspaceId = await requireWorkspace(params, caller);
    const issueId = readIssueId(params, "issueId");
    const override = readSourceOverride(params);
    const coordinator = options.integrationCoordinator;
    if (!coordinator) throw new ViewerFailure("UNAVAILABLE", "Verified integration is unavailable");
    const load = async () => {
        const { policy, row, readiness } = await readCachedDelivery(workspaceId, issueId, override);
        const state = readDeliveryEvidenceMetadata(row.metadata);
        const evidence = state.status === "valid" ? state.evidence : {
          schemaVersion: 1 as const,
          repository: { id: readiness.repositoryId, root: readiness.repositoryRoot },
          target: { branch: readiness.targetBranch, expectedBaseSha: readiness.targetSha },
          worktree: { path: readiness.worktreePath, branch: readiness.sourceBranch },
          roleSessions: [],
        };
        const preview = await coordinator.preview({
          status: String(row.status ?? ""),
          assignee: String(row.assignee ?? ""),
          policyState: policy,
          evidence,
          readiness,
        });
        return {
          readiness,
          payload: {
            implementationAlreadyPresent: preview.implementationAlreadyPresent,
            ...(preview.blockReason ? { blockReason: preview.blockReason } : {}),
          },
        };
    };
    // The override preview is a distinct read: never reuse a cached blocked one.
    const cached = override
      ? await load()
      : await repository.delivery(
          workspaceId,
          issueId,
          "integration.preview",
          load,
          ({ readiness }) => `${readiness.headSha}\u0000${readiness.targetSha}`,
        );
    await assertAllowed(authorizer, caller, workspaceId);
    return {
      schemaVersion,
      workspaceId,
      ...cached.payload,
    };
  });
}

/**
 * Automatic post-integration cleanup (ob-3i5.110.31). It runs only after the
 * ticket was closed by a confirmed integration. Any failure is reported in the
 * response and logged; it never reopens, uncloses or rewrites the ticket.
 */
async function cleanupAfterIntegration(input: {
  readonly workspaceId: string;
  readonly issueId: string;
  readonly expectedAssignee: string;
  readonly persistedEvidence: import("../delivery/delivery-evidence.ts").DeliveryEvidence;
  readonly initial: {
    readonly observation: {
      readonly policyState: import("../delivery/delivery-policy.ts").DeliveryPolicyState;
      readonly readiness: import("../delivery/delivery-record-state.ts").DeliveryReadiness;
    };
  };
  readonly readPolicy: (
    workspaceId: string,
    options?: { readonly refresh?: boolean },
  ) => Promise<import("../delivery/delivery-policy.ts").DeliveryPolicyReadResult>;
  readonly repository: FactoryViewerGatewayOptions["repository"];
  readonly cleanupRequest?: FactoryViewerGatewayOptions["cleanupRequest"];
  readonly log?: { warn(message: string): void };
}): Promise<PostIntegrationCleanupReport | undefined> {
  const observed = input.initial.observation.policyState;
  if (observed.status !== "initialized") return undefined;
  if (observed.policy.cleanup.afterIntegration !== "automatic") {
    return {
      state: "skipped",
      reason: "cleanup.after_integration is manual",
      actions: [{ target: "cleanup", action: "skipped", reason: "cleanup.after_integration is manual" }],
      counts: { deleted: 0, removed: 0, skipped: 1, failed: 0, conflicts: 0 },
    };
  }
  try {
    const result = await runPostIntegrationCleanup({
      workspaceId: input.workspaceId,
      issueId: input.issueId,
      expected: {
        assignee: input.expectedAssignee,
        evidenceRevision: deliveryEvidenceRevision(
          readDeliveryEvidenceMetadata({ openclawDelivery: input.persistedEvidence }),
        ),
        policyRevision: observed.revision,
        targetBranch: observed.policy.targetBranch,
      },
      evidence: input.persistedEvidence,
      readiness: input.initial.observation.readiness,
      ...(input.cleanupRequest
        ? {
            request: (
              method: string,
              params?: unknown,
              options?: { readonly scopes?: readonly string[] },
            ) =>
              input.cleanupRequest!(
                method,
                params as Record<string, unknown> | undefined,
                options ? { scopes: [...options.scopes ?? []] } : undefined,
              ),
          }
        : {}),
      readPolicy: async () => {
        const policy = await input.readPolicy(input.workspaceId, { refresh: true });
        return policy.ok
          ? { ok: true, state: policy.state }
          : { ok: false, message: policy.message };
      },
      readTicket: async () => {
        const { show } = await input.repository.body(input.workspaceId, input.issueId);
        const row = show.ok && Array.isArray(show.value) ? show.value[0] : undefined;
        if (!isRecord(row)) return undefined;
        return {
          status: String(row.status),
          ...(typeof row.assignee === "string" ? { assignee: row.assignee } : {}),
          metadata: row.metadata,
        };
      },
      readEvidenceRevision: (ticket) =>
        deliveryEvidenceRevision(readDeliveryEvidenceMetadata(ticket.metadata)),
    });
    if (result.state === "conflict" || result.state === "partial") {
      input.log?.warn(
        `factory: post-integration cleanup (${input.issueId}): ${result.state} ` +
          JSON.stringify(result.counts),
      );
    }
    return result;
  } catch (error) {
    input.log?.warn(
      `factory: post-integration cleanup (${input.issueId}) failed: ` +
        (error instanceof Error ? error.message : String(error)),
    );
    return undefined;
  }
}

export function registerDeliveryWrites(context: WriteContext, delivery: DeliveryState): void {
  const { options, registerWrite, schemaVersion, authorizer, requireWritableWorkspace, writer } = context;
  const { registry, repository } = options;
  const {
    readPolicy,
    readSourceOverride,
    readDeliveryReadiness,
  } = delivery;

  registerWrite(METHODS.writeReview, createDeliveryReviewWrite(context, delivery));

  registerWrite(METHODS.writeDeliverySetup, async (params, caller) => {
    assertKeys(params, ["workspaceId", "policy", "expectedRevision"]);
    const workspaceId = await requireWritableWorkspace(params, caller);
    try {
      const delivery = await saveDeliverySetup(
        { registry, repository },
        workspaceId,
        {
          policy: params.policy,
          ...(typeof params.expectedRevision === "string" || params.expectedRevision === null
            ? { expectedRevision: params.expectedRevision }
            : {}),
        },
      );
      await assertAllowed(authorizer, caller, workspaceId);
      return { schemaVersion, workspaceId, delivery: { ...delivery, canSave: true } };
    } catch (error) {
      if (!(error instanceof DeliverySetupError)) throw error;
      if (error.code === "busy") throw new ViewerFailure("BUSY", error.message);
      throw new ViewerFailure(
        error.code === "conflict"
          ? "CONFLICT"
          : error.code === "invalid"
            ? "INVALID_REQUEST"
            : "INCOMPATIBLE_STORE",
        error.message,
      );
    }
  });

  registerWrite(METHODS.writePublication, async (params, caller) => {
    assertKeys(params, [
      "workspaceId", "issueId", "expectedStatus", "expectedAssignee",
      "expectedEvidenceRevision", "publishingSession", "requestId",
      "pullRequestUrl", "repositoryId", "workspacePath", "branch", "sourceSha", "boundAt",
    ]);
    const workspaceId = await requireWritableWorkspace(params, caller);
    const issueId = readIssueId(params, "issueId");
    const { show } = await repository.body(workspaceId, issueId);
    const row = show.ok && Array.isArray(show.value) ? show.value[0] : undefined;
    if (!isRecord(row)) throw new ViewerFailure("NOT_FOUND", "Issue not found");
    const state = readDeliveryEvidenceMetadata(row.metadata);
    if (state.status !== "valid") {
      throw new ViewerFailure("DELIVERY_BLOCKED", "The ticket delivery evidence is unavailable or invalid");
    }
    if (typeof params.expectedEvidenceRevision !== "string" ||
        params.expectedEvidenceRevision !== deliveryEvidenceRevision(state)) {
      throw new ViewerFailure("CONFLICT", "Delivery evidence changed; re-read before recording publication");
    }
    if (row.status !== params.expectedStatus || row.assignee !== params.expectedAssignee) {
      throw new ViewerFailure("CONFLICT", "The ticket status or assignee changed; re-read before recording publication");
    }
    if (!isRecord(params.publishingSession) ||
        typeof params.publishingSession.sessionKey !== "string" ||
        typeof params.workspacePath !== "string" ||
        typeof params.branch !== "string") {
      throw new ViewerFailure("INVALID_REQUEST", "A publishing session and workspace are required");
    }
    if (!state.evidence.repository.root) {
      throw new ViewerFailure("DELIVERY_BLOCKED", "The repository root is unavailable for publication verification");
    }
    const inspection = await (options.inspectWorktree ?? ((input) => repository.inspectWorktree(input)))({
      root: state.evidence.repository.root,
      path: params.workspacePath,
      branch: params.branch,
    });
    if (!inspection.ok) {
      throw new ViewerFailure(
        "DELIVERY_BLOCKED",
        `The publication workspace could not be verified: ${inspection.detail ?? inspection.reason ?? "unknown association"}`,
      );
    }
    if (inspection.dirty) {
      throw new ViewerFailure("DELIVERY_BLOCKED", "The publication workspace is dirty");
    }
    if (inspection.currentBranch && inspection.currentBranch !== params.branch) {
      throw new ViewerFailure("DELIVERY_BLOCKED", "The publication workspace branch changed after publication");
    }
    const result = bindPublicationWorkspace(state.evidence, {
      publishingSession: {
        sessionKey: params.publishingSession.sessionKey,
        ...(typeof params.publishingSession.agentId === "string"
          ? { agentId: params.publishingSession.agentId }
          : {}),
      },
      requestId: String(params.requestId ?? ""),
      pullRequestUrl: String(params.pullRequestUrl ?? ""),
      repositoryId: String(params.repositoryId ?? ""),
      workspace: {
        path: params.workspacePath,
        branch: params.branch,
        verifiedAt: typeof params.boundAt === "string" ? params.boundAt : undefined,
      },
      sourceSha: String(params.sourceSha ?? ""),
      boundAt: String(params.boundAt ?? ""),
    });
    if (!result.ok) throw new ViewerFailure("DELIVERY_BLOCKED", result.message);
    if (!result.duplicate && writer) {
      const written = await writer.write(workspaceId, {
        kind: "delivery",
        id: issueId,
        evidence: serializeDeliveryEvidence(result.evidence, state.raw),
        expectedStatus: params.expectedStatus as never,
        expectedAssignee: params.expectedAssignee as string,
      });
      if (!written.ok) mapWriteFailure(written.error);
    }
    return { schemaVersion, workspaceId, duplicate: result.duplicate };
  });

  const recoveryWrites = createDeliveryRecoveryWorkflows(context, delivery);
  registerWrite(METHODS.writeDeliveryRecover, recoveryWrites.writeDeliveryRecover);
  registerWrite(METHODS.writeRecovery, recoveryWrites.writeRecovery);

  registerWrite(METHODS.writeIntegration, async (params, caller) => {
    assertKeys(params, [
      "workspaceId", "issueId", "expectedStatus", "expectedAssignee",
      "expectedEvidenceRevision", "expectedPolicyRevision", "title", "body", "reconcileOnly",
      "sourceOverride", "expectedSourceSha", "requireAutoIntegrate",
    ]);
    const workspaceId = await requireWritableWorkspace(params, caller);
    const issueId = readIssueId(params, "issueId");
    const override = readSourceOverride(params);
    const coordinator = options.integrationCoordinator;
    let cleanup: PostIntegrationCleanupReport | undefined;
    if (!coordinator) {
      throw new ViewerFailure("UNAVAILABLE", "The host has no verified integration capability");
    }
    if (params.expectedStatus !== "ready_to_integrate") {
      throw new ViewerFailure("DELIVERY_BLOCKED", "Integration requires ready_to_integrate status");
    }
    if (typeof params.expectedAssignee !== "string" || !params.expectedAssignee) {
      throw new ViewerFailure("INVALID_REQUEST", "expectedAssignee is required");
    }

    const readObservation = async () => {
      if (params.requireAutoIntegrate === true &&
          (!options.dashboard || !(await options.dashboard.read(workspaceId)).schedulerAutoIntegrate)) {
        throw new ViewerFailure("DELIVERY_BLOCKED", "Automatic integration is disabled");
      }
      const policy = await readPolicy(workspaceId);
      if (!policy.ok) {
        throw isBusyPolicyRead(policy)
          ? new ViewerFailure("BUSY", "The board is busy; retrying")
          : new ViewerFailure("UNAVAILABLE", "The delivery policy could not be read");
      }
      const { show } = await repository.body(workspaceId, issueId);
      const row = show.ok && Array.isArray(show.value) ? show.value[0] : undefined;
      if (!isRecord(row)) throw new ViewerFailure("NOT_FOUND", "Issue not found");
      if (row.status !== params.expectedStatus || row.assignee !== params.expectedAssignee) {
        throw new ViewerFailure("CONFLICT", "The ticket status or assignee changed; re-read it before integrating");
      }
      const evidenceState = readDeliveryEvidenceMetadata(row.metadata);
      const evidenceRevision = deliveryEvidenceRevision(evidenceState);
      if (evidenceRevision !== params.expectedEvidenceRevision) {
        throw new ViewerFailure("CONFLICT", "The delivery evidence changed; re-read it before integrating");
      }
      const readiness = await readDeliveryReadiness(workspaceId, issueId, row, policy.state, override);
      if (params.expectedSourceSha !== undefined && readiness.headSha !== params.expectedSourceSha) {
        throw new ViewerFailure("CONFLICT", "The source SHA changed; re-read it before integrating");
      }
      const evidence = evidenceState.status === "valid"
        ? evidenceState.evidence
        : {
            schemaVersion: 1 as const,
            repository: { id: readiness.repositoryId, root: readiness.repositoryRoot },
            target: { branch: readiness.targetBranch, expectedBaseSha: readiness.targetSha },
            worktree: { path: readiness.worktreePath, branch: readiness.sourceBranch },
            roleSessions: [],
          };
      if (params.requireAutoIntegrate === true && (policy.state.status !== "initialized" ||
          (evidence.integrationMode ?? policy.state.policy.integrationMode) !== "direct_merge")) {
        throw new ViewerFailure("DELIVERY_BLOCKED", "Automatic integration only supports direct merge");
      }
      if (policy.state.status === "initialized" && policy.state.revision !== params.expectedPolicyRevision) {
        throw new ViewerFailure("CONFLICT", "The delivery policy changed; re-read it before integrating");
      }
      return {
        observation: {
          status: row.status as string,
          assignee: row.assignee as string,
          policyState: policy.state,
          evidence,
          readiness,
        },
        rawEvidence: evidenceState.status === "valid" ? evidenceState.raw : {},
      };
    };

    const initial = await readObservation();
    const recovery = initial.observation.evidence.integration?.recovery;
    if (recovery && recovery.state !== "failed" && params.reconcileOnly !== true) {
      throw new ViewerFailure("DELIVERY_BLOCKED", "An integration recovery attempt is already in progress");
    }
    const result = await coordinator.integrate({
      expectedEvidenceRevision: String(params.expectedEvidenceRevision ?? ""),
      expectedPolicyRevision: String(params.expectedPolicyRevision ?? ""),
      title: String(params.title ?? ""),
      body: String(params.body ?? ""),
      authorized: true,
      ...(params.reconcileOnly === true ? { reconcileOnly: true } : {}),
      observation: initial.observation,
      refreshObservation: async () => (await readObservation()).observation,
    });

    if (result.evidence) {
      if (result.ok && result.state === "integrated") {
        const observedPolicy = initial.observation.policyState;
        if (observedPolicy.status !== "initialized") {
          throw new ViewerFailure("DELIVERY_BLOCKED", "The delivery policy is unavailable");
        }
        const completion = evaluateDeliveryCompletion({
          policyState: {
            ...observedPolicy,
            policy: {
              ...observedPolicy.policy,
              ...(result.evidence.integrationMode && result.evidence.integrationMode !== "none"
                ? { integrationMode: result.evidence.integrationMode }
                : {}),
            },
          },
          kind: "code",
          evidence: result.evidence,
          readiness: initial.observation.readiness,
        });
        if (!completion.ready) {
          throw new ViewerFailure(
            "DELIVERY_BLOCKED",
            `Integrated work still cannot close: ${completion.blockers.join(", ")}`,
          );
        }
      }
      const {
        implementation: _implementation,
        review: _review,
        ...integrationEvidence
      } = result.evidence;
      // Provenance is recorded only for an explicit operator source, and only
      // on the integration record: the original worktree field stays intact.
      const evidenceWithProvenance = override && integrationEvidence.integration
        ? {
            ...integrationEvidence,
            integration: {
              ...integrationEvidence.integration,
              provenance: {
                kind: "operator_override" as const,
                reason: override.reason ?? "Operator selected an unlinked verified worktree",
                at: new Date().toISOString(),
                worktreePath: override.worktreePath,
                branch: override.branch,
                expectedSha: override.expectedSha,
              },
            },
          }
        : integrationEvidence;
      const activeRecovery = initial.observation.evidence.integration?.recovery;
      let retainedRecovery = activeRecovery;
      if (activeRecovery && result.ok && result.state === "integrated" && initial.observation.evidence.repository.root) {
        try {
          await repository.cleanupDeliveryRecovery({
            repository: initial.observation.evidence.repository.root,
            worktreesRoot: deliveryRecoveryRoot(options, workspaceId), ticketId: issueId, recovery: activeRecovery,
          });
          retainedRecovery = undefined;
        } catch {
          // Preserve the recorded workspace if it contains unintegrated work.
        }
      }
      const persistedEvidence = retainedRecovery && evidenceWithProvenance.integration
        ? { ...evidenceWithProvenance, integration: { ...evidenceWithProvenance.integration, recovery: retainedRecovery } }
        : evidenceWithProvenance;
      if (result.ok && result.state === "integrated") await recordFinalDeliveryComment({
        repository, writer, workspaceId, issueId, evidence: persistedEvidence, readiness: initial.observation.readiness,
      });
      const written = await writer.write(workspaceId, {
        kind: "delivery",
        id: issueId,
        evidence: serializeDeliveryEvidence(persistedEvidence, initial.rawEvidence),
        expectedStatus: "ready_to_integrate",
        expectedAssignee: params.expectedAssignee,
        ...(result.ok && result.state === "integrated" ? { status: "closed" as const } : {}),
      });
      if (!written.ok) mapWriteFailure(written.error);
      if (written.ok && result.ok && result.state === "integrated") {
        cleanup = await cleanupAfterIntegration({
          workspaceId,
          issueId,
          expectedAssignee: params.expectedAssignee,
          persistedEvidence,
          initial,
          readPolicy,
          repository,
          cleanupRequest: options.cleanupRequest,
          log: options.log,
        });
      }
    }
    if (!result.ok) {
      throw new ViewerFailure("DELIVERY_BLOCKED", result.message);
    }
    return {
      schemaVersion,
      workspaceId,
      state: result.state,
      duplicate: result.duplicate,
      ...(cleanup ? { cleanup } : {}),
    };
  });
}

/** Upper bound for one bulk requirements read; larger boards page the call. */
const MAX_BULK_REQUIREMENTS = 200;
