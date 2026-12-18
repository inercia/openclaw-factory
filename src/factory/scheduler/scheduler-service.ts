import { automationActivationError, automationCanDispatch } from "./scheduler-automation-state.ts";
import { custodyGuidance } from "./worktree-custody.ts";
import { runSchedulerRecoveryOrchestration } from "./scheduler-recovery-orchestration.ts";
import { runSchedulerDeliveryOrchestration } from "./scheduler-delivery-orchestration.ts";
import {
  planSchedulerReconciler,
  reconcilerReceiptOf,
  type SchedulerReconcilerReceipt,
  type SchedulerReconcilerPlan,
} from "./scheduler-reconciler.ts";
import { planSchedulerSelection } from "./scheduler-selection.ts";
/**
 * Gateway-owned automatic scheduler (ob-3i5.90).
 *
 * The browser used to own Play/Pause, the captured scope and the launch loop, so
 * closing the last tab stopped admission. This service moves that ownership into
 * the Gateway: one durable intent, one token, one tracked set and one timer that
 * survives navigation, reloads and disconnected clients.
 *
 * Session execution uses the public subagent and session-entry runtime APIs.
 * Those APIs are available to locally installed plugins without granting the
 * trusted Gateway request surface. Missing runtime capabilities are reported
 * without claiming a ticket.
 *
 * Reuse, not a second opinion: eligibility, ordering, capacity and lifecycle are
 * owned by the environment-neutral shared modules. Scheduler-specific state,
 * selection, delivery and recovery orchestration remain behind focused modules;
 * this service coordinates their reads, writes and timer lifecycle.
 */

import type { ParkedWorktreeReservation } from "../../shared/scheduler-ranking.ts";
import {
  boundDetail,
  deriveScanEvent,
  readLastScan,
  type SchedulerLastScan,
  type SchedulerScanReport,
} from "./scheduler-last-scan.ts";
import {
  inspectWorktreeRetirement,
  readManagedWorktreeInventory,
  type ManagedWorktreeInventoryEntry,
} from "./worktree-retirement.ts";

import {
  liveReservations,
  freeSlots,
  trackedInProgressCount,
  trackedProjectionCounts,
  reconcileTracking,
  captureScope,
  type LaunchReservation,
  type SelectionScope,
  type TrackedTicket,
} from "../../shared/scheduler-lifecycle.ts";
import {
  linkedSessionFor,
  type SessionLinkIndex,
} from "../../shared/scheduler-discovery.ts";
import {
  isInterruptedSession,
  linkKey,
  linkedRunState,
  type TicketSessionLink,
  type LinkedSession,
} from "../../shared/session-link.ts";
import {
  runTicketDrivenPass,
  type PassCard,
  type PassResult,
  type SchedulerAdmissionStatus,
} from "../../shared/scheduler-pass.ts";
import {
  DEFAULT_DEPARTURE_ARCHIVE_POLICY,
  launchTicket,
  type DepartureArchivePolicy,
  type ExecutorClient,
  type PendingArchive,
  type SchedulerOrder,
  type WorkspacePlanSource,
} from "../../shared/scheduler-executor.ts";
import {
  inspectSchedulerHost,
  probeGatewayRequest,
  type GatewayRequestOutcome,
  type SchedulerHostCapabilities,
  type SchedulerRuntimeLike,
} from "./scheduler-host.ts";
import type {
  ManagedWorktreePreflightResult,
  SessionWorkspacePolicy,
  WorktreeInspectionResult,
} from "../../shared/session-workspace.ts";
import { cleanupSchedulerSessions } from "./scheduler-session-cleanup.ts";
import { archiveClosedTicketSessions } from "./scheduler-session-archive.ts";
import { createSchedulerRuntimeClient } from "./scheduler-runtime-client.ts";
import type { FactoryRepository } from "../store/repository.ts";
import type {
  FactorySchedulerCronService,
  SchedulerAutomationStatus,
} from "./scheduler-automation-declare.ts";
import { inspectWorktree, preflightManagedWorktree, resolveWorktreeSourceRoot } from "./worktree.ts";
import type { DeliveryPolicyState } from "../delivery/delivery-policy.ts";
import { runDeliveryCommand } from "../delivery/delivery-integration-host.ts";
import { readDeliveryAgentAccess, type DeliveryAgentAccess } from "../delivery/delivery-agents.ts";
import {
  type DeliveryPhasePlan,
  type DeliveryPhaseReceipt,
} from "./scheduler-delivery.ts";
import type { TicketSessionClaim } from "../../shared/session-launch.ts";
import type { RecoveryEpisodeRecord, RecoveryPlan, RecoveryTicketSummary } from "./scheduler-recovery.ts";
import type { ProviderRecoveryPlan, ProviderRecoveryRecord } from "./scheduler-provider-recovery.ts";
import { createTicketPhaseDispatcher } from "../sessions/ticket-phase-dispatcher.ts";
import { DEFAULT_NUDGE_POLICY, type NudgePolicyConfig } from "../../shared/nudge-policy.ts";
import { formatPromptComment, type PromptDescriptor } from "../../shared/order-record.ts";
import {
  SCHEDULER_LAUNCH_REASON_LIMIT,
  SCHEDULER_LAUNCH_TITLE_LIMIT,
  boundedSchedulerLaunchHistory,
  type SchedulerLaunchConfirmation,
  type SchedulerLaunchReceipt,
} from "./scheduler-launch-receipt.ts";
import type {
  FactorySchedulerDeps,
  FactorySchedulerService,
  SchedulerConfigLike,
  SchedulerDeliveryStatus,
  SchedulerServiceContext,
  SchedulerStatus,
  SchedulerStatusState,
  SchedulerTimer,
} from "./scheduler-service-types.ts";
import {
  isTransientSchedulerFailure,
  schedulerGenerationSlot,
  schedulerOrderOf,
  withLifecycleTimeout,
} from "./scheduler-service-support.ts";
import { createSchedulerDeliveryProjection } from "./scheduler-delivery-projection.ts";
import {
  boundDependencyUnblockRecords,
  reconcileDependencyUnblocks,
  type DependencyUnblockEpisodeRecord,
  type DependencyUnblockPassSummary,
} from "./scheduler-dependency-unblock.ts";

function recoveryAdmissions(
  plans: readonly (RecoveryPlan | ProviderRecoveryPlan)[],
): SchedulerAdmissionStatus[] {
  return plans.flatMap((plan) =>
    plan.action === "pending" && /(?:phase|provider) (?:recovery )?prompt accepted|missing session created and phase prompt accepted/.test(plan.reason)
      ? [{ id: plan.ticketId, state: "nudged" as const, reason: plan.reason }]
      : [],
  );
}
import {
  configureNativePrAutomations,
  freshNativePrAutomations,
  freshNativePrAutomationsForTickets,
  readNativePrAutomations,
  type NativePrAutomationTicket,
} from "../delivery/native-pr-automations.ts";
export { isTransientSchedulerFailure } from "./scheduler-service-support.ts";
export type * from "./scheduler-service-types.ts";


import {
  createSchedulerToken,
  readPersistedState,
  type PersistedSchedulerState,
  type SchedulerIntent,
  type SchedulerStateStore,
} from "./scheduler-state.ts";

export {
  createSchedulerStateStore,
  createSchedulerToken,
  readPersistedState,
  SCHEDULER_STATE_KEY,
  SCHEDULER_STATE_VERSION,
  type PersistedSchedulerState,
  type SchedulerIntent,
  type SchedulerStateStore,
} from "./scheduler-state.ts";

const RESERVATION_MS = 120_000;
const SERVICE_STARTUP_TIMEOUT_MS = 5_000;
const SERVICE_STOP_TIMEOUT_MS = 5_000;

