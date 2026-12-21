import {
  ticketResolutionFromError,
  ticketResolutionFromPayload,
} from "../../shared/session-cleanup.ts";
import {
  DEFAULT_ARCHIVE_IDLE_MS,
  MAX_ARCHIVE_IDLE_MS,
} from "../../shared/session-archive-guard.ts";
import { deliveryReadinessRevision } from "../../shared/delivery-blockers.ts";
import {
  DEFAULT_NUDGE_POLICY,
  withDashboardNudge,
  withDashboardWakeUp,
} from "../../shared/nudge-policy.ts";
import type { PromptBoardContext, PromptPluginContext } from "../../shared/prompt-context.ts";
import { hasTicketCodeEvidence } from "../../shared/ticket-execution-mode.ts";
import { storeProjectionIdentityOf } from "../../shared/store-projection.ts";
import { readFactoryPluginConfig, type DeliveryReconcilerConfig, type FactoryPluginConfig, type FactoryPromptsConfig, type FactorySchedulerConfig, type FactorySessionsConfig } from "./config.ts";
import type { FactoryPluginHost } from "./host.ts";
import { readDeliveryPolicy, type DeliveryPolicy, type DeliveryPolicyState } from "../delivery/delivery-policy.ts";
import { seedDeliveryDefaults } from "../delivery/delivery-setup.ts";
import { NonGitDelivery } from "../gateway/delivery-state.ts";
import { observePullRequest } from "../delivery/pull-request-observation.ts";
import { appendRepositoryAutoMergeBlockers } from "../delivery/repository-auto-merge.ts";
import { runDeliveryCommand } from "../delivery/delivery-integration-host.ts";
import type { GatewayDeliveryState } from "../gateway/contracts.ts";
import { attachNativePrAutomations } from "./native-pr-automation-composition.ts";
import { closeCompletedEpics } from "../scheduler/scheduler-epic-close.ts";
import {
  inspectFactorySchedulerAutomation,
  reconcileFactorySchedulerAutomation,
  type FactorySchedulerAutomationOptions,
  type FactorySchedulerCronService,
} from "../scheduler/scheduler-automation-declare.ts";
import { probeGatewayRequest } from "../scheduler/scheduler-host.ts";
import { readBackendSessionLinksWithRunState } from "../scheduler/scheduler-session-links.ts";
import {
  createFactorySchedulerService,
  createSchedulerStateStore,
  type FactorySchedulerControl,
} from "../scheduler/scheduler-service.ts";
import { reconcileTicketCustody } from "../scheduler/worktree-custody.ts";
import { createReconcilerConfirmations } from "../scheduler/reconciler-confirmations.ts";
import {
  createPrObservationStore,
  PR_OBSERVATION_STORE_NAMESPACE,
} from "../scheduler/pr-observation-store.ts";
import { createTicketClaim } from "../sessions/ticket-claim.ts";
import { decodeShowPayload } from "../store/decode.ts";
import type { FactoryRepository } from "../store/repository.ts";
import { isBdVersionSupported } from "../store/bd-version.ts";
import type { DashboardSettingsResolution, DashboardSettingsService } from "../store/dashboard-settings.ts";
import { FactorySnapshotService, type SnapshotView } from "../store/snapshots.ts";
import type { WorkspaceRegistry } from "../store/workspaces.ts";
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
export function composeReconcilerConfirmations(
  api: FactoryPluginHost,
): ReturnType<typeof createReconcilerConfirmations> | undefined {
  const openStore = api.runtime?.state?.openKeyedStoreV2;
  if (!api.runtime || typeof openStore !== "function") return undefined;
  const store = openStore.call(api.runtime.state, {
    namespace: "factory-reconciler",
    retention: "retained",
  });
  return createReconcilerConfirmations({
    lookup: store.lookup.bind(store),
    register: store.register.bind(store),
  });
}
export function composePrObservationStore(
  api: FactoryPluginHost,
): ReturnType<typeof createPrObservationStore> | undefined {
  const openStore = api.runtime?.state?.openKeyedStoreV2;
  if (!api.runtime || typeof openStore !== "function") return undefined;
  const store = openStore.call(api.runtime.state, {
    namespace: PR_OBSERVATION_STORE_NAMESPACE,
    retention: "retained",
  });
  return createPrObservationStore({
    lookup: store.lookup.bind(store),
    register: store.register.bind(store),
  });
}
export function resolveServiceCron(ctx: unknown): FactorySchedulerCronService | null {
  if (!isRecord(ctx) || typeof ctx.getCron !== "function") return null;
  try {
    const cron = (ctx.getCron as () => unknown)();
    return isRecord(cron) && typeof cron.list === "function"
      ? (cron as unknown as FactorySchedulerCronService)
      : null;
  } catch {
    return null;
  }
}
function readSystemAgentId(api: FactoryPluginHost): string | undefined {
  try {
    const value = api.runtime?.config?.current?.()?.agents?.defaults?.systemAgent?.agentId;
    return typeof value === "string" && value.trim() ? value.trim() : undefined;
  } catch {
    return undefined;
  }
}
export function schedulerAutomationOptions(
  api: FactoryPluginHost,
  input: {
    readonly enabled: boolean;
    readonly config?: FactorySchedulerConfig;
    readonly sessions?: FactorySessionsConfig;
    readonly workspaceIds: readonly string[];
    readonly pluginRoot: string;
    readonly repair?: boolean;
  },
): FactorySchedulerAutomationOptions {
  let live: FactoryPluginConfig | undefined;
  let liveRaw: unknown;
  try {
    liveRaw = api.runtime?.config?.current?.()?.plugins?.entries?.factory?.config;
    if (liveRaw !== undefined) {
      const parsed = readFactoryPluginConfig(liveRaw);
      if (!parsed.error) live = parsed.config;
    }
  } catch {
    live = undefined;
  }
  const scheduler = live?.scheduler ?? input.config;
  const sessions = live?.sessions ?? input.sessions;
  const agentId = scheduler?.agentId ?? readSystemAgentId(api);
  const raw = liveRaw === undefined ? api.pluginConfig : liveRaw;
  const rawScheduler = isRecord(raw) && isRecord(raw.scheduler) ? raw.scheduler : undefined;
  return {
    enabled: live ? live.scheduler?.enabled === true : input.enabled,
    ...(rawScheduler?.enabled === false ? { removeManaged: true } : {}),
    workspaceIds: input.workspaceIds,
    pluginRoot: input.pluginRoot,
    archiveIdleMs: sessions?.archiveOnDepartureIdleMs ?? DEFAULT_ARCHIVE_IDLE_MS,
    archiveOnDeparture: sessions?.archiveOnDeparture !== false,
    ...(agentId ? { agentId } : {}),
    ...(scheduler?.dispatchInterval ? { dispatchInterval: scheduler.dispatchInterval } : {}),
    ...(sessions?.group ? { group: sessions.group } : {}),
    ...(input.repair ? { repair: true } : {}),
  };
}
/**
 * Built from the same public pieces the UI uses. A missing keyed store or
 * runtime means the host cannot own the state, and the scheduler stays off
 * rather than keeping intent only in memory.
 */
