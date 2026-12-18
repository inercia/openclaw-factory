import type { ParkedWorktreeReservation } from "../../shared/scheduler-ranking.ts";
import type { LaunchReservation, TrackedTicket } from "../../shared/scheduler-lifecycle.ts";
import type { PendingArchive } from "../../shared/scheduler-executor.ts";
import type { SchedulerLastScan } from "./scheduler-last-scan.ts";
import { readLastScan } from "./scheduler-last-scan.ts";
import type { DeliveryPhaseReceipt } from "./scheduler-delivery.ts";
import type { SchedulerReconcilerReceipt } from "./scheduler-reconciler.ts";
import type { RecoveryEpisodeRecord } from "./scheduler-recovery.ts";
import type { ProviderRecoveryRecord } from "./scheduler-provider-recovery.ts";
import { readSchedulerLaunchReceipts, type SchedulerLaunchReceipt } from "./scheduler-launch-receipt.ts";
import {
  boundDependencyUnblockRecords,
  dependencyUnblockEpisodeId,
  type DependencyUnblockEpisodeRecord,
} from "./scheduler-dependency-unblock.ts";

/** Durable Play/Pause and its captured scope. Enabled config alone never plays. */
export interface SchedulerIntent {
  readonly state: "playing" | "paused";
  readonly workspaceId: string;
  readonly boardFilter: string;
  readonly allBoards: boolean;
  readonly capturedAt: string;
}

export interface PersistedSchedulerState {
  readonly version: 1;
  readonly intent: SchedulerIntent | null;
  /** Stable across restarts so recovered links stay ours. */
  readonly token: string;
  readonly tracked: readonly TrackedTicket[];
  readonly reservations: readonly LaunchReservation[];
  /** Departures whose archive is still waiting for the quiet window. */
  readonly pendingArchives?: readonly PendingArchive[];
  /** Confirmed first prompts, retained across restarts for delivery deduplication. */
  readonly deliveryReceipts?: readonly DeliveryPhaseReceipt[];
  /** Applied/observed reconciler outcomes, retained for episode deduplication. */
  readonly reconcilerReceipts?: readonly SchedulerReconcilerReceipt[];
  /** Legacy direct-integration attempts: read for compatibility, never replayed or re-written. */
  readonly integrationAttempts?: readonly string[];
  /** Accepted recovery sends and bounded-escalation decisions. */
  readonly recoveryRecords?: readonly RecoveryEpisodeRecord[];
  /** Durable provider-failure episodes with their own retry budget. */
  readonly providerRecoveryRecords?: readonly ProviderRecoveryRecord[];
  /** Comment-keyed dependency-unblock attempts and consumed episodes. */
  readonly dependencyUnblockRecords?: readonly DependencyUnblockEpisodeRecord[];
  /** Tickets contained after a missing-session worktree-owner conflict. */
  readonly parked?: readonly ParkedWorktreeReservation[];
  /** Bounded accepted automatic launches exposed to current page clients. */
  readonly launchReceipts?: readonly SchedulerLaunchReceipt[];
  /** Summary of the latest scan, retained so the tooltip survives restarts. */
  readonly lastScan?: SchedulerLastScan;
  readonly updatedAt: string;
}

export interface SchedulerStateStore {
  read(): Promise<unknown>;
  write(state: PersistedSchedulerState): Promise<void>;
}

export const SCHEDULER_STATE_VERSION = 1;
export const SCHEDULER_STATE_KEY = "intent";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const TOKEN_PATTERN = /^[A-Za-z0-9:._-]{3,200}$/;

export function createSchedulerToken(seed: string): string {
  const trimmed = seed.trim();
  if (!TOKEN_PATTERN.test(trimmed)) {
    throw new Error("A scheduler token must be 3-200 characters of [A-Za-z0-9:._-]");
  }
  return trimmed;
}

