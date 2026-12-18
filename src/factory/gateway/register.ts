import { ReadPathMetrics, type ReadPathOutcome } from "../store/read-path-metrics.ts";
import { TicketConflictError } from "../delivery/ticket-operations.ts";
import type { WorkspaceRegistry } from "../store/workspaces.ts";
import {
  READ_SCOPE,
  WRITE_SCOPE,
  ADMIN_SCOPE,
  METHODS,
  ISSUE_ID,
  hasWriteScope,
  ViewerFailure,
  publicFailure,
  fail,
  callerOf,
  hasReadScope,
  assertAllowed,
  readParams,
  assertKeys,
  readWorkspaceId,
  readIssueId,
  isRecord,
} from "./rpc.ts";
import type { ReadContext, WriteContext } from "./context.ts";
import type {
  FactoryViewerAuthorizer,
  FactoryViewerCaller,
  FactoryViewerGatewayHost,
  FactoryViewerGatewayOptions,
  FactoryViewerRequest,
} from "./contracts.ts";
export type {
  DeliverySourceOverride,
  FactoryViewerAuthorizer,
  FactoryViewerCaller,
  FactoryViewerGatewayHost,
  FactoryViewerGatewayOptions,
  FactoryViewerRequest,
  FactoryWriteSettings,
  GatewayDeliveryState,
} from "./contracts.ts";
import { createDeliveryState } from "./delivery-state.ts";
import {
  registerDeliveryReads,
  registerDeliveryWrites,
} from "./delivery-registration.ts";
import { createDeliveryTransitionGuard } from "./delivery-transition-guard.ts";
import { registerDashboardSettings } from "./dashboard-settings.ts";
import { registerSessionClaim } from "./session-claim.ts";
import {
  registerIssueReads,
  registerIssueStatusAndAssignmentWrites,
  registerIssueCrudWrites,
} from "./issues-and-comments.ts";
import {
  registerSchedulerOrders,
  registerSchedulerControl,
  registerSchedulerWrite,
} from "./scheduler.ts";
import {
  registerSnapshotAndBoardReads,
  registerSnapshotRefresh,
  registerBoardWrites,
} from "./snapshot-and-boards.ts";
import {
  registerWorkspaceList,
  registerStoreReadsAndAdoption,
  registerStoreWrites,
} from "./workspaces-and-stores.ts";
import { registerWorktreeRead, registerWorktreeWrites } from "./worktrees.ts";
import { getGatewayRequestAuthorityV1 } from "openclaw/plugin-sdk/gateway-request-authority";
import { registerReconcilerConfirmationWrite } from "./reconciler-confirmations-write.ts";
import { readDeliveryEvidenceMetadata } from "../delivery/delivery-evidence.ts";
import { deliveryEvidenceRevision } from "../delivery/delivery-transitions.ts";
import { deliveryReadinessRevision } from "../../shared/delivery-blockers.ts";

/** Resolves the one authorizer used by snapshot reads and push hints. */
export function resolveFactoryViewerAuthorizer(
  registry: WorkspaceRegistry,
  override?: FactoryViewerAuthorizer,
): FactoryViewerAuthorizer {
  if (override) return override;
  const configuredIds = () =>
    typeof registry.configuredIds === "function" ? registry.configuredIds() : registry.ids();
  return {
    // The Gateway execution frame is the host policy boundary. A single-store
    // install retains the legacy scope-only fallback for hosts without that
    // frame; multiple stores require current, individually admitted authority.
    allowedWorkspaces: async (caller) => {
      if (!hasReadScope(caller)) return [];
      const ids = configuredIds();
      if (ids.length <= 1) return ids;
      const authority = caller.authority;
      if (!authority || !hasReadScope({ scopes: authority.scopes })) return [];
      try {
        await authority.revalidate();
        authority.assertCurrent();
      } catch {
        return [];
      }
      return ids;
    },
  };
}