export function createSchedulerControl(
  api: FactoryPluginHost,
  input: {
    readonly config?: FactorySchedulerConfig;
    readonly sessionClaim?: ReturnType<typeof createTicketClaim>;
    readonly reconcileCustody: (workspaceId: string, issueId: string, root: string, restore: boolean) =>
      ReturnType<typeof reconcileTicketCustody>;
    /** Sessions settings parsed at load, used when the live read is unavailable. */
    readonly sessions?: FactorySessionsConfig;
    /** Prompt defaults parsed at load, used when the live read is unavailable. */
    readonly prompts?: FactoryPromptsConfig;
    readonly workspaceIds: readonly string[] | (() => readonly string[]);
    readonly snapshots: FactorySnapshotService;
    readonly repository: FactoryRepository;
    readonly registry: WorkspaceRegistry;
    readonly isCurrent: () => boolean;
    readonly deliveryDefaults: DeliveryPolicy;
    readonly deliveryReconciler: DeliveryReconcilerConfig;
    readonly deliveryGithub: Parameters<typeof createFactorySchedulerService>[0]["deliveryGithub"];
    readonly reconcilerConfirmations?: ReturnType<typeof createReconcilerConfirmations>;
    readonly applyDeliveryReconciliation?: Parameters<typeof createFactorySchedulerService>[0]["applyDeliveryReconciliation"];
    readonly canWriteWorkspace: (workspaceId: string) => boolean;
    readonly workspaceRoot: (workspaceId: string) => string;
    readonly phaseDispatcher?: Parameters<typeof createFactorySchedulerService>[0]["phaseDispatcher"];
    readonly promptBoardFor?: (
      workspaceId: string,
      ticketId: string,
      policy?: DeliveryPolicyState,
    ) => Promise<PromptBoardContext>;
    readonly promptPlugin?: PromptPluginContext;
    readonly pluginRoot: string;
    /** Per-dashboard settings seam; a read failure keeps the plugin defaults. */
    readonly dashboard?: DashboardSettingsService;
    /** Delivery reads shared with the viewer; the scheduler must not use gateway.request. */
    readonly deliveryState?: () => GatewayDeliveryState | undefined;
    /** Guarded delivery write shared with the scheduler without Gateway trust. */
  },
): (FactorySchedulerControl & {
  startService(ctx: any): Promise<boolean>;
  stopService(): Promise<void>;
  reconcilerConfirmations: ReturnType<typeof createReconcilerConfirmations>;
  nativePrAutomations?: import("../delivery/native-pr-automations.ts").NativePrAutomationCoordinator;
}) | undefined {
  const config = input.config;
  if (!config?.enabled) return undefined;
  const runtime = api.runtime;
  const openStore = runtime?.state?.openKeyedStoreV2;
  if (!runtime || typeof openStore !== "function") {
    api.logger.warn(
      "factory: no runtime keyed store is available; the Gateway-owned scheduler is disabled",
    );
    return undefined;
  }
  const agentIds = readAgentIds(runtime);
  const reconcilerConfirmations = input.reconcilerConfirmations ?? composeReconcilerConfirmations(api);
  if (!reconcilerConfirmations) return undefined;
  const prObservations = composePrObservationStore(api);
  const readiness = new Map<string, { readyIds?: readonly string[]; readyError?: string }>();
  const snapshotIdentity = new Map<string, import("../../shared/scheduler-lifecycle.ts").SchedulerSnapshotIdentity>();
  const nudge = config.nudge ?? DEFAULT_NUDGE_POLICY;
  /** Per-store overrides are resolved once at the start of each pass. */
  const overrides = new Map<string, {
    capacity?: number;
    settings?: DashboardSettingsResolution;
    cleanupOrphanSessions?: boolean;
    policy?: { mode: "off" | "auto" | "required"; baseRef?: string; name?: string };
  }>();
  const refreshOverrides = async (workspaceId: string): Promise<void> => {
    if (!input.dashboard) return;
    try {
      const resolved = await input.dashboard.read(workspaceId, { fresh: true });
      const sessions = resolved.sessions;
      overrides.set(workspaceId, {
        settings: resolved,
        cleanupOrphanSessions: resolved.schedulerCleanupOrphanSessions,
        ...(resolved.schedulerCapacity !== undefined
          ? { capacity: resolved.schedulerCapacity }
          : {}),
        ...(sessions
          ? {
              policy: {
                mode: sessions.worktree ?? "off",
                ...(sessions.worktreeBaseRef ? { baseRef: sessions.worktreeBaseRef } : {}),
                ...(sessions.worktreeName ? { name: sessions.worktreeName } : {}),
              },
            }
          : {}),
      });
    } catch (error) {
      // A store read failure disables per-dashboard authorization for this pass.
      overrides.delete(workspaceId);
      api.logger.warn(`factory scheduler: dashboard settings unavailable (${workspaceId}); dependency unblocking disabled: ${String(error)}`);
    }
  };
  const service = createFactorySchedulerService({
    ...(input.phaseDispatcher ? { phaseDispatcher: input.phaseDispatcher } : {}),
    isCurrent: () => input.isCurrent(),
    config: { ...config, nudge },
    deliveryReconciler: input.deliveryReconciler,
    deliveryGithub: input.deliveryGithub,
    ...(prObservations ? {
      prObservations,
      observePullRequest: ({ repositoryRoot, pullRequestUrl }: {
        readonly repositoryRoot: string;
        readonly pullRequestUrl: string;
      }) => observePullRequest({
        repositoryRoot,
        pullRequestUrl,
        run: runDeliveryCommand,
      }),
    } : {}),
    reconcilerConfirmations,
    ...(prObservations ? {
      markPrObservationHandled: (value) => prObservations.markHandled(value),
    } : {}),
    ...(input.applyDeliveryReconciliation
      ? { applyDeliveryReconciliation: input.applyDeliveryReconciliation }
      : {}),
    ...(input.sessionClaim ? { sessionClaim: input.sessionClaim } : {}),
    workspaceIds: input.workspaceIds,
    agentIds,
    groupFor: (workspaceId) =>
      overrides.get(workspaceId)?.settings?.sessions?.group ?? input.sessions?.group,
    nudgeFor: (workspaceId) =>
      withDashboardNudge(
        withDashboardWakeUp(
          nudge,
          overrides.get(workspaceId)?.settings?.sessions?.wakeUpEnabled ??
            input.sessions?.wakeUpEnabled,
        ),
        overrides.get(workspaceId)?.settings?.nudge,
      ),
    deliveryNudgeFor: (workspaceId) =>
      overrides.get(workspaceId)?.settings?.prompts?.deliveryNudge ?? input.prompts?.deliveryNudge,
    wakeUpFor: (workspaceId) => overrides.get(workspaceId)?.settings?.prompts?.wakeUp ?? input.prompts?.wakeUp,
    ...(input.promptBoardFor ? { promptBoardFor: input.promptBoardFor } : {}),
    ...(input.promptPlugin ? { promptPlugin: input.promptPlugin } : {}),
    workspacePolicy: {
      mode: input.sessions?.worktree ?? "off",
      ...(input.sessions?.worktreeBaseRef ? { baseRef: input.sessions.worktreeBaseRef } : {}),
      ...(input.sessions?.worktreeName ? { name: input.sessions.worktreeName } : {}),
    },
    ...(input.dashboard
      ? {
          closeCompletedEpics: (workspaceId, scope, isCurrent) => closeCompletedEpics({
            repository: input.repository,
            workspaceId,
            scope,
            isCurrent,
            enabled: async () => input.canWriteWorkspace(workspaceId) &&
              (await input.dashboard!.read(workspaceId, { fresh: true })).schedulerAutoCloseCompletedEpics,
            supportsGuardedClose: async () => {
              // Supported store releases provide conditional status writes on
              // both the CLI and the HTTP update adapter.
              const context = await input.repository.readFresh<{ bd_version?: string }>(
                workspaceId, { command: "context" },
              );
              return context.ok && typeof context.value?.bd_version === "string" &&
                isBdVersionSupported(context.value.bd_version);
            },
            readLinks: () => readBackendSessionLinksWithRunState(runtime, agentIds, true),
            log: (message) => api.logger.info(message),
            invalidate: () => input.snapshots.invalidate(workspaceId),
          }),
          cleanupOrphanSessionsFor: (workspaceId: string) =>
            overrides.get(workspaceId)?.cleanupOrphanSessions === true,
          unblockWhenDependenciesClosedFor: (workspaceId: string) => overrides.get(workspaceId)?.settings?.schedulerUnblockWhenDependenciesClosed === true,
          resolveCleanupTicket: async (workspaceId: string, ticketId: string) => {
            const result = await input.repository.readFresh(workspaceId, { command: "show", id: ticketId });
            if (!result.ok) {
              // The runner labels any exit-1 JSON error envelope "not_found".
              // Require bd show's explicit missing-issue response, not just that label.
              const gone = result.error.code === "not_found" &&
                result.error.message === "no issues found matching the provided IDs";
              return ticketResolutionFromError(gone ? { code: "NOT_FOUND" } : result.error);
            }
            const issue = decodeShowPayload(result.value).issues.find((row) => row.id === ticketId);
            return ticketResolutionFromPayload({ issue });
          },
          capacityFor: (workspaceId: string) =>
            overrides.get(workspaceId)?.capacity ?? config.capacity,
          workspacePolicyFor: (workspaceId: string) =>
            overrides.get(workspaceId)?.policy ?? {
              mode: input.sessions?.worktree ?? "off",
              ...(input.sessions?.worktreeBaseRef
                ? { baseRef: input.sessions.worktreeBaseRef }
                : {}),
              ...(input.sessions?.worktreeName ? { name: input.sessions.worktreeName } : {}),
            },
        }
      : {}),
    store: createSchedulerStateStore(
      openStore.call(runtime.state, { namespace: "factory-scheduler", retention: "retained" }),
    ),
    runtime,
    repository: input.repository,
    workspaceRoot: input.workspaceRoot,
    invalidate: (workspaceId) => input.snapshots.invalidate(workspaceId),
    readCards: async (workspaceId) => {
      await refreshOverrides(workspaceId);
      return readSchedulerCards(input.snapshots, workspaceId, (view) => {
        snapshotIdentity.set(workspaceId, storeProjectionIdentityOf(view));
        readiness.set(workspaceId, {
          readyIds: view.health === "ok" && view.source === "live" ? view.readyIds : undefined,
          readyError: view.readyError?.message ?? view.lastError?.message,
        });
      });
    },
    readSnapshotIdentity: (workspaceId) => snapshotIdentity.get(workspaceId),
    reconcileCustody: input.reconcileCustody,
    readReadiness: (workspaceId) => readiness.get(workspaceId) ?? {},
    readAutoIntegrate: async (workspaceId) => (await input.dashboard?.read(workspaceId))?.schedulerAutoIntegrate === true,
    readDeliveryPolicy: async (workspaceId) => {
      if (input.canWriteWorkspace(workspaceId)) {
        try {
          const seeded = await seedDeliveryDefaults(
            { registry: input.registry, repository: input.repository },
            workspaceId,
            input.deliveryDefaults,
          );
          if (seeded.reason) {
            return {
              status: "invalid",
              code: "incomplete",
              diagnostics: [{ code: "missing_key", message: seeded.reason }],
              deliveryKeys: [],
            };
          }
        } catch (error) {
          return {
            status: "invalid",
            code: "incomplete",
            diagnostics: [{
              code: "missing_key",
              message: `delivery defaults not seeded: ${error instanceof Error ? error.message : "unknown failure"}`,
            }],
            deliveryKeys: [],
          };
        }
      }
      const result = await readDeliveryPolicy(input.repository, workspaceId);
      if (!result.ok) return {
            status: "invalid",
            code: "incomplete",
            diagnostics: [{ code: "missing_key", message: result.message }],
            deliveryKeys: [],
          };
      if (!input.canWriteWorkspace(workspaceId) && (
        result.state.status === "uninitialized" ||
        (result.state.status === "initialized" && result.state.defaultsApplied.length > 0)
      )) {
        return {
          status: "invalid",
          code: "incomplete",
          diagnostics: [{ code: "missing_key", message: "delivery defaults not seeded: writes disabled" }],
          deliveryKeys: result.state.status === "uninitialized" ? result.state.deliveryKeys : [],
        };
      }
      return result.state;
    },
    readDeliveryStatus: async (workspaceId, ticketId) => {
      const state = input.deliveryState?.();
      if (!state) return undefined;
      try {
        const { readiness, policy } = await state.readCachedDelivery(workspaceId, ticketId);
        const observation = prObservations
          ? await prObservations.read({ workspaceId, ticketId })
          : undefined;
        const blockers = appendRepositoryAutoMergeBlockers(readiness.blockers, policy, readiness.requirements?.mode, observation?.repositoryAutoMerge);
        const pullRequestObservation = observation?.lastFailureKind
          ? { ok: false as const, kind: observation.lastFailureKind }
          : observation?.observation && observation.revision
            ? { ok: true as const, observation: observation.observation, revision: observation.revision }
            : undefined;
        return {
          headSha: readiness.headSha,
          targetSha: readiness.targetSha,
          ...(readiness.requirements ? { requirements: readiness.requirements } : {}),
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
          ...(blockers.length ? { blockers } : {}),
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
            ...(readiness.reviewMaxRounds !== undefined ? { reviewMaxRounds: readiness.reviewMaxRounds } : {}),
            ...(readiness.staleReview ? { staleReview: readiness.staleReview } : {}),
            rejectedReviews: readiness.rejectedReviews,
            blockers,
            ...(readiness.requirements ? { requirements: readiness.requirements } : {}),
          }),
          ...(pullRequestObservation ? { pullRequestObservation } : {}),
          ...(observation?.handledReviewIds.length ? { handledReviewIds: observation.handledReviewIds } : {}),
          ...(observation?.handledThreadIds.length ? { handledThreadIds: observation.handledThreadIds } : {}),
          ...(observation?.nativeAutoFix ? { nativeAutoFix: observation.nativeAutoFix } : {}),
          ...(observation?.nativeAutoMerge ? { nativeAutoMerge: observation.nativeAutoMerge } : {}), ...(observation?.nativeAutoArchive ? { nativeAutoArchive: observation.nativeAutoArchive } : {}),
          ...(readiness.coveredSourceSha ? { publicationHeadCovered: true } : {}),
          ...(observation?.lastObservedAt ? { lastObservedAt: observation.lastObservedAt } : {}),
          ...(observation?.nextPollAt ? { nextPollAt: observation.nextPollAt } : {}),
        };
      } catch (error) {
        // A non-Git ticket has no readiness read, but its requirements still
        // decide whether any integration phase is expected.
        if (error instanceof NonGitDelivery) return { requirements: error.requirements };
        throw error;
      }
    },
    reviewCapability: async () => (await probeGatewayRequest(api.runtime)).outcome === "allowed",
    // Scheduler occupancy must be complete. Invalid or ambiguous linked rows
    // fail the pass instead of looking like an empty competing set.
    readLinks: async () => readBackendSessionLinksWithRunState(runtime, agentIds, true),
    log: (message) => api.logger.warn(message),
    archivePolicy: (workspaceId) => {
      const live = readLiveArchivePolicy(runtime, input.sessions);
      const resolved = overrides.get(workspaceId)?.settings;
      return {
        enabled: resolved?.sources["sessions.archiveOnDeparture"] === "store"
          ? resolved.sessions!.archiveOnDeparture : live.enabled,
        idleMs: resolved?.sources["sessions.archiveOnDepartureIdleMs"] === "store"
          ? resolved.sessions!.archiveOnDepartureIdleMs : live.idleMs,
      };
    },
    reconcileAutomation: async (ctx) => {
      const result = await reconcileFactorySchedulerAutomation({
        cron: resolveServiceCron(ctx),
        options: schedulerAutomationOptions(api, {
          enabled: true,
          config,
          sessions: input.sessions,
          workspaceIds: typeof input.workspaceIds === "function"
            ? input.workspaceIds()
            : input.workspaceIds,
          pluginRoot: input.pluginRoot,
          repair: ctx.repair === true,
        }),
      });
      return result.automation;
    },
    inspectAutomation: async (ctx) => inspectFactorySchedulerAutomation({
      cron: resolveServiceCron(ctx),
      options: schedulerAutomationOptions(api, {
        enabled: true,
        config,
        sessions: input.sessions,
        workspaceIds: typeof input.workspaceIds === "function"
          ? input.workspaceIds()
          : input.workspaceIds,
        pluginRoot: input.pluginRoot,
      }),
    }),
  });
  return attachNativePrAutomations(service, {
    workspaceIds: () => typeof input.workspaceIds === "function" ? input.workspaceIds() : input.workspaceIds, readCards: (workspaceId) => readSchedulerCards(input.snapshots, workspaceId), ...(prObservations ? { prObservations } : {}), isCurrent: input.isCurrent,
    resolveCron: resolveServiceCron, reconcilerConfirmations,
  });
}
/**
 * The departure-archive switch as the settings report it right now (ob-3i5.95).
 *
 * The loaded plugin config is the fallback: a host that cannot expose the
 * current configuration keeps the values parsed at load. Any value that is not
 * a valid setting is ignored instead of trusted, so a half-written settings
 * document cannot make the scheduler archive more eagerly.
 */