/** Parse persisted state without trusting it: a broken row means "idle". */
export function readPersistedState(raw: unknown): PersistedSchedulerState | undefined {
  if (!isRecord(raw) || raw.version !== SCHEDULER_STATE_VERSION) return undefined;
  const token = typeof raw.token === "string" && TOKEN_PATTERN.test(raw.token) ? raw.token : undefined;
  if (!token) return undefined;
  const intent = readIntent(raw.intent);
  const tracked = readTracked(raw.tracked);
  const reservations = readReservations(raw.reservations);
  const pendingArchives = readPendingArchives(raw.pendingArchives);
  const deliveryReceipts = readDeliveryReceipts(raw.deliveryReceipts);
  const reconcilerReceipts = readReconcilerReceipts(raw.reconcilerReceipts);
  const recoveryRecords = readRecoveryRecords(raw.recoveryRecords);
  const providerRecoveryRecords = readProviderRecoveryRecords(raw.providerRecoveryRecords);
  const dependencyUnblockRecords = readDependencyUnblockRecords(raw.dependencyUnblockRecords);
  const parked = readParked(raw.parked);
  const launchReceipts = readSchedulerLaunchReceipts(raw.launchReceipts);
  const lastScan = readLastScan(raw.lastScan);
  return {
    version: 1,
    intent,
    token,
    tracked,
    reservations,
    ...(pendingArchives.length ? { pendingArchives } : {}),
    ...(deliveryReceipts.length ? { deliveryReceipts } : {}),
    ...(reconcilerReceipts.length ? { reconcilerReceipts } : {}),
    ...(Array.isArray(raw.integrationAttempts)
      ? { integrationAttempts: raw.integrationAttempts.filter((v): v is string => typeof v === "string" && v.length > 0) }
      : {}),
    ...(recoveryRecords.length ? { recoveryRecords } : {}),
    ...(providerRecoveryRecords.length ? { providerRecoveryRecords } : {}),
    ...(dependencyUnblockRecords.length ? { dependencyUnblockRecords } : {}),
    ...(parked.length ? { parked } : {}),
    ...(launchReceipts.length ? { launchReceipts } : {}),
    ...(lastScan ? { lastScan } : {}),
    updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : new Date(0).toISOString(),
  };
}

function readReconcilerReceipts(raw: unknown): SchedulerReconcilerReceipt[] {
  if (!Array.isArray(raw)) return [];
  const receipts: SchedulerReconcilerReceipt[] = [];
  for (const entry of raw) {
    if (!isRecord(entry)) continue;
    const required = [
      "id", "workspaceId", "ticketId", "episode", "policyRevision", "sourceStatus",
      "reviewedSha", "decisionCommentId", "reason", "recordedAt",
    ] as const;
    if (required.some((key) => typeof entry[key] !== "string" || !entry[key])) continue;
    if (entry.action !== "transition" && entry.action !== "dispatch" && entry.action !== "wait") continue;
    if (entry.decisionSource !== "agent" && entry.decisionSource !== "human" &&
        entry.decisionSource !== "human_override") continue;
    if (entry.state !== "observed" && entry.state !== "applied" && entry.state !== "failed") continue;
    receipts.push({
      id: String(entry.id),
      workspaceId: String(entry.workspaceId),
      ticketId: String(entry.ticketId),
      episode: String(entry.episode),
      policyRevision: String(entry.policyRevision),
      ...(typeof entry.readinessRevision === "string" ? { readinessRevision: entry.readinessRevision } : {}),
      sourceStatus: String(entry.sourceStatus),
      ...(typeof entry.intendedStatus === "string" ? { intendedStatus: entry.intendedStatus } : {}),
      action: entry.action,
      decisionSource: entry.decisionSource,
      reviewedSha: String(entry.reviewedSha),
      decisionCommentId: String(entry.decisionCommentId),
      ...(typeof entry.agentCommentId === "string" ? { agentCommentId: entry.agentCommentId } : {}),
      ...(typeof entry.humanCommentId === "string" ? { humanCommentId: entry.humanCommentId } : {}),
      override: entry.override === true,
      state: entry.state,
      reason: String(entry.reason),
      recordedAt: String(entry.recordedAt),
    });
  }
  return receipts.slice(-500);
}