export function createFactorySchedulerService(deps: FactorySchedulerDeps): FactorySchedulerService {
  const workspaceIds = () => typeof deps.workspaceIds === "function"
    ? deps.workspaceIds()
    : deps.workspaceIds;
  const now = deps.now ?? (() => Date.now());
  const log = deps.log ?? (() => undefined);
  const globalCapacity = Math.max(0, Math.floor(deps.config.capacity));
  /** Store override clamped by the plugin value, which remains the global cap. */
  const capacityFor = (workspaceId: string): number => {
    const override = deps.capacityFor?.(workspaceId);
    if (override === undefined || !Number.isFinite(override)) return globalCapacity;
    return Math.max(0, Math.min(globalCapacity, Math.floor(override)));
  };
  const workspacePolicyFor = (workspaceId: string): SessionWorkspacePolicy =>
    deps.workspacePolicyFor?.(workspaceId) ?? deps.workspacePolicy ?? { mode: "off" };
  /**
   * One checkout-provisioning source for every service launch. Initial dispatch
   * and missing-session recovery share it, so recovery cannot create a session
   * in a checkout the launch path would have refused.
   */
  const workspacePlanFor = (workspaceId: string): WorkspacePlanSource => ({
    policy: workspacePolicyFor(workspaceId),
    sourceRoot: () => resolveWorktreeSourceRoot(deps.workspaceRoot!(workspaceId)),
    preflight: async (request) =>
      preflightManagedWorktree({
        root: await resolveWorktreeSourceRoot(deps.workspaceRoot!(workspaceId)),
        ...request,
      }),
    inspect: async (path, branch, baseRef) => inspectWorktree({
      root: deps.workspaceRoot!(workspaceId),
      path,
      ...(branch ? { branch } : {}),
      ...(baseRef ? { baseRef } : {}),
    }),
  });
  let token = createSchedulerToken(
    deps.randomSeed?.() ?? `scheduler:${Date.now()}:${Math.random().toString(36).slice(2, 10)}`,
  );
  let intent: SchedulerIntent | null = null;
  const tracked = new Map<string, TrackedTicket>();
  const reservations = new Map<string, LaunchReservation>();
  const pendingArchives = new Map<string, PendingArchive>();
  const deliveryReceipts = new Map<string, DeliveryPhaseReceipt>();
  const reconcilerReceipts = new Map<string, SchedulerReconcilerReceipt>();
  const retainReconcilerReceipt = (receipt: SchedulerReconcilerReceipt): void => {
    reconcilerReceipts.set(receipt.id, receipt);
    while (reconcilerReceipts.size > 500) {
      const oldest = reconcilerReceipts.keys().next().value;
      if (oldest === undefined) break;
      reconcilerReceipts.delete(oldest);
    }
  };
  const recoveryRecords = new Map<string, RecoveryEpisodeRecord>();
  const providerRecoveryRecords = new Map<string, ProviderRecoveryRecord>();
  const dependencyUnblockRecords = new Map<string, DependencyUnblockEpisodeRecord>();
  let dependencyUnblock: DependencyUnblockPassSummary | undefined;
  const parked = new Map<string, ParkedWorktreeReservation>();
  const launchReceipts = new Map<string, SchedulerLaunchReceipt>();
  let launchReceiptSequence = 0;
  let persistTail = Promise.resolve();
  let status: SchedulerStatus = {
    state: deps.config.enabled ? "idle" : "disabled",
    capacity: globalCapacity,
    effectiveCapacity: globalCapacity,
    tracked: 0,
    confirmedTracked: 0,
    unconfirmedTracked: 0,
    staleTracked: 0,
    pending: 0,
    availableSlots: globalCapacity,
    heldByOtherInstances: 0,
    reservations: 0,
    launches: 0,
    failures: 0,
  };
  let capabilities: SchedulerHostCapabilities | undefined;
  let probe: { outcome: GatewayRequestOutcome; error?: string } | undefined;
  let timer: { cancel: () => void; stop: () => Promise<void> } | undefined;
  let automationTimer: { cancel: () => void; stop: () => Promise<void> } | undefined;
  let serviceContext: SchedulerServiceContext | undefined;
  let automationInFlight: Promise<SchedulerAutomationStatus> | undefined;
  let automation: SchedulerAutomationStatus | undefined;
  let automationRepairAttempts = 0;
  let inFlight: Promise<SchedulerStatus> | undefined;
  let stopped = false;
  let lastPassAt: number | undefined;
  let lastPersistError: { at: string; reason: string } | undefined;
  let stateReadUncertain = false;
  let lastScan: SchedulerLastScan | undefined;
  let launches = 0;
  let failures = 0;
  const failureCounts = new Map<string, number>();
  let startup: Promise<boolean> | undefined;
  let startupError: string | undefined;
  let serviceStarted = false;
  let lifecycle = 0;
  let relinquished = false;

  const awaitServiceStarted = async (): Promise<void> => {
    if (startup) {
      let timeout: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          startup,
          new Promise<never>((_, reject) => {
            timeout = setTimeout(
              () => reject(new Error("the factory scheduler service is still starting")),
              SERVICE_STARTUP_TIMEOUT_MS,
            );
          }),
        ]);
      } finally {
        if (timeout) clearTimeout(timeout);
      }
    }
    if (!serviceStarted || !serviceContext) {
      throw new Error(startupError ?? "the factory scheduler service is not started");
    }
  };

  const serviceOwner = (): FactorySchedulerService => {
    const slot = schedulerGenerationSlot();
    return relinquished ? slot.active ?? slot.candidate ?? service : service;
  };

  const recordFailure = (rawReason: string): void => {
    const reason = rawReason.trim().slice(0, 500) || "scheduler failure";
    if (isTransientSchedulerFailure(reason)) return;
    failures += 1;
    failureCounts.set(reason, (failureCounts.get(reason) ?? 0) + 1);
  };

  const failureBreakdown = () => [...failureCounts]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([reason, count]) => ({ reason, count }));

  const statusReceipts = () => boundedSchedulerLaunchHistory(launchReceipts.values());
  const serviceAutomationStatus = (): SchedulerAutomationStatus => automation ?? {
    state: "unavailable",
    lastAction: "none",
    at: new Date(now()).toISOString(),
    health: "unknown",
    healthReason: "service-unavailable",
    reason: "the scheduler service is not started",
  };
  const exposeReceipts = (value: SchedulerStatus): SchedulerStatus => ({
    ...value,
    intent: intent?.state ?? null,
    reconciler: {
      mode: deps.deliveryReconciler.mode,
      maxTransitionsPerPass: deps.deliveryReconciler.maxTransitionsPerPass,
      applied: [...reconcilerReceipts.values()].filter((entry) => entry.state === "applied").length,
    },
    ...(intent ? { startedAt: intent.capturedAt } : {}),
    failureBreakdown: failureBreakdown(),
    ...(lastPersistError ? { persistError: lastPersistError } : {}),
    automation: serviceStarted && serviceContext
      ? serviceAutomationStatus()
      : {
          state: "unavailable" as const,
          lastAction: "none" as const,
          at: new Date(now()).toISOString(),
          health: "unknown" as const,
          healthReason: "service-unavailable" as const,
          reason: startupError ?? (startup
            ? "the scheduler service is still starting"
            : "the scheduler service is not started"),
        },
    ...(lastScan ? { lastScan } : {}),
    ...(dependencyUnblock ? { dependencyUnblock } : {}),
    ...(launchReceipts.size ? { launchReceipts: statusReceipts() } : {}),
    ...(launchReceiptSequence > 0 ? { launchReceiptCursor: launchReceiptSequence } : {}),
    ...(reconcilerReceipts.size ? { reconcilerReceipts: [...reconcilerReceipts.values()].slice(-500) } : {}),
  });

  const emit = () => {
    try {
      deps.onChange?.(status);
    } catch (error) {
      log(`tickets scheduler: status listener failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  /**
   * Writes the one document atomically and reports whether it became durable.
   * A failed write is recorded and exposed in status: callers must never keep
   * believing a departure, release or receipt is durable when it is not.
   */
  const persist = async (required = false): Promise<boolean> => {
    if (stateReadUncertain) {
      const reason = "scheduler state read was not trustworthy; refusing to overwrite persisted state";
      lastPersistError = { at: new Date(now()).toISOString(), reason };
      if (required) throw new Error(reason);
      return false;
    }
    const state: PersistedSchedulerState = {
      version: 1,
      intent,
      token,
      tracked: [...tracked.values()],
      reservations: [...reservations.values()],
      ...(pendingArchives.size ? { pendingArchives: [...pendingArchives.values()] } : {}),
      ...(deliveryReceipts.size ? { deliveryReceipts: [...deliveryReceipts.values()] } : {}),
      ...(reconcilerReceipts.size ? { reconcilerReceipts: [...reconcilerReceipts.values()] } : {}),
      ...(recoveryRecords.size ? { recoveryRecords: [...recoveryRecords.values()] } : {}),
      ...(providerRecoveryRecords.size ? { providerRecoveryRecords: [...providerRecoveryRecords.values()] } : {}),
      ...(dependencyUnblockRecords.size ? {
        dependencyUnblockRecords: boundDependencyUnblockRecords([...dependencyUnblockRecords.values()]),
      } : {}),
      ...(parked.size ? { parked: [...parked.values()] } : {}),
      ...(launchReceipts.size ? { launchReceipts: statusReceipts() } : {}),
      ...(lastScan ? { lastScan } : {}),
      updatedAt: new Date(now()).toISOString(),
    };
    const write = persistTail.then(() => deps.store.write(state));
    const settled = write.then(
      () => {
        lastPersistError = undefined;
        return true;
      },
      (error) => {
        const reason = error instanceof Error ? error.message : String(error);
        lastPersistError = { at: new Date(now()).toISOString(), reason };
        log(`tickets scheduler: could not persist state: ${reason}`);
        recordFailure(`scheduler state persistence failed: ${reason}`);
        return false;
      },
    );
    persistTail = settled.then(() => undefined);
    if (required) {
      await write;
      return true;
    }
    return settled;
  };

  const restore = async (): Promise<void> => {
    let raw: unknown;
    try {
      raw = await deps.store.read();
    } catch (error) {
      stateReadUncertain = true;
      log(`tickets scheduler: could not read state: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    if (raw === undefined || raw === null) {
      stateReadUncertain = false;
      return;
    }
    const persisted = readPersistedState(raw);
    if (!persisted) {
      stateReadUncertain = true;
      log("tickets scheduler: could not decode persisted state; dependency unblocking remains disabled");
      return;
    }
    stateReadUncertain = false;
    token = persisted.token;
    if (persisted.intent && workspaceIds().includes(persisted.intent.workspaceId)) {
      intent = persisted.intent;
    }
    for (const ticket of persisted.tracked) tracked.set(ticket.id, ticket);
    for (const reservation of persisted.reservations) {
      // Expired reservations are not slots, but they are also not proof that
      // the original launch failed. The guarded ticket start prevents a duplicate.
      if (reservation.expiresAt > now()) reservations.set(reservation.id, reservation);
    }
    for (const entry of persisted.pendingArchives ?? []) {
      // Only this scheduler's own token may retry; another instance's pending
      // archive is not ours to perform.
      if (entry.token === token) pendingArchives.set(entry.ticketId, entry);
    }
    for (const entry of persisted.deliveryReceipts ?? []) {
      deliveryReceipts.set(entry.id, entry);
    }
    for (const entry of persisted.reconcilerReceipts ?? []) {
      retainReconcilerReceipt(entry);
    }
    for (const entry of persisted.recoveryRecords ?? []) recoveryRecords.set(entry.id, entry);
    for (const entry of persisted.providerRecoveryRecords ?? []) providerRecoveryRecords.set(entry.id, entry);
    for (const entry of persisted.dependencyUnblockRecords ?? []) dependencyUnblockRecords.set(entry.id, entry);
    for (const entry of persisted.parked ?? []) parked.set(entry.ticketId, entry);
    lastScan = persisted.lastScan;
    for (const entry of persisted.launchReceipts ?? []) {
      launchReceipts.set(entry.id, entry);
      launchReceiptSequence = Math.max(launchReceiptSequence, entry.sequence);
    }
  };

  const recordAcceptedLaunch = async (
    input: SchedulerLaunchConfirmation,
    validateLink = true,
  ): Promise<void> => {
    const existing = launchReceipts.get(input.id);
    if (existing) return;
    const workspaceId = input.workspaceId.trim();
    const ticketId = input.ticketId.trim();
    const title = input.title.trim().slice(0, SCHEDULER_LAUNCH_TITLE_LIMIT);
    const reason = input.reason?.trim().slice(0, SCHEDULER_LAUNCH_REASON_LIMIT);
    const sessionKey = input.sessionKey.trim();
    const schedulerToken = input.schedulerToken.trim();
    if (!workspaceId || !workspaceIds().includes(workspaceId)) {
      throw new Error("launch receipt workspace is not configured");
    }
    if (!ticketId || !title || !sessionKey || !schedulerToken || input.id !== `${workspaceId}:${ticketId}:${sessionKey}`) {
      throw new Error("launch receipt identity is invalid");
    }
    if (validateLink) {
      const links = await deps.readLinks(workspaceId);
      const linked = links.get(linkKey(workspaceId, ticketId));
      if (!linked || linked.key !== sessionKey || linked.archived === true) {
        throw new Error("launch receipt session link is unavailable");
      }
      if (linked.link.workspaceId !== workspaceId || linked.link.ticketId !== ticketId ||
          linked.link.launchSource !== "scheduler" || linked.link.schedulerToken !== schedulerToken) {
        throw new Error("launch receipt does not match a scheduler-owned session link");
      }
    }
    launchReceiptSequence += 1;
    launchReceipts.set(input.id, {
      id: input.id,
      sequence: launchReceiptSequence,
      workspaceId,
      ticketId,
      title,
      ...(reason ? { reason } : {}),
      sessionKey,
      schedulerToken,
      acceptedAt: new Date(now()).toISOString(),
    });
    const bounded = statusReceipts();
    const retained = new Set(bounded.map((entry) => entry.id));
    const removed = [...launchReceipts].filter(([id]) => !retained.has(id));
    for (const [id] of removed) launchReceipts.delete(id);
    try {
      await persist(true);
    } catch (error) {
      launchReceipts.delete(input.id);
      for (const [id, receipt] of removed) launchReceipts.set(id, receipt);
      throw error;
    }
    await recordSystemPrompt(workspaceId, ticketId, {
      promptClass: "START",
      initiator: "system",
      name: "Scheduler start",
    });
  };

  async function recordSystemPrompt(
    workspaceId: string,
    ticketId: string,
    prompt: PromptDescriptor,
  ): Promise<void> {
    const text = formatPromptComment(prompt);
    if (!text || !deps.repository) return;
    try {
      const result = await deps.repository.write(workspaceId, { kind: "comment", id: ticketId, text });
      if (!result.ok) log(`tickets scheduler: ${ticketId} prompt audit could not be recorded: ${result.error.message}`);
    } catch (error) {
      log(`tickets scheduler: ${ticketId} prompt audit could not be recorded: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  async function recordRecoveryPrompt(workspaceId: string, plan: RecoveryPlan): Promise<void> {
    const descriptors = {
      implementation: { promptClass: "NUDGE", name: "Continue implementation" },
      requested_changes: { promptClass: "ACTION", name: "Address review" },
      evidence: { promptClass: "VERIFY", name: "Record verification" },
      review: { promptClass: "REVIEW", name: "Continue review" },
      integration: { promptClass: "INTEGRATE", name: "Continue integration" },
      blocked_delivery: { promptClass: "UNBLOCK", name: "Resolve delivery blocker" },
    } as const;
    const descriptor = descriptors[plan.phase as keyof typeof descriptors];
    if (!descriptor) return;
    await recordSystemPrompt(workspaceId, plan.ticketId, {
      ...(plan.action === "nudge" && plan.reconcileOnly
        ? { promptClass: "RECONCILE" as const, name: "Close-only reconciliation" }
        : descriptor),
      initiator: "system",
    });
  }

  /** A delivery phase reaches a session; the page announces it once. */
  const recordAcceptedIntegration = async (input: {
    readonly id: string;
    readonly workspaceId: string;
    readonly ticketId: string;
    readonly title: string;
    readonly sessionKey: string;
    readonly schedulerToken: string;
  }): Promise<void> => {
    if (launchReceipts.has(input.id)) return;
    const workspaceId = input.workspaceId.trim();
    const ticketId = input.ticketId.trim();
    const title = input.title.trim().slice(0, SCHEDULER_LAUNCH_TITLE_LIMIT);
    const sessionKey = input.sessionKey.trim();
    const schedulerToken = input.schedulerToken.trim();
    if (!workspaceId || !workspaceIds().includes(workspaceId)) {
      throw new Error("integration receipt workspace is not configured");
    }
    if (!ticketId || !title || !sessionKey || !schedulerToken) {
      throw new Error("integration receipt identity is invalid");
    }
    launchReceiptSequence += 1;
    launchReceipts.set(input.id, {
      id: input.id,
      sequence: launchReceiptSequence,
      workspaceId,
      ticketId,
      title,
      kind: "integration",
      sessionKey,
      schedulerToken,
      acceptedAt: new Date(now()).toISOString(),
    });
    const bounded = statusReceipts();
    const retained = new Set(bounded.map((entry) => entry.id));
    const removed = [...launchReceipts].filter(([id]) => !retained.has(id));
    for (const [id] of removed) launchReceipts.delete(id);
    try {
      await persist(true);
    } catch (error) {
      launchReceipts.delete(input.id);
      for (const [id, receipt] of removed) launchReceipts.set(id, receipt);
      throw error;
    }
  };

  const currentScope = (): SelectionScope | null =>
    intent
      ? {
          boardFilter: intent.allBoards ? "__all__" : intent.boardFilter,
          allBoards: intent.allBoards,
        }
      : null;

  const refreshCapabilities = async (serviceScheduler = timer !== undefined): Promise<SchedulerHostCapabilities> => {
    if (!probe) probe = await probeGatewayRequest(deps.runtime);
    capabilities = inspectSchedulerHost({
      runtime: deps.runtime,
      serviceScheduler,
      probe,
    });
    return capabilities;
  };

  const reconcileAutomation = async (
    repair = false,
    context = serviceContext,
  ): Promise<SchedulerAutomationStatus> => {
    if (automationInFlight) return automationInFlight;
    const pendingRepair = repair ? automation?.repair : undefined;
    automationInFlight = (async () => {
      try {
        if (!context || !deps.reconcileAutomation) {
          automation = {
            state: "unavailable",
            lastAction: "none",
            at: new Date(now()).toISOString(),
            reason: "the scheduler service is not started",
          };
        } else {
          const previousRepair = pendingRepair;
          const reconciled = await deps.reconcileAutomation({ ...context, repair });
          automation = reconciled;
          if (repair && deps.inspectAutomation) {
            try {
              const verified = await deps.inspectAutomation(context);
              const healthy = verified.health === "healthy";
              automation = {
                ...verified,
                repair: {
                  state: healthy ? "recovered" : "failed",
                  attempts: automationRepairAttempts,
                  ...(previousRepair?.attemptedAt ? { attemptedAt: previousRepair.attemptedAt } : {}),
                  reason: healthy ? "the fresh scheduler health read is healthy" :
                    verified.reason ?? "the fresh scheduler health read is still unhealthy",
                },
              };
              log(`factory scheduler: repair ${healthy ? "recovered" : "remained unhealthy"}`);
            } catch (error) {
              const reason = error instanceof Error && error.message ? error.message : String(error);
              automation = {
                ...reconciled,
                state: "error",
                health: "unknown",
                healthReason: "unreadable",
                reason: `the post-repair health read failed: ${reason}`,
                repair: {
                  state: "failed",
                  attempts: automationRepairAttempts,
                  ...(previousRepair?.attemptedAt ? { attemptedAt: previousRepair.attemptedAt } : {}),
                  reason: `the post-repair health read failed: ${reason}`,
                },
              };
              log(`factory scheduler: repair verification failed: ${reason}`);
            }
          }
        }
      } catch (error) {
        const reason = error instanceof Error && error.message ? error.message : String(error);
        automation = {
          state: "error",
          lastAction: "none",
          at: new Date(now()).toISOString(),
          ...(repair ? { health: "unknown" as const, healthReason: "unreadable" as const } : {}),
          reason,
          ...(pendingRepair ? {
            repair: {
              state: "failed" as const,
              attempts: automationRepairAttempts,
              ...(pendingRepair.attemptedAt ? { attemptedAt: pendingRepair.attemptedAt } : {}),
              reason: `the scheduler repair failed: ${reason}`,
            },
          } : {}),
        };
      } finally {
        status = { ...status, automation };
        emit();
      }
      return automation!;
    })();
    try {
      return await automationInFlight;
    } finally {
      automationInFlight = undefined;
    }
  };

  const checkAutomation = async (): Promise<SchedulerAutomationStatus> => {
    const context = serviceContext;
    if (!context || !deps.inspectAutomation) {
      throw new Error("the factory scheduler service is not started");
    }
    return deps.inspectAutomation(context);
  };

  const refreshAutomation = async (context: SchedulerServiceContext): Promise<void> => {
    if (!deps.inspectAutomation) return;
    try {
      automation = await deps.inspectAutomation(context);
    } catch (error) {
      const reason = error instanceof Error && error.message ? error.message : String(error);
      automation = {
        state: "error",
        lastAction: "none",
        at: new Date(now()).toISOString(),
        health: "unknown",
        healthReason: "unreadable",
        reason,
      };
      log(`factory scheduler: health read failed: ${reason}`);
    }
    status = { ...status, automation };
    emit();
  };

  const monitorAutomation = async (): Promise<void> => {
    const context = serviceContext;
    if (!currentGeneration() || stopped || !context) return;
    await refreshAutomation(context);
  };

  const blockedReason = (caps: SchedulerHostCapabilities): string => {
    if (!caps.serviceScheduler) return "the host did not provide the plugin service scheduler";
    if (caps.backendLaunch) return "";
    const missing = [
      !caps.subagentRun && "runtime.subagent.run",
      !caps.sessionPatch && "runtime.agent.session.prepareSessionEntryPatch",
      !caps.worktreeCreate && "runtime.worktrees.create",
    ].filter(Boolean).join(", ");
    return `backend session creation is unavailable (${missing || "required runtime helpers are incomplete"})`;
  };

  const runtimeClient = (): ExecutorClient => {
    if (!deps.runtime || !deps.repository || !deps.workspaceRoot) {
      throw new Error("scheduler runtime dependencies are incomplete");
    }
    return createSchedulerRuntimeClient({
      runtime: deps.runtime as Parameters<typeof createSchedulerRuntimeClient>[0]["runtime"],
      repository: deps.repository,
      workspaceRoot: deps.workspaceRoot,
      ...(deps.invalidate ? { invalidate: deps.invalidate } : {}),
    });
  };

  const archiveClosedLinkedSessions = async (
    workspaceId: string,
    cards: readonly PassCard[],
    links: SessionLinkIndex,
    policy: DepartureArchivePolicy,
  ): Promise<{ archived: number; skipped: number; failed: number }> => {
    if (!deps.runtime || !deps.repository || !deps.workspaceRoot) {
      return { archived: 0, skipped: 0, failed: 0 };
    }
    return archiveClosedTicketSessions({
      client: runtimeClient(),
      workspaceId,
      cards,
      links,
      policy,
      now: now(),
      log,
    });
  };

  const deliveryClient = (): ExecutorClient => {
    const request = capabilities?.gatewayRequest === "allowed"
      ? deps.runtime?.gateway?.request
      : undefined;
    if (!request) return runtimeClient();
    const runtime = deps.runtime as Partial<{
      agent: { session: unknown };
      subagent: unknown;
      worktrees: unknown;
    }> | undefined;
    const direct = runtime?.agent?.session && runtime.subagent && runtime.worktrees
      ? runtimeClient() as ExecutorClient & {
          launchLinkedSession?: (request: import("../../shared/session-link.ts").LaunchRequest) =>
            Promise<{ readonly sessionKey: string }>;
          reconcileParentSession?: (params: {
            readonly agentId: string;
            readonly sessionKey: string;
            readonly parentSessionKey: string;
          }) => Promise<void>;
        }
      : undefined;
    return {
      request: async <T = unknown>(method: string, params?: unknown): Promise<T> =>
        (await request(method, params as Record<string, unknown>)) as T,
      // Keep complete Gateway reads, but use the runtime's existing atomic
      // session-entry patch for parent topology plus the Factory ticket link.
      ...(direct?.launchLinkedSession
        ? { launchLinkedSession: direct.launchLinkedSession }
        : {}),
      ...(direct?.reconcileParentSession
        ? { reconcileParentSession: direct.reconcileParentSession }
        : {}),
    };
  };

  const readPolicy = async (workspaceId: string): Promise<DeliveryPolicyState> =>
    deps.readDeliveryPolicy
      ? deps.readDeliveryPolicy(workspaceId)
      : { status: "uninitialized", deliveryKeys: [] };

  /** Effective checkout access for a phase agent, read from the live config. */
  const agentAccessFor = (agentId: string): DeliveryAgentAccess => {
    const current = deps.runtime?.config?.current;
    let config: unknown;
    if (typeof current === "function") {
      try {
        config = (current as () => unknown)();
      } catch {
        config = undefined;
      }
    }
    return readDeliveryAgentAccess(config, agentId);
  };

  const { cardsWithDeliveryRecords, readCardDeliveryStatus } = createSchedulerDeliveryProjection({
    ...(deps.repository ? { repository: deps.repository } : {}),
    ...(deps.readDeliveryStatus ? { readDeliveryStatus: deps.readDeliveryStatus } : {}),
    ...(deps.runtime ? { runtime: deps.runtime } : {}),
    capabilities: () => capabilities,
    log,
  });

  const pollBoundPullRequests = async (
    workspaceId: string,
    cards: readonly PassCard[],
    links: SessionLinkIndex,
  ): Promise<void> => {
    const observations = deps.prObservations;
    const observe = deps.observePullRequest;
    if (!observations || !observe) return;
    const due: {
      readonly card: PassCard;
      readonly pullRequestUrl: string;
      readonly nextPollAt: number;
      readonly nativeAutoFix?: "absent" | "enabled" | "disabled" | "unknown";
      readonly nativeAutoMerge?: "absent" | "enabled" | "disabled" | "unknown";
      readonly nativeAutoArchive?: "absent" | "enabled" | "disabled" | "unknown";
    }[] = [];
    const currentMs = now();
    const policyState = await readPolicy(workspaceId);
    const automaticMergePolicy = policyState.status === "initialized" &&
      policyState.policy.pullRequest.merge === "automatic"
      ? policyState.policy
      : undefined;
    for (const card of cards) {
      const publication = card.delivery?.publication;
      if (!publication || ![
        "in_progress", "in_review", "ready_to_integrate", "blocked",
      ].includes(card.status)) continue;
      if (card.status === "blocked") {
        const fresh = await readCardDeliveryStatus(workspaceId, card.id);
        if (card.delivery?.blockerCodes?.includes("pull_request_closed_unmerged") ||
            fresh.status?.blockers?.includes("pull_request_closed_unmerged")) continue;
      }
      let entry = await observations.read({
        workspaceId,
        ticketId: card.id,
        pullRequestUrl: publication.pullRequestUrl,
        now: currentMs,
      });
      let nativeAutoFix: "absent" | "enabled" | "disabled" | "unknown" | undefined;
      let nativeAutoMerge: "absent" | "enabled" | "disabled" | "unknown" | undefined;
      let nativeAutoArchive: "absent" | "enabled" | "disabled" | "unknown" | undefined;
      const nativeDetectorAvailable = Boolean(serviceContext?.getCron) || Boolean(deps.readNativeAutoFix);
      if (nativeDetectorAvailable) {
        try {
          const nativeState = readNativePrAutomations(nativePrTicket(workspaceId, card, links));
          nativeAutoFix = deps.readNativeAutoFix
            ? await deps.readNativeAutoFix({ workspaceId, ticketId: card.id })
            : nativeState.autoFix.state;
          nativeAutoMerge = serviceContext?.getCron ? nativeState.autoMerge.state : undefined;
          nativeAutoArchive = serviceContext?.getCron ? nativeState.autoArchive.state : undefined;
        } catch (error) {
          nativeAutoFix = "unknown";
          nativeAutoMerge = "unknown";
          nativeAutoArchive = "unknown";
          log(`factory scheduler: ${card.id}: native PR automation read failed: ${String(error)}`);
        }
        if (nativeAutoFix) {
          const handedBack = entry?.nativeAutoFix === "enabled" &&
            (nativeAutoFix === "absent" || nativeAutoFix === "disabled");
          if (handedBack) {
            if (!deps.repository) {
              nativeAutoFix = "enabled";
              log(`factory scheduler: ${card.id}: native Auto-fix handover comment could not be recorded`);
            } else {
              const result = await deps.repository.write(workspaceId, {
                kind: "comment",
                id: card.id,
                text: "PROGRESS: TEXT: Native auto-fix disabled; Factory resumes corrections from new feedback only.",
              });
              if (!result.ok) {
                nativeAutoFix = "enabled";
                log(`factory scheduler: ${card.id}: native Auto-fix handover comment failed: ${result.error.message}`);
              }
            }
          }
          if (nativeAutoFix && observations.recordNativeAutoFix) {
            entry = await observations.recordNativeAutoFix({
              workspaceId,
              ticketId: card.id,
              pullRequestUrl: publication.pullRequestUrl,
              nativeAutoFix,
              baselineCurrentFeedback: handedBack && nativeAutoFix !== "enabled",
              now: currentMs,
            });
          }
        }
        if (nativeAutoMerge && observations.recordNativeAutoMerge) {
          entry = await observations.recordNativeAutoMerge({
            workspaceId,
            ticketId: card.id,
            pullRequestUrl: publication.pullRequestUrl,
            nativeAutoMerge,
            now: currentMs,
          });
        }
        if (nativeAutoArchive && observations.recordNativeAutoArchive) {
          entry = await observations.recordNativeAutoArchive({
            workspaceId,
            ticketId: card.id,
            pullRequestUrl: publication.pullRequestUrl,
            nativeAutoArchive,
            now: currentMs,
          });
        }
      }
      const nextPollAt = entry ? Date.parse(entry.nextPollAt) : currentMs;
      if (nextPollAt <= currentMs) {
        due.push({
          card,
          pullRequestUrl: publication.pullRequestUrl,
          nextPollAt,
          ...(nativeAutoFix ? { nativeAutoFix } : {}),
          ...(nativeAutoMerge ? { nativeAutoMerge } : {}),
          ...(nativeAutoArchive ? { nativeAutoArchive } : {}),
        });
      }
    }
    due.sort((left, right) =>
      left.nextPollAt - right.nextPollAt || left.card.id.localeCompare(right.card.id));
    const cap = deps.deliveryGithub?.maxCallsPerPass ?? 10;
    for (const candidate of due.slice(0, cap)) {
      const root = candidate.card.delivery?.publication?.workspacePath ??
        candidate.card.repository ?? deps.workspaceRoot?.(workspaceId);
      if (!root) continue;
      try {
        const result = await observe({
          workspaceId,
          ticketId: candidate.card.id,
          repositoryRoot: root,
          pullRequestUrl: candidate.pullRequestUrl,
        });
        if (result.ok) {
          await observations.recordSuccess({
            workspaceId,
            ticketId: candidate.card.id,
            pullRequestUrl: candidate.pullRequestUrl,
            observation: result.observation,
            revision: result.revision,
            now: now(),
            pollIntervalMinutes: candidate.nativeAutoFix === "enabled" || candidate.nativeAutoFix === "unknown"
              ? deps.deliveryGithub?.delegatedPollIntervalMinutes ?? 15
              : 5,
          });
        } else {
          await observations.recordFailure({
            workspaceId,
            ticketId: candidate.card.id,
            pullRequestUrl: candidate.pullRequestUrl,
            kind: result.kind,
            ...(result.retryAfterSeconds !== undefined ? { retryAfterSeconds: result.retryAfterSeconds } : {}),
            now: now(),
          });
        }
      } catch (error) {
        await observations.recordFailure({
          workspaceId,
          ticketId: candidate.card.id,
          pullRequestUrl: candidate.pullRequestUrl,
          now: now(),
        });
        log(`factory scheduler: ${candidate.card.id}: pull-request observation failed: ${String(error)}`);
      }
      const mode = candidate.card.integrationOverride === "merge"
        ? "direct_merge"
        : candidate.card.integrationOverride === "pull_request"
          ? "pull_request"
          : candidate.card.integrationOverride === "none"
            ? "none"
            : automaticMergePolicy?.integrationMode;
      if (automaticMergePolicy && mode === "pull_request") {
        try {
          await observations.readRepositoryAutoMerge({
            workspaceId,
            ticketId: candidate.card.id,
            pullRequestUrl: candidate.pullRequestUrl,
            repositoryRoot: root,
            targetBranch: automaticMergePolicy.targetBranch,
            run: deps.runDeliveryCommand ?? runDeliveryCommand,
            now: now(),
          });
        } catch (error) {
          log(`factory scheduler: ${candidate.card.id}: repository auto-merge prerequisites failed: ${String(error)}`);
        }
      }
    }
  };

  const nativePrTicket = (
    workspaceId: string,
    card: PassCard,
    links: SessionLinkIndex,
  ): NativePrAutomationTicket => {
    const publication = card.delivery?.publication;
    if (!publication) return { id: card.id };
    const primary = links.get(linkKey(workspaceId, card.id));
    const publicationIdentity = {
      publishingSessionKey: publication.publishingSessionKey,
      pullRequestUrl: publication.pullRequestUrl,
    };
    if (!primary || primary.archived === true || primary.linkAmbiguous === true || !primary.sessionId) {
      return {
        id: card.id,
        delivery: {
          primarySession: { sessionKey: publication.publishingSessionKey },
          publication: publicationIdentity,
        },
      };
    }
    const agentId = primary.key.match(/^agent:([^:]+):/)?.[1];
    return {
      id: card.id,
      delivery: {
        primarySession: {
          sessionKey: primary.key,
          ...(agentId ? { agentId } : {}),
          sessionId: primary.sessionId,
        },
        publication: publicationIdentity,
      },
    };
  };

  const refreshNativePrAutomations = async (
    workspaceId: string,
    cards: readonly PassCard[],
    links: SessionLinkIndex,
  ): Promise<void> => {
    const tickets: NativePrAutomationTicket[] = [];
    for (const card of cards) {
      const publication = card.delivery?.publication;
      if (!publication) continue;
      tickets.push(nativePrTicket(workspaceId, card, links));
    }
    if (tickets.length) await freshNativePrAutomationsForTickets(tickets);
  };

  /** The link index already carries the verified run state the runtime client lacks. */
  const runStateFor = (links: SessionLinkIndex) => (key: string): boolean | undefined => {
    for (const session of links.values()) {
      if (session.key !== key) continue;
      const state = linkedRunState(session);
      return state === "active" ? true : state === "quiet" ? false : undefined;
    }
    return undefined;
  };

  const phaseDispatcher = deps.phaseDispatcher ?? createTicketPhaseDispatcher({
    client: deliveryClient,
    ...(deps.sessionClaim ? { claim: deps.sessionClaim } : {}),
    groupFor: (workspaceId) => deps.groupFor?.(workspaceId) ?? deps.group,
    knownAgentIds: () => deps.agentIds,
    ...(deps.workspaceRoot ? { workspaceRoot: deps.workspaceRoot } : {}),
    workspacePolicyFor,
    sourceRoot: async (workspaceId) => resolveWorktreeSourceRoot(deps.workspaceRoot!(workspaceId)),
    preflight: async (workspaceId, request) => preflightManagedWorktree({
      root: await resolveWorktreeSourceRoot(deps.workspaceRoot!(workspaceId)),
      ...request,
    }),
    inspect: async (workspaceId, path, branch, baseRef) => inspectWorktree({
      root: deps.workspaceRoot!(workspaceId), path,
      ...(branch ? { branch } : {}),
      ...(baseRef ? { baseRef } : {}),
    }),
    readPolicy,
    readRunState: async (workspaceId, ticketId, sessionKey) => {
      const links = await deps.readLinks(workspaceId);
      for (const link of links.values()) {
        if (link.link.ticketId === ticketId && link.key === sessionKey) {
          const state = linkedRunState(link);
          return state === "active" ? true : state === "quiet" ? false : undefined;
        }
      }
      return undefined;
    },
    readTicket: async (workspaceId, ticketId) => {
      const cards = await cardsWithDeliveryRecords(workspaceId, (await deps.readCards(workspaceId)).filter((card) => card.id === ticketId));
      const card = cards[0];
      if (!card) throw new Error(`Ticket ${ticketId} could not be read`);
      return {
        id: card.id, title: card.title, status: card.status,
        ...(card.agentId ? { agentId: card.agentId } : {}),
        ...(card.boardId ? { boardId: card.boardId } : {}),
        ...(card.repository ? { repository: card.repository } : {}),
        ...(card.workdir ? { workdir: card.workdir } : {}),
        ...(card.worktree ? { worktree: card.worktree } : {}),
        ...(card.worktreeBranch ? { worktreeBranch: card.worktreeBranch } : {}),
        ...(card.worktreeMode ? { worktreeMode: card.worktreeMode } : {}),
        ...(card.worktreeBaseRef ? { worktreeBaseRef: card.worktreeBaseRef } : {}),
        ...(card.worktreeName ? { worktreeName: card.worktreeName } : {}),
        ...(card.integrationOverride ? { integrationOverride: card.integrationOverride } : {}),
        ...(card.integrationChoiceError ? { integrationChoiceError: card.integrationChoiceError } : {}),
        ...(card.requireVerification !== undefined ? { requireVerification: card.requireVerification } : {}),
        ...(card.requireIntegration !== undefined ? { requireIntegration: card.requireIntegration } : {}),
        ...(card.requirementError ? { requirementError: card.requirementError } : {}),
        ...(card.requirements ? { requirements: card.requirements } : {}),
        ...(card.delivery ? { delivery: card.delivery } : {}),
        ...(card.revision ? { revision: card.revision } : {}),
      };
    },
    ...(deps.readDeliveryStatus ? {
      readDeliverySha: async (workspaceId, ticketId) => {
        const value = await deps.readDeliveryStatus!(workspaceId, ticketId);
        return {
          ...(value?.headSha ? { headSha: value.headSha } : {}),
          ...(value?.targetSha ? { targetSha: value.targetSha } : {}),
          ...(value?.readinessRevision ? { readinessRevision: value.readinessRevision } : {}),
        };
      },
    } : {}),
  });

  const runDeliveryPhases = async (
    workspaceId: string,
    cards: readonly PassCard[],
    links: SessionLinkIndex,
    backendLaunch: boolean,
    exclusiveOwnerId?: string,
    reconcilerPlans: readonly SchedulerReconcilerPlan[] = [],
  ): Promise<{ plans: DeliveryPhasePlan[]; dispatches: number }> =>
    runSchedulerDeliveryOrchestration({
      workspaceId,
      cards,
      links,
      backendLaunch,
      phaseDispatcher,
      ...(exclusiveOwnerId ? { exclusiveOwnerId } : {}),
      token,
      group: deps.groupFor?.(workspaceId) ?? deps.group,
      ...(deps.sessionClaim ? { sessionClaim: deps.sessionClaim } : {}),
      receipts: deliveryReceipts,
      knownAgentIds: deps.agentIds,
      agentAccess: agentAccessFor,
      readPolicy,
      ...(deps.readAutoIntegrate ? { readAutoIntegrate: deps.readAutoIntegrate } : {}),
      ...(deps.reviewCapability ? { reviewCapability: deps.reviewCapability } : {}),
      readCards: deps.readCards,
      readLinks: deps.readLinks,
      cardsWithDeliveryRecords,
      client: deliveryClient,
      runStateOf: runStateFor,
      persist,
      recordFailure,
      recordPhasePrompt: (workspaceId, ticketId, phase, reconcileOnly) => recordSystemPrompt(workspaceId, ticketId, {
        promptClass: reconcileOnly ? "RECONCILE" : phase === "review" ? "REVIEW" : "INTEGRATE",
        initiator: "system",
        name: reconcileOnly ? "Close-only reconciliation" : phase === "review" ? "Review" : "Integration",
      }),
      recordIntegrationReceipt: recordAcceptedIntegration,
      now,
      log,
      readNativeAutoFix: async ({ workspaceId: readWorkspace, ticketId, fresh }) => {
        if (deps.readNativeAutoFix) {
          return deps.readNativeAutoFix({ workspaceId: readWorkspace, ticketId, ...(fresh ? { fresh: true } : {}) });
        }
        if (!serviceContext?.getCron) return undefined;
        const [cards, links] = await Promise.all([
          deps.readCards(readWorkspace),
          deps.readLinks(readWorkspace),
        ]);
        const card = cards.find((entry) => entry.id === ticketId && entry.delivery?.publication);
        if (!card) return undefined;
        const ticket = nativePrTicket(readWorkspace, card, links);
        const state = fresh
          ? await freshNativePrAutomations(ticket)
          : readNativePrAutomations(ticket);
        return state.autoFix.state;
      },
      reconcilerMode: deps.deliveryReconciler.mode,
      reconcilerPlans,
      ...(deps.markPrObservationHandled ? { markPrObservationHandled: deps.markPrObservationHandled } : {}),
    });

  const runDeliveryReconciler = async (
    workspaceId: string,
    cards: readonly PassCard[],
  ): Promise<{ readonly cards: readonly PassCard[]; readonly plans: readonly SchedulerReconcilerPlan[] }> => {
    const freshPolicy = await readPolicy(workspaceId);
    const deliveryStatuses = new Map<string, SchedulerDeliveryStatus>();
    let currentCards = await cardsWithDeliveryRecords(workspaceId, cards, deliveryStatuses);
    const confirmationIds = new Set<string>();
    if (deps.reconcilerConfirmations) {
      for (const card of currentCards) {
        for (const commentId of [
          card.delivery?.agentReview?.commentId,
          card.delivery?.humanReview?.commentId,
          card.delivery?.effectiveReview?.commentId,
        ]) {
          if (commentId && await deps.reconcilerConfirmations.isConfirmed(workspaceId, card.id, commentId)) {
            confirmationIds.add(`${card.id}\u0000${commentId}`);
          }
        }
      }
    }
    const activation = await deps.reconcilerConfirmations?.readActivation(workspaceId);
    const plans = planSchedulerReconciler({
      cards: currentCards,
      policyState: freshPolicy,
      mode: deps.deliveryReconciler.mode,
      deliveryStatuses,
      githubBotAllowlist: deps.deliveryGithub?.botAllowlist ?? [],
      ...(activation ? { activation } : {}),
      confirmedCommentIds: confirmationIds,
    });
    const visiblePlans = [...plans];
    if (visiblePlans.length === 0) return { cards: currentCards, plans: [] };
    if (deps.deliveryReconciler.mode === "observe") {
      for (const plan of plans) {
        const card = currentCards.find((entry) => entry.id === plan.ticketId);
        if (!card) continue;
        const receipt = reconcilerReceiptOf({
          workspaceId, plan, card, state: "observed", recordedAt: new Date(now()).toISOString(),
        });
        if (receipt && !reconcilerReceipts.has(receipt.id)) retainReconcilerReceipt(receipt);
      }
      await persist(true);
      return { cards: currentCards, plans: visiblePlans };
    }
    if (plans.some((plan) => plan.action === "transition") && !deps.applyDeliveryReconciliation) {
      throw new Error("guarded delivery reconciliation writer is unavailable");
    }
    let applied = 0;
    for (const plan of plans) {
      if (plan.action !== "transition") continue;
      if (applied >= deps.deliveryReconciler.maxTransitionsPerPass) break;
      const receiptId = `reconciler:${workspaceId}:${plan.ticketId}:${plan.episode}`;
      if (reconcilerReceipts.has(receiptId)) continue;
      const revalidatedCards = await cardsWithDeliveryRecords(
        workspaceId,
        (await deps.readCards(workspaceId)).filter((card) => card.id === plan.ticketId),
        deliveryStatuses,
      );
      const revalidatedPolicy = await readPolicy(workspaceId);
      const revalidated = planSchedulerReconciler({
        cards: revalidatedCards,
        policyState: revalidatedPolicy,
        mode: "apply",
        deliveryStatuses,
        githubBotAllowlist: deps.deliveryGithub?.botAllowlist ?? [],
        ...(activation ? { activation } : {}),
        confirmedCommentIds: confirmationIds,
      }).find((entry) => entry.ticketId === plan.ticketId);
      if (!revalidated || revalidated.episode !== plan.episode ||
          revalidated.action !== "transition" ||
          JSON.stringify(revalidated.decision) !== JSON.stringify(plan.decision)) {
        continue;
      }
      const card = revalidatedCards.find((entry) => entry.id === plan.ticketId);
      if (!card || revalidated.decision.action !== "transition") continue;
      try {
        await deps.applyDeliveryReconciliation!({
          workspaceId,
          ticketId: card.id,
          expectedStatus: revalidated.expectedStatus as "in_progress" | "in_review" | "ready_to_integrate" | "blocked",
          expectedAssignee: revalidated.expectedAssignee,
          status: revalidated.decision.status,
          expectedPolicyRevision: revalidated.policyRevision,
          ...(revalidated.readinessRevision
            ? { expectedReadinessRevision: revalidated.readinessRevision }
            : {}),
          expectedHeadSha: revalidated.headSha,
        });
        applied += 1;
        const receipt = reconcilerReceiptOf({
          workspaceId, plan: revalidated, card, state: "applied",
          recordedAt: new Date(now()).toISOString(),
        });
        if (receipt) retainReconcilerReceipt(receipt);
        await persist(true);
      } catch (error) {
        const code = typeof error === "object" && error !== null && "code" in error
          ? String((error as { code?: unknown }).code ?? "")
          : "";
        if (code === "CONFLICT") continue;
        const receipt = reconcilerReceiptOf({
          workspaceId, plan: revalidated, card, state: "failed",
          recordedAt: new Date(now()).toISOString(),
        });
        if (receipt) {
          retainReconcilerReceipt({
            ...receipt,
            reason: `${receipt.reason}; write failed: ${error instanceof Error ? error.message : String(error)}`,
          });
          await persist(true);
        }
        recordFailure(`${card.id}: delivery reconciliation write failed: ${String(error)}`);
      }
    }
    currentCards = await cardsWithDeliveryRecords(workspaceId, await deps.readCards(workspaceId), deliveryStatuses);
    return { cards: currentCards, plans: visiblePlans };
  };

  const runRecovery = async (
    workspaceId: string,
    cards: readonly PassCard[],
    links: SessionLinkIndex,
    hostSend: boolean,
    exclusiveOwnerId?: string,
  ): Promise<{
    plans: (RecoveryPlan | ProviderRecoveryPlan)[];
    sends: number;
    escalations: number;
    summaries: readonly RecoveryTicketSummary[];
  }> =>
    runSchedulerRecoveryOrchestration({
      workspaceId,
      cards,
      links,
      hostSend,
      phaseDispatcher,
      ...(exclusiveOwnerId ? { exclusiveOwnerId } : {}),
      token,
      group: deps.groupFor?.(workspaceId) ?? deps.group,
      ...(deps.sessionClaim ? { sessionClaim: deps.sessionClaim } : {}),
      tracked,
      reservations,
      parked,
      deliveryReceipts,
      recoveryRecords,
      providerRecoveryRecords,
      launchReceipts,
      capacity: capacityFor(workspaceId),
      reservationMs: RESERVATION_MS,
      nudgeConfig: deps.nudgeFor?.(workspaceId) ?? deps.config.nudge ?? DEFAULT_NUDGE_POLICY,
      autoBlockOnExhaustion: deps.config.recovery?.autoBlockOnExhaustion,
      ...(deps.promptBoardFor ? { promptBoardFor: deps.promptBoardFor } : {}),
      ...(deps.promptPlugin ? { promptPlugin: deps.promptPlugin } : {}),
      ...(deps.deliveryNudgeFor?.(workspaceId) ? { nudgeTemplate: deps.deliveryNudgeFor(workspaceId) } : {}),
      ...(deps.wakeUpFor?.(workspaceId) ? { wakeUpTemplate: deps.wakeUpFor(workspaceId) } : {}),
      knownAgentIds: deps.agentIds,
      agentAccess: agentAccessFor,
      readPolicy,
      readCards: deps.readCards,
      readLinks: deps.readLinks,
      cardsWithDeliveryRecords,
      client: deliveryClient,
      runStateOf: runStateFor,
      canCreateSession: Boolean(deps.workspaceRoot && deps.runtime && deps.repository),
      launch: (card) => launchTicket(
        {
          client: deliveryClient(),
          workspaceId,
          token,
          ...(deps.groupFor?.(workspaceId) ?? deps.group
            ? { group: deps.groupFor?.(workspaceId) ?? deps.group }
            : {}),
          dispatchPhase: (request) => phaseDispatcher.dispatch(request),
        },
        schedulerOrderOf(card),
        { attempts: 3, baseDelayMs: 30_000 },
      ),
      ...(deps.reconcileCustody
        ? { reconcileCustody: (workspaceId, ticketId, repository) =>
            deps.reconcileCustody!(workspaceId, ticketId, repository, true) }
        : {}),
      custodyGuidance,
      persist,
      recordFailure,
      recordRecoveryPrompt,
      recordLaunchReceipt: recordAcceptedLaunch,
      now,
      log,
    });

  const custodyCursors = new Map<string, string>();
  let cleanupCursor: { workspaceId: string; key?: string } | undefined;

  const recordScan = (input: {
    readonly started: number;
    readonly integrating: number;
    readonly failed: number;
    readonly pending: number;
    readonly availableSlots: number;
    readonly skipped: number;
    readonly paused?: boolean;
    readonly error?: string;
  }): void => {
    const error = Boolean(input.error || lastPersistError);
    lastScan = {
      at: new Date(now()).toISOString(),
      source: "service",
      started: input.started,
      integrating: input.integrating,
      failed: input.failed,
      pending: input.pending,
      event: deriveScanEvent({
        error,
        paused: input.paused === true,
        availableSlots: input.availableSlots,
        pending: input.pending,
        skipped: input.skipped,
        started: input.started,
      }),
      ...(boundDetail(input.error ?? lastPersistError?.reason)
        ? { detail: boundDetail(input.error ?? lastPersistError?.reason)! }
        : {}),
    };
  };

  const tickOnce = async (): Promise<SchedulerStatus> => {
    if (!deps.config.enabled) {
      status = { ...status, state: "disabled", reason: "scheduler.enabled is false" };
      return status;
    }
    configureNativePrAutomations(() => {
      try {
        return serviceContext?.getCron?.() ?? null;
      } catch {
        return null;
      }
    });
    if (!intent) {
      status = { ...status, state: "idle", reason: "not started" };
      return status;
    }
    if (intent.state !== "playing") {
      let archived = 0;
      let skipped = 0;
      let failed = 0;
      try {
        const archivePolicy = deps.archivePolicy?.(intent.workspaceId) ?? DEFAULT_DEPARTURE_ARCHIVE_POLICY;
        const cards = await deps.readCards(intent.workspaceId);
        const links = await deps.readLinks(intent.workspaceId);
        await refreshNativePrAutomations(intent.workspaceId, cards, links);
        ({ archived, skipped, failed } = await archiveClosedLinkedSessions(
          intent.workspaceId,
          cards,
          links,
          archivePolicy,
        ));
        if (archived) {
          log(`factory scheduler: paused cleanup archived ${archived} closed-ticket session(s)`);
        }
      } catch (error) {
        log(`factory scheduler: paused cleanup failed: ${String(error)}`);
        failed = 1;
      }
      status = {
        ...status,
        state: "paused",
        reason: "paused",
        workspaceId: intent.workspaceId,
        boardFilter: intent.boardFilter,
        allBoards: intent.allBoards,
        ...(deps.readSnapshotIdentity?.(intent.workspaceId)
          ? { snapshot: deps.readSnapshotIdentity(intent.workspaceId)! }
          : {}),
      };
      recordScan({
        started: 0,
        integrating: 0,
        failed,
        pending: 0,
        availableSlots: status.availableSlots,
        skipped,
        paused: true,
        ...(failed ? { error: "paused cleanup had failures" } : {}),
      });
      await persist();
      return status;
    }
    const scope = currentScope();
    if (!scope) {
      status = { ...status, state: "idle", reason: "no captured scope" };
      return status;
    }
    const passIntent = intent;
    if (deps.deliveryReconciler.mode === "apply") {
      if (!deps.reconcilerConfirmations) {
        throw new Error("reconciler confirmation persistence is unavailable");
      }
      await deps.reconcilerConfirmations.ensureActivation(intent.workspaceId, now());
    }
    let cards = await deps.readCards(intent.workspaceId);
    const snapshot = deps.readSnapshotIdentity?.(intent.workspaceId);
    if (deps.reconcileCustody && intent === passIntent) {
      const workspaceId = passIntent.workspaceId;
      const active = cards.filter((card) => card.repository && card.status !== "closed")
        .sort((a, b) => a.id.localeCompare(b.id));
      const cursor = custodyCursors.get(workspaceId);
      const start = cursor ? active.findIndex((card) => card.id.localeCompare(cursor) > 0) : 0;
      const counts = { verified: 0, unverified: 0, skipped: 0 };
      for (const card of active.slice(Math.max(0, start), Math.max(0, start) + 5)) {
        if (intent !== passIntent) break;
        try {
          const result = await deps.reconcileCustody(workspaceId, card.id, card.repository!, true);
          counts[result.state] += 1;
        } catch {
          counts.unverified += 1;
        }
        custodyCursors.set(workspaceId, card.id);
      }
      if (active.length) log(`worktree custody (${workspaceId}): verified=${counts.verified}, unverified=${counts.unverified}, skipped=${counts.skipped}`);
    }
    if (intent === passIntent && deps.resolveCleanupTicket &&
        deps.cleanupOrphanSessionsFor?.(passIntent.workspaceId) === true) {
      const { workspaceId } = passIntent;
      try {
        const key = await cleanupSchedulerSessions({
          workspaceId,
          gateway: deps.runtime?.gateway,
          cursor: cleanupCursor?.workspaceId === workspaceId ? cleanupCursor.key : undefined,
          isCurrent: () => intent === passIntent,
          resolveTicket: deps.resolveCleanupTicket,
          log,
        });
        cleanupCursor = { workspaceId, key };
      } catch (error) {
        log(`scheduled session cleanup (${workspaceId}) skipped: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (intent === passIntent && deps.closeCompletedEpics) {
      try {
        await deps.closeCompletedEpics(passIntent.workspaceId, scope, () => intent === passIntent);
      } catch (error) {
        log(`scheduled epic closure (${passIntent.workspaceId}) skipped: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    const dependencyRepository = deps.repository;
    dependencyUnblock = undefined;
    if (intent === passIntent && dependencyRepository?.readFresh &&
        deps.unblockWhenDependenciesClosedFor?.(passIntent.workspaceId) === true) {
      if (stateReadUncertain) {
        dependencyUnblock = {
          planned: 0,
          released: 0,
          consumed: 0,
          waiting: 0,
          conflicted: 0,
          failed: 1,
          skipped: 0,
        };
        log(`dependency unblock (${passIntent.workspaceId}) skipped: scheduler state is unreadable`);
        return status;
      }
      try {
        dependencyUnblock = await reconcileDependencyUnblocks({
          repository: {
            readFresh: dependencyRepository.readFresh,
            write: dependencyRepository.write,
          },
          workspaceId: passIntent.workspaceId,
          scopeCards: cards,
          records: dependencyUnblockRecords,
          persist,
          enabled: () => deps.unblockWhenDependenciesClosedFor?.(passIntent.workspaceId) === true,
          isCurrent: () => intent === passIntent,
          readLinks: () => deps.readLinks(passIntent.workspaceId),
          invalidate: () => deps.invalidate?.(passIntent.workspaceId),
          now,
          log,
        });
      } catch (error) {
        log(`dependency unblock (${passIntent.workspaceId}) skipped: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (intent !== passIntent) return status;
    const readiness = deps.readReadiness?.(intent.workspaceId) ?? {};
    const links = await deps.readLinks(intent.workspaceId);
    await refreshNativePrAutomations(intent.workspaceId, cards, links);
    const archivePolicy = deps.archivePolicy?.(intent.workspaceId) ?? DEFAULT_DEPARTURE_ARCHIVE_POLICY;
    try {
      await archiveClosedLinkedSessions(intent.workspaceId, cards, links, archivePolicy);
    } catch (error) {
      log(`factory scheduler: closed-ticket cleanup failed: ${String(error)}`);
    }
    let worktrees: readonly ManagedWorktreeInventoryEntry[] | undefined;
    if (parked.size) {
      try {
        worktrees = await (deps.readWorktreeInventory ?? readManagedWorktreeInventory)();
        for (const [ticketId, reservation] of parked) {
          const inventory = worktrees.find((entry) => entry.name === reservation.worktreeName);
          if (!inventory) {
            parked.delete(ticketId);
            continue;
          }
          const inspect = deps.inspectRetirement ?? inspectWorktreeRetirement;
          const repair = await inspect({
            root: inventory.repoRoot,
            worktree: inventory,
            targetRef: inventory.baseRef ?? "main",
          });
          if (repair) parked.set(ticketId, { ...reservation, repair });
        }
      } catch (error) {
        log(`tickets scheduler: worktree inventory unavailable: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    const caps = await refreshCapabilities();
    const exclusiveWorkspaceId = intent.workspaceId;
    const exclusiveOwnerId = [...links.values()].find((session) =>
      session.link.workspaceId === exclusiveWorkspaceId &&
      session.link.schedulerMode === "exclusive-direct" &&
      session.archived !== true && !isInterruptedSession(session)
    )?.link.ticketId ?? [...tracked.values()].find((entry) => entry.exclusiveDirect)?.id ??
      liveReservations([...reservations.values()], now()).find((entry) => entry.exclusiveDirect)?.id;
    await pollBoundPullRequests(intent.workspaceId, cards, links);
    const reconciled = await runDeliveryReconciler(intent.workspaceId, cards);
    cards = reconciled.cards;
    const delivery = await runDeliveryPhases(
      intent.workspaceId,
      cards,
      links,
      caps.backendLaunch || caps.gatewayRequest === "allowed",
      exclusiveOwnerId,
      reconciled.plans,
    );
    const deliveryWithReconciler = {
      ...delivery,
      ...(reconciled.plans.length ? { reconcilerPlans: reconciled.plans } : {}),
    };
    const transitionedThisPass = new Set(reconciled.plans
      .filter((plan) => plan.action === "transition" &&
        deps.deliveryReconciler.mode === "apply" &&
        [...reconcilerReceipts.values()].some((receipt) =>
          receipt.ticketId === plan.ticketId && receipt.episode === plan.episode && receipt.state === "applied"))
      .map((plan) => plan.ticketId));
    const recovery = await runRecovery(
      intent.workspaceId,
      cards.filter((card) => !transitionedThisPass.has(card.id)),
      links,
      caps.backendLaunch || caps.gatewayRequest === "allowed",
      exclusiveOwnerId,
    );
    lastPassAt = now();

    if (!caps.backendLaunch) {
      const plan = planSchedulerSelection({
        workspaceId: intent.workspaceId,
        token,
        scope,
        cards,
        links,
        readiness,
        tracked,
        reservations,
        parked,
        capacity: capacityFor(intent.workspaceId),
        noCheckoutMaxConcurrent: deps.config.noCheckout?.maxConcurrent ?? 1,
        knownAgentIds: deps.agentIds,
        worktreeMode: workspacePolicyFor(intent.workspaceId).mode,
        now: now(),
      });
      const reason = blockedReason(caps);
      status = {
        state: "blocked",
        reason: plan.reason
          ? `${reason}; ${plan.reason}`
          : `${reason}; waiting with ${plan.pending.length} eligible ticket(s)`,
        workspaceId: intent.workspaceId,
        boardFilter: intent.boardFilter,
        allBoards: intent.allBoards,
        ...(snapshot ? { snapshot } : {}),
        capacity: capacityFor(intent.workspaceId),
        tracked: plan.trackedCount,
        ...(() => {
          const counts = trackedProjectionCounts([...tracked.values()]);
          return {
            confirmedTracked: counts.confirmed,
            unconfirmedTracked: counts.unconfirmed,
            staleTracked: counts.stale,
          };
        })(),
        pending: plan.pending.length,
        availableSlots: plan.slots,
        heldByOtherInstances: plan.otherCount,
        ...(() => {
          const admissions = [...plan.admissions, ...recoveryAdmissions(recovery.plans)];
          return admissions.length ? { admissions } : {};
        })(),
        reservations: liveReservations([...reservations.values()], now()).length,
        launches,
        failures,
        ...(parked.size ? { parked: [...parked.values()] } : {}),
        lastPassAt: new Date(lastPassAt).toISOString(),
        capabilities: caps,
        delivery: deliveryWithReconciler,
        recovery,
        ...(plan.skipped.length ? { skipped: plan.skipped } : {}),
      };
      recordScan({
        started: 0,
        integrating: delivery.dispatches,
        failed: 0,
        pending: plan.pending.length,
        availableSlots: plan.slots,
        skipped: plan.skipped.length,
        error: reason,
      });
      await persist();
      return status;
    }

    const capturedWorkspaceId = intent.workspaceId;
    const group = deps.groupFor?.(capturedWorkspaceId) ?? deps.group;
    const result: PassResult = await runTicketDrivenPass({
      client: runtimeClient(),
      workspaceId: intent.workspaceId,
      capacity: capacityFor(intent.workspaceId),
      noCheckoutMaxConcurrent: deps.config.noCheckout?.maxConcurrent ?? 1,
      ...(group ? { group } : {}),
      workspace: workspacePlanFor(capturedWorkspaceId),
      dispatchPhase: (request) => phaseDispatcher.dispatch(request),
      ...readiness,
      boardFilter: intent.boardFilter,
      cards,
      tracked,
      reservations,
      token,
      now: now(),
      retainDepartures: new Set(
        [...recoveryRecords.values()]
          .filter((record) => record.escalatedAt && (
            record.phase === "implementation" || record.phase === "requested_changes" || record.phase === "evidence"
          ))
          .map((record) => record.ticketId),
      ),
      knownAgentIds: deps.agentIds,
      links,
      reservationMs: RESERVATION_MS,
      archive: {
        policy: archivePolicy,
        log,
      },
      pendingArchives,
      parked,
      ...(worktrees ? { worktrees } : {}),
      refreshLinks: () => deps.readLinks(capturedWorkspaceId),
    });
    if (result.state === "error") throw new Error(result.reason ?? "scheduler pass failed");
    launches += result.launched.length;
    for (const failed of result.failed) recordFailure(`${failed.id}: ${failed.reason}`);
    for (const launch of result.launched) {
      if (!launch.sessionKey) continue;
      const card = cards.find((entry) => entry.id === launch.id);
      if (!card) continue;
      await recordAcceptedLaunch({
        id: `${intent.workspaceId}:${launch.id}:${launch.sessionKey}`,
        workspaceId: intent.workspaceId,
        ticketId: launch.id,
        title: card.title,
        ...(launch.reason ? { reason: launch.reason } : {}),
        sessionKey: launch.sessionKey,
        schedulerToken: token,
      }, false);
    }
    const state: SchedulerStatusState = result.state === "playing" ? "playing" : "waiting";
    const capacity = capacityFor(intent.workspaceId);
    // The pass frees a slot when a ticket leaves in_progress, so the retained
    // set alone overstates usage. Recompute with the pass's own accounting over
    // the post-pass state: in_progress tracked, live reservations and launches
    // from other instances.
    const effectiveCapacity = result.effectiveCapacity;
    const free = freeSlots({
      capacity: effectiveCapacity,
      tracking: { keep: result.tracked },
      reservations: [...reservations.values()],
      now: now(),
      heldByOtherInstances: result.heldByOtherInstances,
    });
    status = {
      state,
      ...(result.reason ? { reason: result.reason } : {}),
      workspaceId: intent.workspaceId,
      boardFilter: intent.boardFilter,
      allBoards: intent.allBoards,
      ...(snapshot ? { snapshot } : {}),
      capacity,
      effectiveCapacity,
      tracked: trackedInProgressCount(result.tracked),
      ...(() => {
        const counts = trackedProjectionCounts(result.tracked);
        return {
          confirmedTracked: counts.confirmed,
          unconfirmedTracked: counts.unconfirmed,
          staleTracked: counts.stale,
        };
      })(),
      pending: result.selected,
      availableSlots: free,
      heldByOtherInstances: result.heldByOtherInstances,
      ...(() => {
        const admissions = [...result.admissions ?? [], ...recoveryAdmissions(recovery.plans)];
        return admissions.length ? { admissions } : {};
      })(),
      reservations: liveReservations([...reservations.values()], now()).length,
      launches,
      failures,
      ...(parked.size ? { parked: [...parked.values()] } : {}),
      lastPassAt: new Date(lastPassAt).toISOString(),
      capabilities: caps,
      delivery: deliveryWithReconciler,
      recovery,
      ...(result.archiveSkips?.length ? { archiveSkips: result.archiveSkips } : {}),
      ...(result.reconciliationFailures?.length
        ? { reconciliationFailures: result.reconciliationFailures }
        : {}),
      ...(result.missingConfirmed !== undefined ? { missingConfirmed: result.missingConfirmed } : {}),
      ...(result.pruned !== undefined ? { pruned: result.pruned.length } : { pruned: 0 }),
      ...(result.reconciliationUnreadable !== undefined
        ? { reconciliationUnreadable: result.reconciliationUnreadable }
        : {}),
      ...(result.sharedSessionCollisions?.length
        ? { sharedSessionCollisions: result.sharedSessionCollisions }
        : {}),
      ...(result.skipped?.length ? { skipped: result.skipped } : {}),
    };
    recordScan({
      started: result.launched.length,
      integrating: delivery.dispatches,
      failed: result.failed.length,
      pending: result.selected,
      availableSlots: free,
      skipped: result.skipped?.length ?? 0,
    });
    await persist();
    return status;
  };

  const tick = async (): Promise<SchedulerStatus> => {
    if (stopped) return status;
    // A pass already running owns the next observation: joining it is better
    // than reporting a status from before the decision that is in flight.
    if (inFlight) return inFlight;
    inFlight = (async () => {
      try {
        status = exposeReceipts(await tickOnce());
        emit();
        return status;
      } catch (error) {
        const message = error instanceof Error && error.message ? error.message : "scheduler pass failed";
        recordFailure(message);
        recordScan({ started: 0, integrating: 0, failed: 0, pending: 0, availableSlots: status.availableSlots, skipped: 0, error: message });
        status = {
          ...status,
          state: "error",
          reason: message,
          workspaceId: intent?.workspaceId,
          boardFilter: intent?.boardFilter,
          allBoards: intent?.allBoards,
        };
        emit();
        return status;
      } finally {
        inFlight = undefined;
      }
    })();
    return inFlight;
  };

  const ownsServiceGeneration = (): boolean => schedulerGenerationSlot().active === service;
  const currentGeneration = (): boolean => ownsServiceGeneration() && (deps.isCurrent?.() ?? true);
  const ownsStartup = (attempt: number): boolean =>
    !stopped &&
    schedulerGenerationSlot().candidate === service &&
    lifecycle === attempt &&
    (deps.isCurrent?.() ?? true);

  const retireOwnedResources = (): Promise<void> => {
    stopped = true;
    const handles = [timer, automationTimer];
    timer = undefined;
    automationTimer = undefined;
    serviceContext = undefined;
    serviceStarted = false;
    for (const handle of handles) {
      try {
        handle?.cancel();
      } catch (error) {
        log(`tickets scheduler: timer cancellation failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return Promise.allSettled([
      ...handles.map((handle) => Promise.resolve().then(() => handle?.stop())),
      automationInFlight,
      inFlight,
    ]).then(() => undefined);
  };

  const service: FactorySchedulerService = {
    status: () => {
      const owner = serviceOwner();
      return owner === service ? exposeReceipts(status) : owner.status();
    },
    async start(input) {
      const owner = serviceOwner();
      if (owner !== service) return owner.start(input);
      if (!deps.config.enabled) {
        status = { ...status, state: "disabled", reason: "scheduler.enabled is false" };
        return status;
      }
      const workspaceId = input.workspaceId.trim();
      if (!workspaceIds().includes(workspaceId)) {
        const reason = `workspace "${workspaceId}" is not configured`;
        status = { ...status, state: "error", reason };
        return status;
      }
      if (startup || deps.reconcileAutomation) await awaitServiceStarted();
      // The control-plane intent cannot dispatch without the one plugin-owned
      // automation. Automatic is an explicit operator action, so reconcile it
      // only here: reads and renders must never repair operator-managed state.
      // The reconciler is idempotent and never touches automations outside
      // Factory's declaration key.
      if (deps.reconcileAutomation) {
        automationRepairAttempts += 1;
        const attemptedAt = new Date(now()).toISOString();
        automation = {
          ...(automation ?? serviceAutomationStatus()),
          repair: {
            state: "attempted",
            attempts: automationRepairAttempts,
            attemptedAt,
            reason: "Automatic start requested scheduler automation reconciliation",
          },
        };
        const provisioned = await reconcileAutomation(true);
        if (!automationCanDispatch(provisioned)) {
          status = {
            ...status,
            state: "error",
            reason: automationActivationError(provisioned),
            workspaceId,
            boardFilter: input.boardFilter,
            automation: provisioned,
          };
          emit();
          return exposeReceipts(status);
        }
      }
      const captured = captureScope(input.boardFilter);
      intent = {
        state: "playing",
        workspaceId,
        boardFilter: captured.boardFilter,
        allBoards: captured.allBoards,
        capturedAt: new Date(now()).toISOString(),
      };
      status = {
        ...status,
        state: "playing",
        reason: "launch requested",
        workspaceId,
        boardFilter: intent.boardFilter,
        allBoards: intent.allBoards,
      };
      const durable = await persist();
      if (!durable) {
        status = {
          ...status,
          state: "error",
          reason: `scheduler intent is not durable: ${lastPersistError?.reason ?? "state write failed"}`,
        };
      }
      emit();
      // Evaluate immediately instead of waiting a full interval. A failed write
      // is reported first: the caller must not believe a launch is durable.
      if (durable) void tick();
      return exposeReceipts(status);
    },
    async pause() {
      const owner = serviceOwner();
      if (owner !== service) return owner.pause();
      if (startup) await awaitServiceStarted();
      if (intent) intent = { ...intent, state: "paused" };
      status = { ...status, state: intent ? "paused" : "idle", reason: "paused" };
      const durable = await persist();
      if (!durable) {
        status = {
          ...status,
          reason: `paused in memory only; state write failed: ${lastPersistError?.reason ?? "unknown error"}`,
        };
      }
      emit();
      return exposeReceipts(status);
    },
    async confirmLaunch(input) {
      const owner = serviceOwner();
      if (owner !== service) return owner.confirmLaunch(input);
      await recordAcceptedLaunch(input);
      status = exposeReceipts(status);
      emit();
      return status;
    },
    async reportScan(report) {
      const owner = serviceOwner();
      if (owner !== service) return owner.reportScan(report);
      const base = lastScan;
      const started = report.launched.length;
      const pending = report.pending ?? base?.pending ?? status.pending;
      const skipped = report.skipped.length;
      const availableSlots = report.availableSlots ?? status.availableSlots;
      lastScan = {
        at: new Date(now()).toISOString(),
        source: "automation",
        started,
        integrating: base?.integrating ?? 0,
        ...(base?.reviewing !== undefined ? { reviewing: base.reviewing } : {}),
        failed: report.failed.length,
        pending,
        event: deriveScanEvent({
          error: Boolean(lastPersistError) || status.state === "error",
          paused: status.state === "paused",
          availableSlots,
          pending,
          skipped,
          started,
        }),
        ...(boundDetail(report.failed[0]?.reason ?? report.skipped[0]?.reason)
          ? { detail: boundDetail(report.failed[0]?.reason ?? report.skipped[0]?.reason)! }
          : {}),
      };
      await persist();
      status = exposeReceipts({
        ...status,
        pending,
        availableSlots,
        ...(report.tracked !== undefined ? { tracked: report.tracked } : {}),
        ...(report.confirmedTracked !== undefined ? { confirmedTracked: report.confirmedTracked } : {}),
        ...(report.unconfirmedTracked !== undefined ? { unconfirmedTracked: report.unconfirmedTracked } : {}),
        ...(report.staleTracked !== undefined ? { staleTracked: report.staleTracked } : {}),
        ...(report.reservations !== undefined ? { reservations: report.reservations } : {}),
        reconciliationFailures: report.reconciliationFailures ?? [],
        missingConfirmed: report.missingConfirmed ?? 0,
        pruned: report.pruned ?? 0,
        reconciliationUnreadable: report.reconciliationUnreadable ?? 0,
        sharedSessionCollisions: report.sharedSessionCollisions ?? [],
        ...(report.snapshot && report.snapshot.workspaceId === intent?.workspaceId
          ? { snapshot: report.snapshot }
          : {}),
      });
      emit();
      return status;
    },
    async checkAutomation() {
      const owner = serviceOwner();
      if (owner !== service) return owner.checkAutomation!();
      await awaitServiceStarted();
      return checkAutomation();
    },
    tick,
    async startService(ctx) {
      if (startup && !stopped) return startup;
      if (serviceStarted && serviceContext === ctx && currentGeneration()) return true;
      relinquished = false;
      startupError = undefined;
      const attempt = ++lifecycle;
      const slot = schedulerGenerationSlot();
      const previous = slot.active;
      slot.candidate = service;
      if (previous === service || serviceStarted) {
        void retireOwnedResources();
      }
      stopped = false;
      const operation = (async () => {
        if (!ownsStartup(attempt)) return false;
        await restore();
        if (!ownsStartup(attempt)) return false;
        if (intent) {
          status = {
            ...status,
            state: intent.state === "playing" ? "playing" : "paused",
            reason: intent.state === "playing" ? "resuming persisted play" : "paused",
            workspaceId: intent.workspaceId,
            boardFilter: intent.boardFilter,
            allBoards: intent.allBoards,
            tracked: trackedInProgressCount([...tracked.values()]),
            ...(() => {
              const counts = trackedProjectionCounts([...tracked.values()]);
              return {
                confirmedTracked: counts.confirmed,
                unconfirmedTracked: counts.unconfirmed,
                staleTracked: counts.stale,
              };
            })(),
            availableSlots: freeSlots({
              capacity: capacityFor(intent.workspaceId),
              tracking: { keep: [...tracked.values()] },
              reservations: [...reservations.values()],
              now: now(),
            }),
          };
        }
        // The host has supplied the timer that will be installed before this
        // generation is published. Capability reads must therefore describe
        // readiness, not the service object's pre-schedule construction state.
        await refreshCapabilities(true);
        if (!ownsStartup(attempt)) return false;
        serviceContext = ctx;
        configureNativePrAutomations(() => {
          try {
            return serviceContext?.getCron?.() ?? null;
          } catch {
            return null;
          }
        });
        if (deps.inspectAutomation) {
          await refreshAutomation(ctx);
          if (!ownsStartup(attempt)) return false;
          automationTimer = ctx.scheduler.schedule({
            id: "factory-scheduler-automation",
            everyMs: 60_000,
            delayMs: 60_000,
            run: monitorAutomation,
          });
        }
        timer = ctx.scheduler.schedule({
          id: "factory-scheduler-tick",
          everyMs: Math.max(5_000, Math.floor(deps.config.pollIntervalMs)),
          delayMs: 0,
          run: () => currentGeneration() ? tick() : undefined,
        });
        serviceStarted = true;
        if (schedulerGenerationSlot().candidate === service) delete schedulerGenerationSlot().candidate;
        schedulerGenerationSlot().active = service;
        if (previous && previous !== service) {
          void previous.stopService().catch((error: unknown) => {
            log(`tickets scheduler: previous generation stop failed: ${error instanceof Error ? error.message : String(error)}`);
          });
        }
        emit();
        return schedulerGenerationSlot().active === service && currentGeneration();
      })();
      const run = withLifecycleTimeout(
        operation,
        SERVICE_STARTUP_TIMEOUT_MS,
        `the factory scheduler service did not start within ${SERVICE_STARTUP_TIMEOUT_MS}ms; retry Automatic start after checking the Gateway logs`,
      ).catch(async (error) => {
        startupError = error instanceof Error && error.message
          ? error.message
          : "the factory scheduler service failed to start";
        if (ownsStartup(attempt)) {
          lifecycle += 1;
          void retireOwnedResources();
        }
        throw error;
      }).finally(() => {
        if (startup === run) {
          startup = undefined;
          if (schedulerGenerationSlot().candidate === service) {
            delete schedulerGenerationSlot().candidate;
          }
        }
      });
      startup = run;
      return run;
    },
    async stopService() {
      lifecycle += 1;
      relinquished = true;
      const pending = startup;
      const slot = schedulerGenerationSlot();
      if (slot.candidate === service) delete slot.candidate;
      if (slot.active === service) delete slot.active;
      stopped = true;
      const retirement = retireOwnedResources();
      const settlement = Promise.allSettled([
        pending,
        retirement,
      ]).then(() => undefined);
      try {
        await withLifecycleTimeout(
          settlement,
          SERVICE_STOP_TIMEOUT_MS,
          `the factory scheduler service did not stop within ${SERVICE_STOP_TIMEOUT_MS}ms`,
        );
      } catch (error) {
        log(`tickets scheduler: bounded stop timed out: ${error instanceof Error ? error.message : String(error)}`);
      }
      // A replacement may already own the slot. This callback only retired this
      // service's captured resources and never mutates the new generation.
    },
    registration: {
      id: "factory-scheduler",
      apiVersion: 2,
    start: async (ctx) => { await service.startService(ctx); },
      stop: () => service.stopService(),
    },
  };
  return service;
}

/** A link index value built from a session entry; exported for tests. */
export function linkedSessionFromEntry(
  key: string,
  entry: {
    readonly sessionId?: string;
    readonly archivedAt?: number;
    readonly pluginExtensions?: Record<string, Record<string, unknown>>;
  },
  parse: (value: unknown) => TicketSessionLink | undefined,
): LinkedSession | undefined {
  const value = entry.pluginExtensions?.factory?.ticket;
  const link = parse(value);
  if (!link) return undefined;
  return {
    key,
    ...(entry.sessionId ? { sessionId: entry.sessionId } : {}),
    link,
    ...(entry.archivedAt ? { archived: true } : {}),
  };
}