export function readLiveArchivePolicy(
  runtime: NonNullable<FactoryPluginHost["runtime"]>,
  loaded?: FactorySessionsConfig,
): { readonly enabled: boolean; readonly idleMs: number } {
  let raw: unknown;
  try {
    raw = runtime.config?.current?.()?.plugins?.entries?.factory?.config;
  } catch {
    raw = undefined;
  }
  const sessions = isRecord(raw) && isRecord(raw.sessions) ? raw.sessions : undefined;
  const enabled = sessions?.archiveOnDeparture;
  const idleMs = sessions?.archiveOnDepartureIdleMs;
  return {
    enabled:
      typeof enabled === "boolean" ? enabled : (loaded?.archiveOnDeparture ?? true),
    idleMs:
      typeof idleMs === "number" &&
      Number.isInteger(idleMs) &&
      idleMs >= 0 &&
      idleMs <= MAX_ARCHIVE_IDLE_MS
        ? idleMs
        : (loaded?.archiveOnDepartureIdleMs ?? DEFAULT_ARCHIVE_IDLE_MS),
  };
}
export function readAgentIds(runtime: NonNullable<FactoryPluginHost["runtime"]>): string[] {
  interface AgentsConfig {
    readonly entries?: Readonly<Record<string, unknown>>;
    readonly list?: readonly unknown[];
  }
  let config: { readonly agents?: AgentsConfig } | undefined;
  try {
    config = runtime.config?.current?.();
  } catch {
    config = undefined;
  }
  const ids = new Set<string>(["main"]);
  for (const key of Object.keys(config?.agents?.entries ?? {})) ids.add(key);
  for (const entry of config?.agents?.list ?? []) {
    if (typeof entry === "string" && entry.trim()) ids.add(entry.trim());
    else if (isRecord(entry) && typeof entry.id === "string" && entry.id.trim()) ids.add(entry.id.trim());
  }
  return [...ids];
}