function readDeliveryReceipts(raw: unknown): DeliveryPhaseReceipt[] {
  if (!Array.isArray(raw)) return [];
  const receipts: DeliveryPhaseReceipt[] = [];
  for (const entry of raw) {
    if (!isRecord(entry)) continue;
    const id = typeof entry.id === "string" ? entry.id.trim() : "";
    const workspaceId = typeof entry.workspaceId === "string" ? entry.workspaceId.trim() : "";
    const ticketId = typeof entry.ticketId === "string" ? entry.ticketId.trim() : "";
    const episode = typeof entry.episode === "string" ? entry.episode.trim() : "";
    const sessionKey = typeof entry.sessionKey === "string" ? entry.sessionKey.trim() : "";
    const sentAt = typeof entry.sentAt === "string" ? entry.sentAt : "";
    if (!id || !workspaceId || !ticketId || !episode || !sentAt) continue;
    if (entry.phase !== "review" && entry.phase !== "publication" &&
        entry.phase !== "pr_changes" && entry.phase !== "pr_checks_failed" &&
        entry.phase !== "integration") continue;
    if (entry.role !== "reviewer" && entry.role !== "primary" && entry.role !== "integrator") continue;
    if (!sessionKey && entry.failed !== true) continue;
    receipts.push({
      id, workspaceId, ticketId, episode, sentAt, phase: entry.phase, role: entry.role,
      ...(typeof entry.policyRevision === "string" ? { policyRevision: entry.policyRevision } : {}),
      ...(typeof entry.sourceSha === "string" ? { sourceSha: entry.sourceSha } : {}),
      ...(entry.purpose === "integrate" || entry.purpose === "reconcile_only"
        ? { purpose: entry.purpose }
        : {}),
      ...(sessionKey ? { sessionKey } : {}),
      ...(entry.reconcileOnly === true ? { reconcileOnly: true } : {}),
      ...(entry.state === "pending" || entry.state === "sent" || entry.state === "failed"
        ? { state: entry.state }
        : {}),
      ...(typeof entry.reason === "string" ? { reason: entry.reason.slice(0, 128) } : {}),
      ...(Number.isInteger(entry.attempts) && Number(entry.attempts) >= 1 && Number(entry.attempts) <= 1000
        ? { attempts: Number(entry.attempts) }
        : {}),
      ...(entry.failed === true ? { failed: true } : {}),
      ...(entry.decisionSource === "agent" || entry.decisionSource === "human" ||
          entry.decisionSource === "human_override"
        ? { decisionSource: entry.decisionSource }
        : {}),
      ...(typeof entry.reviewedSha === "string" ? { reviewedSha: entry.reviewedSha } : {}),
      ...(typeof entry.agentCommentId === "string" ? { agentCommentId: entry.agentCommentId } : {}),
      ...(typeof entry.humanCommentId === "string" ? { humanCommentId: entry.humanCommentId } : {}),
      ...(entry.override === true ? { override: true } : {}),
      ...(Array.isArray(entry.reviewIds) ? {
        reviewIds: entry.reviewIds.filter((id): id is string => typeof id === "string"),
      } : {}),
      ...(Array.isArray(entry.threadIds) ? {
        threadIds: entry.threadIds.filter((id): id is string => typeof id === "string"),
      } : {}),
      ...(entry.handledIdsRecorded === true ? { handledIdsRecorded: true } : {}),
    });
  }
  return receipts;
}