export const FACTORY_VIEWER_SCHEMA_VERSION = 1;

export function registerFactoryViewerGateway(options: FactoryViewerGatewayOptions): string[] {
  const { api, registry, snapshots } = options;
  /**
   * One ticket read through the registry: an identical in-flight read is
   * shared, and a read that starts while a write for the same ticket is
   * queued waits for it instead of answering state the write will change.
   */
  const readTicket = <T>(
    workspaceId: string,
    issueId: string,
    operation: string,
    load: () => Promise<T>,
  ): Promise<T> =>
    options.ticketOperations
      ? options.ticketOperations.runRead({ workspaceId, issueId, operation }, load)
      : load();

  const busyBursts = new Map<string, {
    count: number;
    maxQueued: number;
    timer: ReturnType<typeof setTimeout>;
  }>();
  const recordBusyBurst = (workspaceId: string) => {
    const queued = options.readQueueDepth?.().queued ?? 0;
    const current = busyBursts.get(workspaceId);
    if (current) {
      current.count += 1;
      current.maxQueued = Math.max(current.maxQueued, queued);
      return;
    }
    const timer = setTimeout(() => {
      const burst = busyBursts.get(workspaceId);
      busyBursts.delete(workspaceId);
      if (burst && options.log) {
        const active = options.readQueueDepth?.().active ?? 0;
        options.log.warn(
          `factory: delivery read burst busy workspace=${workspaceId} rejected=${burst.count} queue_depth=${burst.maxQueued} active=${active}`,
        );
      }
    }, 1_000);
    timer.unref?.();
    busyBursts.set(workspaceId, { count: 1, maxQueued: queued, timer });
  };
  const schemaVersion = options.schemaVersion ?? FACTORY_VIEWER_SCHEMA_VERSION;
  const configuredIds = (): string[] =>
    typeof registry.configuredIds === "function" ? registry.configuredIds() : registry.ids();
  const authorizer = resolveFactoryViewerAuthorizer(registry, options.authorizer);
  const requestCaller = (request: FactoryViewerRequest): FactoryViewerCaller => {
    const authority = options.readRequestAuthority
      ? options.readRequestAuthority()
      : getGatewayRequestAuthorityV1();
    return callerOf(request, authority);
  };

  /** True only when this workspace is inside the configured write allowlist. */
  const writableWorkspace = (workspaceId: string): boolean =>
    Boolean(options.writes?.enabled) &&
    ((options.writes?.workspaces.includes("*") === true && configuredIds().includes(workspaceId)) ||
      options.writes?.workspaces.includes(workspaceId) === true);

  // Bounded aggregate counters for the read path. The plugin supplies the
  // instance so the per-ticket registry can report coalesced reads later.
  const readPathMetrics = options.readPathMetrics ?? new ReadPathMetrics({
    readQueueDepth: options.readQueueDepth,
  });

  const register = (
    method: string,
    handler: (
      params: Record<string, unknown>,
      caller: FactoryViewerCaller,
      request: FactoryViewerRequest,
    ) => Promise<unknown>,
  ): void => {
    api.registerGatewayMethod(
      method,
      async (request) => {
        // One aggregate sample per call, never a log line. The stats read
        // itself is left uncounted so polling it stays neutral.
        const finish = method === METHODS.readPathStats
          ? undefined
          : readPathMetrics.begin(method);
        let outcome: ReadPathOutcome = { ok: false, code: "UNAVAILABLE" };
        try {
          const caller = requestCaller(request);
          if (!hasReadScope(caller)) {
            outcome = { ok: false, code: "FORBIDDEN" };
            fail(request, "FORBIDDEN", "operator.read is required");
            return;
          }
          const params = readParams(request.params);
          const payload = await handler(params, caller, request);
          outcome = { ok: true };
          request.respond(true, payload);
        } catch (error) {
          const failure = publicFailure(error);
          outcome = { ok: false, code: failure.code };
          if (failure.code === "BUSY" && isRecord(request.params)) {
            const workspaceId = request.params.workspaceId;
            if (typeof workspaceId === "string") recordBusyBurst(workspaceId);
          }
          fail(request, failure.code, failure.message);
        } finally {
          finish?.(outcome);
        }
      },
      { scope: READ_SCOPE },
    );
  };

  const requireWorkspace = async (
    params: Record<string, unknown>,
    caller: FactoryViewerCaller,
  ): Promise<string> => {
    const workspaceId = readWorkspaceId(params, "workspaceId");
    await assertAllowed(authorizer, caller, workspaceId);
    // Authorization proves the caller may ask about this id, not that the id
    // still exists. Resolve it before any RPC can branch on a stale or
    // invented destination. Unknown ids stay path-free and cannot fall
    // through to a different configured store.
    registry.resolve(workspaceId);
    return workspaceId;
  };

  const delivery = createDeliveryState(options);
  options.onDeliveryState?.(delivery);
  const context: ReadContext = {
    options, register, authorizer, schemaVersion, requestCaller, requireWorkspace,
    writableWorkspace, configuredIds,
  };

  if (options.storeBootstrap) {
    api.registerGatewayMethod(
      METHODS.storeBootstrap,
      async (request) => {
        try {
          const caller = requestCaller(request);
          if (!caller.scopes.includes(ADMIN_SCOPE)) {
            fail(request, "FORBIDDEN", "operator.admin is required");
            return;
          }
          const params = readParams(request.params);
          assertKeys(params, []);
          request.respond(true, await options.storeBootstrap!.bootstrap());
        } catch (error) {
          const failure = publicFailure(error);
          fail(request, failure.code, failure.message);
        }
      },
      { scope: ADMIN_SCOPE },
    );
  }

  registerWorkspaceList(context, delivery);

  register(METHODS.startupPreflight, async (params, caller) => {
    assertKeys(params, ["workspaceId", "refresh"]);
    const workspaceId = await requireWorkspace(params, caller);
    if (params.refresh !== undefined && typeof params.refresh !== "boolean") {
      throw new ViewerFailure("INVALID_REQUEST", "refresh must be a boolean");
    }
    if (!options.startupPreflight) {
      throw new ViewerFailure("UNAVAILABLE", "Factory startup preflight is unavailable");
    }
    return options.startupPreflight.check(workspaceId, params.refresh === true);
  });

  // Read-only diagnostics for the read path: per-method call, success, BUSY,
  // latency and queue-high-water counters since the current window started.
  register(METHODS.readPathStats, async (params, caller) => {
    assertKeys(params, ["reset"]);
    // Reading the counters needs operator.read; clearing them is a test and
    // operator action and needs operator.write.
    if (params.reset === true) {
      if (!hasWriteScope(caller)) {
        throw new ViewerFailure("FORBIDDEN", "operator.write is required to reset read-path counters");
      }
      readPathMetrics.reset();
    }
    return { schemaVersion, ...readPathMetrics.snapshot() };
  });

  registerStoreReadsAndAdoption(context);
  registerSnapshotAndBoardReads(context, delivery);
  registerIssueReads(context, readTicket);
  registerSchedulerOrders(context);
  registerWorktreeRead(context);
  registerSnapshotRefresh(context);
  registerDeliveryReads(context, delivery);

  const WRITE_METHODS = new Set<string>([
    METHODS.writeComment,
    METHODS.writeScheduler,
    METHODS.sessionClaim,
    METHODS.writeCreate,
    METHODS.writeStatus,
    METHODS.writeAssign,
    METHODS.writeUpdate,
    METHODS.writeDependencyAdd,
    METHODS.writeDependencyRemove,
    METHODS.writeDelete,
    METHODS.writeIntegration,
    METHODS.writeReview,
    METHODS.writeRecovery,
    METHODS.writeDeliveryRecover,
    METHODS.writeDeliverySetup,
    METHODS.writeReconcilerConfirm,
    METHODS.phaseDispatch,
    METHODS.worktreeSource,
    METHODS.worktreePreflight,
    METHODS.boardUpsert,
    METHODS.boardDelete,
    METHODS.storeAdopt,
    METHODS.storeIgnore,
    METHODS.storeForget,
  ]);
  const controlMethods = new Set<string>([
    METHODS.storeBootstrap,
    METHODS.schedulerStart,
    METHODS.schedulerPause,
    METHODS.schedulerLaunchConfirm,
    METHODS.schedulerScanReport,
    METHODS.schedulerAutomationCheck,
  ]);
  const registered: string[] = Object.values(METHODS).filter(
    (method) => !WRITE_METHODS.has(method) && !controlMethods.has(method),
  );
  if (options.storeBootstrap) registered.push(METHODS.storeBootstrap);
  if (options.storeAdoption) {
    registered.push(METHODS.storeAdopt, METHODS.storeIgnore, METHODS.storeForget);
  }

  registerSchedulerControl(context, registered);

  // Mutations exist only when the operator enabled them; otherwise the methods
  // are not registered at all, so a stale client gets UNKNOWN_METHOD. This gate
  // reads configuration, never `store.transport` capabilities: a bd serve that
  // advertises writes must not widen the surface the operator left read-only
  // (ob-3i5.203.7). The composed store client refuses writes under the same
  // switch, so the boundary does not depend on this registration alone.
  if (options.writes?.enabled && options.writer) {
    const settings = options.writes;
    // A write can change the ticket, a board default or the policy; resolved
    // requirements must not survive it, whatever the outcome.
    const delegate = options.writer;
    const writer = {
      write: async (
        workspaceId: string,
        request: import("../store/write-commands.ts").FactoryWriteRequest,
      ) => {
        try {
          return await delegate.write(workspaceId, request);
        } finally {
          delivery.clearRequirements(workspaceId);
        }
      },
    };
    const writable = (workspaceId: string): boolean =>
      (settings.workspaces.includes("*") && configuredIds().includes(workspaceId)) ||
      settings.workspaces.includes(workspaceId);

    registerWorktreeWrites(context, registered, writable);

    /**
     * Runs one ticket-scoped write through the registry: FIFO per ticket, and a
     * write that had to wait re-reads the ticket so a stale status or update
     * time is refused as a conflict before it runs. Writes without a ticket id
     * and registries that are absent keep their previous path.
     */
    const runTicketWrite = async (
      params: Record<string, unknown>,
      operation: () => Promise<unknown>,
    ): Promise<unknown> => {
      const operations = options.ticketOperations;
      const workspaceId = typeof params.workspaceId === "string" ? params.workspaceId : "";
      const issueId =
        typeof params.issueId === "string" && ISSUE_ID.test(params.issueId) ? params.issueId : "";
      if (!operations || !workspaceId || !issueId) return operation();
      try {
        return await operations.runWrite({ workspaceId, issueId }, operation, {
          ...(typeof params.expectedStatus === "string"
            ? { expectedStatus: params.expectedStatus }
            : {}),
          ...(typeof params.expectedUpdatedAt === "number"
            ? { expectedUpdatedAt: params.expectedUpdatedAt }
            : {}),
        });
      } catch (error) {
        if (error instanceof TicketConflictError) {
          throw new ViewerFailure("CONFLICT", error.message);
        }
        throw error;
      }
    };

    const registerWrite = (
      method: string,
      handler: (
        params: Record<string, unknown>,
        caller: FactoryViewerCaller,
      ) => Promise<unknown>,
    ): void => {
      const invoke = async (
        params: Record<string, unknown>,
        caller: FactoryViewerCaller,
      ): Promise<unknown> => {
        const payload = await runTicketWrite(params, () => handler(params, caller));
        if (typeof params.workspaceId === "string") snapshots.invalidate(params.workspaceId);
        return payload;
      };
      api.registerGatewayMethod(
        method,
        async (request) => {
          try {
            const caller = requestCaller(request);
            if (!hasWriteScope(caller)) {
              fail(request, "FORBIDDEN", "operator.write is required");
              return;
            }
            const params = readParams(request.params);
            const payload = await invoke(params, caller);
            request.respond(true, payload);
          } catch (error) {
            const failure = publicFailure(error);
            fail(request, failure.code, failure.message);
          }
        },
        { scope: WRITE_SCOPE },
      );
      if (method === METHODS.writeIntegration) {
        options.onDeliveryIntegration?.((params) => {
          const workspaceId = typeof params.workspaceId === "string" ? params.workspaceId : "";
          return invoke(params, {
            scopes: [READ_SCOPE, WRITE_SCOPE, ...(workspaceId ? [`ws:${workspaceId}`] : [])],
          });
        });
      }
      registered.push(method);
    };

    const requireWritableWorkspace = async (
      params: Record<string, unknown>,
      caller: FactoryViewerCaller,
    ): Promise<string> => {
      const workspaceId = await requireWorkspace(params, caller);
      if (!writable(workspaceId)) {
        throw new ViewerFailure("FORBIDDEN", "Writes are not enabled for this workspace");
      }
      return workspaceId;
    };

    const writeContext: WriteContext = {
      ...context, settings, writer, registerWrite, requireWritableWorkspace,
    };
    registerWrite(METHODS.phaseDispatch, async (params, caller) => {
        if (!options.phaseDispatcher) throw new ViewerFailure("UNAVAILABLE", "Ticket phase dispatch is unavailable");
        assertKeys(params, [
          "workspaceId", "ticketId", "phase", "initiator", "schedulerToken", "scheduler",
          "reconcileOnly", "recovery", "unblock", "discussion", "customAction",
        ]);
        const workspaceId = await requireWritableWorkspace(params, caller);
        const ticketId = readIssueId(params, "ticketId");
        const phase = params.phase;
        if (typeof phase !== "string" || ![
          "implementation", "review", "integration", "resume", "verify", "unblock", "recovery",
          "discussion", "action",
        ].includes(phase)) throw new ViewerFailure("INVALID_REQUEST", "phase is invalid");
        if (params.initiator !== "manual" && params.initiator !== "scheduler") {
            throw new ViewerFailure("INVALID_REQUEST", "initiator is invalid");
        }
        if (params.initiator === "scheduler" && typeof params.schedulerToken !== "string") {
          throw new ViewerFailure("INVALID_REQUEST", "scheduler dispatch requires a token");
        }
        return options.phaseDispatcher.dispatch({
            workspaceId,
            ticketId,
            phase: phase as import("../sessions/ticket-phase-dispatcher.ts").TicketPhaseIntent,
            initiator: params.initiator,
            ...(params.initiator === "scheduler" && typeof params.schedulerToken === "string"
              ? { schedulerToken: params.schedulerToken }
              : {}),
            ...(isRecord(params.scheduler) && params.scheduler.mode === "exclusive-direct"
              ? { scheduler: { mode: "exclusive-direct" as const } }
              : {}),
            ...(params.reconcileOnly === true ? { reconcileOnly: true } : {}),
            ...(isRecord(params.discussion) ? {
              discussion: typeof params.discussion.agentId === "string"
                ? { agentId: params.discussion.agentId }
                : {},
            } : {}),
            ...(isRecord(params.customAction) && typeof params.customAction.title === "string"
              ? { customAction: { title: params.customAction.title } }
              : {}),
            ...(isRecord(params.recovery) ? {
              recovery: {
                action: typeof params.recovery.action === "string" ? params.recovery.action : "recover",
                ...(typeof params.recovery.phase === "string"
                  ? { phase: params.recovery.phase as import("../../shared/nudge-policy.ts").DeliveryPhase }
                  : {}),
                ...(typeof params.recovery.episode === "string"
                  ? { episode: params.recovery.episode }
                  : {}),
                ...(typeof params.recovery.blockerCode === "string" ? { blockerCode: params.recovery.blockerCode } : {}),
                ...(typeof params.recovery.readinessRevision === "string"
                  ? { readinessRevision: params.recovery.readinessRevision } : {}),
              },
            } : {}),
            ...(isRecord(params.unblock) && typeof params.unblock.reportId === "string" && Array.isArray(params.unblock.answers)
              ? {
                  unblock: {
                    reportId: params.unblock.reportId,
                    ...(typeof params.unblock.blockedText === "string"
                      ? { blockedText: params.unblock.blockedText } : {}),
                    answers: params.unblock.answers.flatMap((entry) => isRecord(entry) &&
                      typeof entry.number === "number" && typeof entry.question === "string" &&
                      typeof entry.answer === "string"
                      ? [{ number: entry.number, question: entry.question, answer: entry.answer }]
                      : []),
                  },
                }
              : {}),
          });
      });
    registerStoreWrites(writeContext);
    registerDashboardSettings(writeContext, registered);
    registerSessionClaim(writeContext);
    registerDeliveryWrites(writeContext, delivery);
    registerReconcilerConfirmationWrite(writeContext);
    const guardDeliveryTransition = createDeliveryTransitionGuard(options, delivery);
    options.onDeliveryStatusTransition?.(async (input) => {
      if (!writable(input.workspaceId)) {
        throw new ViewerFailure("FORBIDDEN", "Writes are not enabled for this workspace");
      }
      const fresh = await delivery.readCachedDelivery(input.workspaceId, input.ticketId, undefined, { refresh: true });
      const row = fresh.row;
      if (row.status !== input.expectedStatus || row.assignee !== input.expectedAssignee) {
        throw new ViewerFailure("CONFLICT", "The ticket status or assignee changed before reconciliation");
      }
      if (fresh.policy.status !== "initialized" || fresh.policy.revision !== input.expectedPolicyRevision) {
        throw new ViewerFailure("CONFLICT", "The delivery policy changed before reconciliation");
      }
      if (fresh.readiness.headSha !== input.expectedHeadSha) {
        throw new ViewerFailure("CONFLICT", "The source SHA changed before reconciliation");
      }
      const readinessRevision = deliveryReadinessRevision({
        headSha: fresh.readiness.headSha,
        targetSha: fresh.readiness.targetSha,
        worktreeClean: fresh.readiness.worktreeClean,
        ...(fresh.readiness.check ? { check: fresh.readiness.check } : {}),
        ...(fresh.readiness.staleCheck ? { staleCheck: fresh.readiness.staleCheck } : {}),
        ...(fresh.readiness.review ? { review: fresh.readiness.review } : {}),
        ...(fresh.readiness.agentReview ? { agentReview: fresh.readiness.agentReview } : {}),
        ...(fresh.readiness.humanReview ? { humanReview: fresh.readiness.humanReview } : {}),
        ...(fresh.readiness.effectiveReview ? { effectiveReview: fresh.readiness.effectiveReview } : {}),
        reviewRound: fresh.readiness.reviewRound,
        ...(fresh.readiness.reviewMaxRounds !== undefined
          ? { reviewMaxRounds: fresh.readiness.reviewMaxRounds }
          : {}),
        ...(fresh.readiness.staleReview ? { staleReview: fresh.readiness.staleReview } : {}),
        rejectedReviews: fresh.readiness.rejectedReviews,
        blockers: fresh.readiness.blockers,
        ...(fresh.readiness.requirements ? { requirements: fresh.readiness.requirements } : {}),
      });
      if (input.expectedReadinessRevision && readinessRevision !== input.expectedReadinessRevision) {
        throw new ViewerFailure("CONFLICT", "The delivery readiness changed before reconciliation");
      }
      const evidenceState = readDeliveryEvidenceMetadata(row.metadata);
      await guardDeliveryTransition(input.workspaceId, input.ticketId, {
        status: input.status,
        expectedStatus: input.expectedStatus,
        expectedPolicyRevision: input.expectedPolicyRevision,
        expectedEvidenceRevision: deliveryEvidenceRevision(evidenceState),
      });
      const result = await writer.write(input.workspaceId, {
        kind: "status",
        id: input.ticketId,
        status: input.status,
        expectedStatus: input.expectedStatus,
        expectedAssignee: input.expectedAssignee,
      });
      if (!result.ok) throw new ViewerFailure(
        result.error.code === "conflict" ? "CONFLICT" : "UNAVAILABLE",
        result.error.message,
      );
      const verify = await options.repository.readFresh(input.workspaceId, { command: "show", id: input.ticketId });
      const written = verify.ok && Array.isArray(verify.value) ? verify.value[0] : undefined;
      if (!isRecord(written) || written.status !== input.status || written.assignee !== input.expectedAssignee) {
        throw new ViewerFailure("UNAVAILABLE", "The guarded reconciliation write could not be verified");
      }
    });
    registerIssueStatusAndAssignmentWrites(writeContext, guardDeliveryTransition);
    registerSchedulerWrite(writeContext);
    registerIssueCrudWrites(writeContext);
    registerBoardWrites(writeContext);
  }

  return registered;
}