export async function readSchedulerCards(snapshots: FactorySnapshotService, workspaceId: string,
  onRead?: (view: SnapshotView) => void): Promise<
  readonly {
    readonly id: string;
    readonly title: string;
    readonly status: string;
    readonly agentId?: string;
    readonly priorityValue?: number;
    readonly createdAt: number;
    readonly closedAt?: number;
    readonly dependencies?: readonly { type: string; issueId: string; dependsOnId: string }[];
    readonly schedulerToken?: string;
    readonly revision?: string;
    readonly sessionKey?: string;
    readonly type?: string;
    readonly boardId?: string;
    readonly parentId?: string;
    readonly manualOnly?: boolean;
    readonly integrationOverride?: "merge" | "pull_request" | "none";
    readonly integrationChoiceError?: string;
    readonly requirementError?: string;
    readonly repository?: string;
    readonly worktreeMode?: "managed" | "none";
    readonly worktree?: string;
    readonly worktreeBranch?: string;
    readonly worktreeBaseRef?: string;
    readonly worktreeName?: string;
    readonly workdir?: string;
    readonly delivery?: NonNullable<SnapshotView["unfiled"][number]["delivery"]>;
    readonly hasCodeEvidence?: boolean;
  }[]
> {
  // A scheduling decision must not use a board captured before the last
  // launch. `refresh` coalesces with any in-flight read and keeps no lease.
  const view = await snapshots.refresh(workspaceId);
  onRead?.(view);
  if (view.health !== "ok" || view.source !== "live") return [];
  const rows = [
    ...view.unfiled.map((row) => ({ row, boardId: undefined as string | undefined })),
    ...view.boards.flatMap((board) =>
      board.columns.flatMap((column) =>
        column.issues.map((row) => ({ row, boardId: board.key })),
      ),
    ),
  ];
  return rows.map(({ row, boardId }) => ({
    id: row.id,
    title: row.title,
    status: row.status,
    createdAt: Date.parse(row.createdAt) || 0,
    ...(row.closedAt ? { closedAt: Date.parse(row.closedAt) || 0 } : {}),
    ...(row.dependencies?.length ? { dependencies: row.dependencies } : {}),
    ...(row.assignee ? { agentId: row.assignee } : {}),
    ...(typeof row.priority === "number" ? { priorityValue: row.priority } : {}),
    ...(row.sessionKey ? { sessionKey: row.sessionKey } : {}),
    ...(row.repository ? { repository: row.repository } : {}),
    ...(row.worktree ? { worktree: row.worktree } : {}),
    ...(row.worktreeBranch ? { worktreeBranch: row.worktreeBranch } : {}),
    ...(row.worktreeMode ? { worktreeMode: row.worktreeMode } : {}),
    ...(row.worktreeBaseRef ? { worktreeBaseRef: row.worktreeBaseRef } : {}),
    ...(row.worktreeName ? { worktreeName: row.worktreeName } : {}),
    ...(row.workdir ? { workdir: row.workdir } : {}),
    ...(row.delivery ? { delivery: row.delivery } : {}),
    hasCodeEvidence: hasTicketCodeEvidence(row),
    ...(row.issueType ? { type: row.issueType } : {}),
    ...(row.parentId ? { parentId: row.parentId } : {}),
    ...(row.manualOnly === true ? { manualOnly: true } : {}),
    ...(row.integrationOverride ? { integrationOverride: row.integrationOverride } : {}),
    ...(row.integrationChoiceError ? { integrationChoiceError: row.integrationChoiceError } : {}),
    ...(row.requirementError ? { requirementError: row.requirementError } : {}),
    ...(boardId ? { boardId } : {}),
    ...(typeof row.schedulerToken === "string" && row.schedulerToken ? { schedulerToken: row.schedulerToken } : {}),
    ...(typeof row.revision === "string" && row.revision ? { revision: row.revision } : {}),
  }));
}