function readRecoveryRecords(raw: unknown): RecoveryEpisodeRecord[] {
  if (!Array.isArray(raw)) return [];
  const records: RecoveryEpisodeRecord[] = [];
  for (const entry of raw) {
    if (!isRecord(entry)) continue;
    const id = typeof entry.id === "string" ? entry.id : "";
    const workspaceId = typeof entry.workspaceId === "string" ? entry.workspaceId : "";
    const ticketId = typeof entry.ticketId === "string" ? entry.ticketId : "";
    const episode = typeof entry.episode === "string" ? entry.episode : "";
    const sessionKey = typeof entry.sessionKey === "string" ? entry.sessionKey : "";
    const actionableAt = typeof entry.actionableAt === "string" ? entry.actionableAt : "";
    const phase = entry.phase;
    const role = entry.role;
    if (!id || !workspaceId || !ticketId || !episode || !sessionKey || !actionableAt) continue;
    if (phase !== "evidence" && phase !== "implementation" && phase !== "requested_changes" && phase !== "blocked_answer" && phase !== "blocked_delivery" && phase !== "review" && phase !== "publication" && phase !== "integration") continue;
    if (role !== "primary" && role !== "reviewer" && role !== "integrator") continue;
    const accepted = Array.isArray(entry.accepted)
      ? entry.accepted.flatMap((receipt) => {
          if (!isRecord(receipt) || typeof receipt.id !== "string" || typeof receipt.sentAt !== "string") return [];
          return [{ id: receipt.id, sentAt: receipt.sentAt }];
        })
      : [];
    records.push({
      id, workspaceId, ticketId, phase, episode, role, sessionKey, actionableAt, accepted,
      ...(typeof entry.policyRevision === "string" ? { policyRevision: entry.policyRevision.slice(0, 500) } : {}),
      ...(typeof entry.sourceSha === "string" ? { sourceSha: entry.sourceSha.slice(0, 80) } : {}),
      ...(typeof entry.lastAcceptedAt === "string" ? { lastAcceptedAt: entry.lastAcceptedAt } : {}),
      ...(typeof entry.retryAt === "string" ? { retryAt: entry.retryAt } : {}),
      ...(typeof entry.escalatedAt === "string" ? { escalatedAt: entry.escalatedAt } : {}),
      ...(typeof entry.escalationReason === "string"
        ? { escalationReason: entry.escalationReason.slice(0, 500) }
        : {}),
      ...(entry.escalatedStatus === "blocked" ? { escalatedStatus: "blocked" as const } : {}),
      ...(typeof entry.uncertainAt === "string" ? { uncertainAt: entry.uncertainAt } : {}),
      conflicts: typeof entry.conflicts === "number" && Number.isFinite(entry.conflicts) ? Math.max(0, entry.conflicts) : 0,
    });
  }
  return records;
}

function readDependencyUnblockRecords(raw: unknown): DependencyUnblockEpisodeRecord[] {
  if (!Array.isArray(raw)) return [];
  const records: DependencyUnblockEpisodeRecord[] = [];
  for (const entry of raw) {
    if (!isRecord(entry)) continue;
    const id = typeof entry.id === "string" ? entry.id : "";
    const workspaceId = typeof entry.workspaceId === "string" ? entry.workspaceId : "";
    const ticketId = typeof entry.ticketId === "string" ? entry.ticketId : "";
    const sourceCommentId = typeof entry.sourceCommentId === "string" ? entry.sourceCommentId : "";
    const reservedAt = typeof entry.reservedAt === "string" ? entry.reservedAt : "";
    const updatedAt = typeof entry.updatedAt === "string" ? entry.updatedAt : "";
    if (!id || !workspaceId || !ticketId || !sourceCommentId || !reservedAt || !updatedAt) continue;
    if (id !== dependencyUnblockEpisodeId(workspaceId, ticketId, sourceCommentId)) continue;
    if (entry.state !== "reserved" && entry.state !== "consumed" && entry.state !== "unresolved") continue;
    const ticketIds = Array.isArray(entry.ticketIds)
      ? entry.ticketIds.filter((value): value is string =>
          typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value))
      : [];
    if (!ticketIds.length || ticketIds.length > 64) continue;
    records.push({
      id,
      workspaceId,
      ticketId,
      sourceCommentId,
      ticketIds,
      state: entry.state,
      reservedAt,
      updatedAt,
      ...(typeof entry.dependentStatus === "string" ? { dependentStatus: entry.dependentStatus } : {}),
      ...(typeof entry.dependentRevision === "string" ? { dependentRevision: entry.dependentRevision } : {}),
      ...(typeof entry.reason === "string" ? { reason: entry.reason.slice(0, 500) } : {}),
    });
  }
  return [...boundDependencyUnblockRecords(records)];
}