/**
 * Registers the same read surface while the plugin is unconfigured. Every call
 * fails closed with a setup code; nothing touches a store.
 */
export function registerUnavailableViewerGateway(
  api: FactoryViewerGatewayHost,
  message: string,
): string[] {
  // Only the read surface is registered when the plugin is not configured; a
  // write method must never exist merely because configuration failed.
  const reads = Object.values(METHODS).filter(
    (method) =>
      method !== METHODS.writeComment &&
      method !== METHODS.storeBootstrap &&
      method !== METHODS.phaseDispatch &&
      method !== METHODS.writeScheduler &&
      method !== METHODS.writeCreate &&
      method !== METHODS.writeStatus &&
      method !== METHODS.writeAssign &&
      method !== METHODS.writeAssignCascade &&
      method !== METHODS.writeUpdate &&
      method !== METHODS.writeDependencyAdd &&
      method !== METHODS.writeDependencyRemove &&
      method !== METHODS.writeDelete &&
      method !== METHODS.writeIntegration &&
      method !== METHODS.writeReview &&
      method !== METHODS.writeRecovery &&
      method !== METHODS.writeDeliveryRecover &&
      method !== METHODS.writePublication &&
      method !== METHODS.writeDeliverySetup &&
      method !== METHODS.writeReconcilerConfirm &&
      method !== METHODS.writeStore &&
      method !== METHODS.writeDashboardSettings &&
      method !== METHODS.sessionClaim &&
      method !== METHODS.storeAdopt &&
      method !== METHODS.storeIgnore &&
      method !== METHODS.storeForget &&
      method !== METHODS.worktreeSource &&
      method !== METHODS.worktreePreflight &&
      method !== METHODS.boardUpsert &&
      method !== METHODS.boardDelete &&
      method !== METHODS.schedulerStatus &&
      method !== METHODS.schedulerStart &&
      method !== METHODS.schedulerPause &&
      method !== METHODS.schedulerAutomationCheck &&
      method !== METHODS.schedulerLaunchConfirm &&
      method !== METHODS.schedulerScanReport,
  );
  for (const method of reads) {
    api.registerGatewayMethod(
      method,
      (request) => {
        request.respond(false, undefined, { code: "CONFIGURATION_REQUIRED", message });
      },
      { scope: READ_SCOPE },
    );
  }
  return reads;
}