function readProviderRecoveryRecords(raw: unknown): ProviderRecoveryRecord[] {
  if (!Array.isArray(raw)) return [];
  const records: ProviderRecoveryRecord[] = [];
  for (const entry of raw) {
    if (!isRecord(entry)) continue;
    const id = typeof entry.id === "string" ? entry.id : "";
    const workspaceId = typeof entry.workspaceId === "string" ? entry.workspaceId : "";
    const ticketId = typeof entry.ticketId === "string" ? entry.ticketId : "";
    const ticketRevision = typeof entry.ticketRevision === "string" ? entry.ticketRevision : "";
    const sessionKey = typeof entry.sessionKey === "string" ? entry.sessionKey : "";
    const runId = typeof entry.runId === "string" ? entry.runId : "";
    const observedAt = typeof entry.observedAt === "string" ? entry.observedAt : "";
    const nextRetryAt = typeof entry.nextRetryAt === "string" ? entry.nextRetryAt : "";
    if (!id || !workspaceId || !ticketId || !ticketRevision || !sessionKey || !runId || !observedAt || !nextRetryAt) continue;
    if (entry.role !== "primary" && entry.role !== "reviewer" && entry.role !== "integrator") continue;
    if (entry.failureClass !== "provider_overload" && entry.failureClass !== "transient_server_error" &&
        entry.failureClass !== "retryable_rate_limit" && entry.failureClass !== "transport_failure" &&
        entry.failureClass !== "transient_timeout") continue;
    if (entry.recovery !== "replay" && entry.recovery !== "reconcile") continue;
    const accepted = Array.isArray(entry.accepted)
      ? entry.accepted.flatMap((receipt) => isRecord(receipt) &&
          typeof receipt.id === "string" && typeof receipt.sentAt === "string"
        ? [{ id: receipt.id, sentAt: receipt.sentAt }]
        : [])
      : [];
    records.push({
      id,
      workspaceId,
      ticketId,
      ticketRevision,
      sessionKey,
      runId,
      role: entry.role,
      failureClass: entry.failureClass,
      recovery: entry.recovery,
      observedAt,
      nextRetryAt,
      accepted,
      ...(typeof entry.escalatedAt === "string" ? { escalatedAt: entry.escalatedAt } : {}),
      conflicts: typeof entry.conflicts === "number" && Number.isFinite(entry.conflicts)
        ? Math.max(0, entry.conflicts)
        : 0,
    });
  }
  return records;
}

function readPendingArchives(raw: unknown): PendingArchive[] {
  if (!Array.isArray(raw)) return [];
  const pending: PendingArchive[] = [];
  for (const entry of raw) {
    if (!isRecord(entry)) continue;
    const ticketId = typeof entry.ticketId === "string" ? entry.ticketId.trim() : "";
    const token = typeof entry.token === "string" ? entry.token : "";
    const sessionKey = typeof entry.sessionKey === "string" ? entry.sessionKey.trim() : "";
    const since = typeof entry.since === "number" && Number.isFinite(entry.since) ? entry.since : 0;
    if (!ticketId || !token || !sessionKey || !since) continue;
    pending.push({
      ticketId,
      token,
      sessionKey,
      since,
      ...(typeof entry.because === "string" && entry.because ? { because: entry.because } : {}),
    });
  }
  return pending;
}

function readParked(raw: unknown): ParkedWorktreeReservation[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((entry) => {
    if (!isRecord(entry)) return [];
    const ticketId = typeof entry.ticketId === "string" ? entry.ticketId.trim() : "";
    const worktreeName = typeof entry.worktreeName === "string" ? entry.worktreeName.trim() : "";
    const ownerKind = typeof entry.ownerKind === "string" ? entry.ownerKind.trim() : "";
    const ownerId = typeof entry.ownerId === "string" ? entry.ownerId.trim() : "";
    const reason = typeof entry.reason === "string" ? entry.reason.trim() : "";
    const parkedAt = typeof entry.parkedAt === "string" ? entry.parkedAt : "";
    if (!ticketId || !worktreeName || !ownerKind || !ownerId || !reason || !parkedAt) return [];
    const repair = isRecord(entry.repair) ? {
      redundant: entry.repair.redundant === true,
      reason: typeof entry.repair.reason === "string" ? entry.repair.reason : "",
      ...(typeof entry.repair.snapshotId === "string" ? { snapshotId: entry.repair.snapshotId } : {}),
      ...(typeof entry.repair.snapshotRef === "string" ? { snapshotRef: entry.repair.snapshotRef } : {}),
      ...(typeof entry.repair.snapshotOid === "string" ? { snapshotOid: entry.repair.snapshotOid } : {}),
      ...(typeof entry.repair.removedAt === "number" ? { removedAt: entry.repair.removedAt } : {}),
      ...(typeof entry.repair.retainedRef === "string" ? { retainedRef: entry.repair.retainedRef } : {}),
      ...(typeof entry.repair.retainedOid === "string" ? { retainedOid: entry.repair.retainedOid } : {}),
      ...(typeof entry.repair.command === "string" ? { command: entry.repair.command } : {}),
    } : undefined;
    return [{ ticketId, worktreeName, ownerKind, ownerId, reason, parkedAt, ...(repair ? { repair } : {}) }];
  });
}

function readIntent(raw: unknown): SchedulerIntent | null {
  if (!isRecord(raw)) return null;
  if (raw.state !== "playing" && raw.state !== "paused") return null;
  const workspaceId = typeof raw.workspaceId === "string" ? raw.workspaceId.trim() : "";
  const boardFilter = typeof raw.boardFilter === "string" ? raw.boardFilter : "";
  if (!workspaceId) return null;
  return {
    state: raw.state,
    workspaceId,
    boardFilter,
    allBoards: raw.allBoards === true,
    capturedAt: typeof raw.capturedAt === "string" ? raw.capturedAt : new Date(0).toISOString(),
  };
}

function readTracked(raw: unknown): TrackedTicket[] {
  if (!Array.isArray(raw)) return [];
  const tracked: TrackedTicket[] = [];
  for (const entry of raw) {
    if (!isRecord(entry)) continue;
    const id = typeof entry.id === "string" ? entry.id.trim() : "";
    const token = typeof entry.token === "string" ? entry.token : "";
    const status = typeof entry.status === "string" ? entry.status : "";
    if (!id || !token || !status) continue;
    tracked.push({
      id,
      token,
      status,
      ...(typeof entry.sessionKey === "string" ? { sessionKey: entry.sessionKey } : {}),
      ...(entry.confirmedInProgress === true ? { confirmedInProgress: true } : {}),
      ...(typeof entry.launchedAt === "number" && Number.isFinite(entry.launchedAt)
        ? { launchedAt: entry.launchedAt }
        : {}),
      ...(entry.exclusiveDirect === true ? { exclusiveDirect: true } : {}),
      ...(entry.noCheckout === true ? { noCheckout: true } : {}),
      ...(typeof entry.repository === "string" && entry.repository.startsWith("/")
        ? { repository: entry.repository }
        : {}),
      ...(entry.interrupted === true ? { interrupted: true } : {}),
      ...(typeof entry.releaseRetryAt === "number" && Number.isFinite(entry.releaseRetryAt)
        ? { releaseRetryAt: entry.releaseRetryAt }
        : {}),
      ...(typeof entry.releaseFailure === "string" && entry.releaseFailure
        ? { releaseFailure: entry.releaseFailure.slice(0, 500) }
        : {}),
    });
  }
  return tracked;
}

function readReservations(raw: unknown): LaunchReservation[] {
  if (!Array.isArray(raw)) return [];
  const reservations: LaunchReservation[] = [];
  for (const entry of raw) {
    if (!isRecord(entry)) continue;
    const id = typeof entry.id === "string" ? entry.id.trim() : "";
    const token = typeof entry.token === "string" ? entry.token : "";
    const expiresAt = entry.expiresAt;
    if (!id || !token || typeof expiresAt !== "number" || !Number.isFinite(expiresAt)) continue;
    reservations.push({
      id,
      token,
      expiresAt,
      ...(entry.exclusiveDirect === true ? { exclusiveDirect: true } : {}),
      ...(entry.noCheckout === true ? { noCheckout: true } : {}),
      ...(typeof entry.repository === "string" && entry.repository.startsWith("/")
        ? { repository: entry.repository }
        : {}),
    });
  }
  return reservations;
}

/**
 * Keyed-store adapter. One retained row is enough: intent, token, tracked tickets
 * and live reservations are a single atomic document.
 */
export function createSchedulerStateStore(store: {
  lookup(key: string): Promise<unknown>;
  register(key: string, value: unknown): Promise<void>;
}): SchedulerStateStore {
  return {
    read: () => store.lookup(SCHEDULER_STATE_KEY),
    write: async (state) => {
      await store.register(SCHEDULER_STATE_KEY, state);
    },
  };
}
