/**
 * Automatic dispatch for the plugin-managed automation (ob-3i5.90).
 *
 * The plugin cannot create sessions, so the scheduled agent runs this script.
 * It re-checks Play/Pause, scope and capacity immediately before admitting work,
 * then uses the shared pass and the existing create-idle -> link -> prompt
 * executor. Its ownership token is stable, so links written by a previous run
 * are still ours to reconcile and archive.
 *
 * The only state this script owns is the dispatcher document under the plugin
 * state directory. Intent and scope belong to the Gateway service; tracked tickets
 * and reservations belong here because the effect happens here.
 */

import { readFile, writeFile, mkdir, rename } from "node:fs/promises";
import { dirname } from "node:path";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";

import {
  readLinkedSessions,
  type SessionLinkClient,
} from "../../shared/session-link.ts";
import type { SessionLinkIndex } from "../../shared/scheduler-discovery.ts";
import {
  freeSlots,
  liveReservations,
  trackedInProgressCount,
  trackedProjectionCounts,
  type LaunchReservation,
  type TrackedTicket,
} from "../../shared/scheduler-lifecycle.ts";
import type { PassCard, PassResult } from "../../shared/scheduler-pass.ts";
import { runTicketDrivenPass } from "../../shared/scheduler-pass.ts";
import { DEFAULT_DEPARTURE_ARCHIVE_POLICY } from "../../shared/scheduler-executor.ts";
import type { PendingArchive } from "../../shared/scheduler-executor.ts";
import {
  normalizeSessionWorkspacePolicy,
  type ManagedWorktreePreflightResult,
  type SessionWorkspacePolicy,
} from "../../shared/session-workspace.ts";

export const AUTOMATION_TOKEN = "automation:factory:scheduler";
export const AUTOMATION_STATE_VERSION = 1;
const RESERVATION_MS = 120_000;

export interface DispatcherPendingLaunch {
  readonly id: string;
  readonly workspaceId: string;
  readonly ticketId: string;
  readonly title: string;
  readonly reason?: string;
  readonly sessionKey: string;
  readonly agentId: string;
  readonly schedulerToken: string;
  readonly promptHash: string;
  readonly message?: string;
  readonly acceptedAt?: string;
  readonly confirmedAt?: string;
}

export interface DispatcherState {
  readonly version: 1;
  readonly token: string;
  readonly tracked: readonly TrackedTicket[];
  readonly reservations: readonly LaunchReservation[];
  readonly pendingArchives?: readonly PendingArchive[];
  readonly pendingLaunches?: readonly DispatcherPendingLaunch[];
  readonly updatedAt: string;
}

export interface DispatcherStatus {
  readonly state: string;
  readonly reason?: string;
  readonly workspaceId?: string;
  readonly boardFilter?: string;
  readonly capacity?: number;
  readonly pending?: number;
  readonly tracked?: number;
}

export interface DispatcherDeps {
  readonly request: (method: string, params?: Record<string, unknown>) => Promise<unknown>;
  readonly workspaceId: string;
  readonly stateFile: string;
  readonly now?: () => number;
  readonly group?: string;
  readonly archive?: { readonly idleMs: number; readonly enabled: boolean };
  readonly log?: (message: string) => void;
  readonly deliverPrompts?: boolean;
}

export interface DispatcherPrompt {
  readonly ticketId: string;
  readonly sessionKey: string;
  readonly agentId: string;
  readonly message: string;
}

export interface DispatcherConfirmation {
  readonly id: string;
  readonly workspaceId: string;
  readonly ticketId: string;
  readonly title: string;
  readonly reason?: string;
  readonly sessionKey: string;
  readonly schedulerToken: string;
}

export interface DispatcherResult {
  readonly state: "skipped" | "ok" | "error";
  readonly reason?: string;
  readonly pending?: number;
  readonly availableSlots?: number;
  /** Prompts the scheduled agent must send with its attributed messaging tool. */
  readonly prompts?: readonly DispatcherPrompt[];
  readonly confirmations?: readonly DispatcherConfirmation[];
  readonly promptErrors?: readonly { readonly ticketId: string; readonly reason: string }[];
  readonly launched?: readonly string[];
  readonly failed?: readonly { readonly id: string; readonly reason: string }[];
  readonly skipped?: readonly { readonly id: string; readonly reason: string }[];
  readonly released?: number;
  readonly archived?: number;
  readonly tracked?: number;
  readonly confirmedTracked?: number;
  readonly unconfirmedTracked?: number;
  readonly staleTracked?: number;
  readonly reservations?: number;
  readonly heldByOtherInstances?: number;
  readonly snapshot?: import("../../shared/scheduler-lifecycle.ts").SchedulerSnapshotIdentity;
  readonly reconciliationFailures?: readonly { readonly id: string; readonly reason: string }[];
  readonly missingConfirmed?: number;
  readonly pruned?: number;
  readonly reconciliationUnreadable?: number;
  readonly sharedSessionCollisions?: readonly { readonly sessionKey: string; readonly ticketIds: readonly string[] }[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function textOf(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function hashPrompt(message: string): string {
  return createHash("sha256").update(message, "utf8").digest("hex");
}

function messageTexts(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(messageTexts);
  if (!isRecord(value)) return [];
  return [value.content, value.text, value.message].flatMap(messageTexts);
}

function containsAcceptedPrompt(messages: readonly unknown[], promptHash: string): boolean {
  return messages.some((message) => messageTexts(message).some((text) => hashPrompt(text) === promptHash));
}

/** Cards from the same snapshot projection the board uses. */
export function cardsFromSnapshot(payload: unknown): {
  readonly cards: PassCard[];
  readonly readyIds?: readonly string[];
  readonly readyError?: string;
  readonly snapshot?: import("../../shared/scheduler-lifecycle.ts").SchedulerSnapshotIdentity;
} {
  if (!isRecord(payload)) return { cards: [] };
  const rows: { row: Record<string, unknown>; boardId?: string }[] = [];
  const boards = Array.isArray(payload.boards) ? payload.boards : [];
  for (const board of boards) {
    if (!isRecord(board)) continue;
    const boardId = textOf(board.key) || undefined;
    const columns = Array.isArray(board.columns) ? board.columns : [];
    for (const column of columns) {
      if (!isRecord(column)) continue;
      const issues = Array.isArray(column.issues) ? column.issues : [];
      for (const row of issues) if (isRecord(row)) rows.push({ row, ...(boardId ? { boardId } : {}) });
    }
  }
  for (const row of Array.isArray(payload.unfiled) ? payload.unfiled : []) {
    if (isRecord(row)) rows.push({ row });
  }
  const cards = rows.map(({ row, boardId }) => ({
    id: textOf(row.id),
    title: textOf(row.title),
    status: textOf(row.status),
    createdAt: Date.parse(textOf(row.createdAt)) || 0,
    ...(textOf(row.closedAt) && Number.isFinite(Date.parse(textOf(row.closedAt)))
      ? { closedAt: Date.parse(textOf(row.closedAt)) }
      : {}),
    ...(Array.isArray(row.dependencies) ? {
      dependencies: row.dependencies.flatMap((edge) => {
        if (!isRecord(edge)) return [];
        const type = textOf(edge.type);
        const issueId = textOf(edge.issueId);
        const dependsOnId = textOf(edge.dependsOnId);
        return type && issueId && dependsOnId ? [{ type, issueId, dependsOnId }] : [];
      }),
    } : {}),
    ...(textOf(row.assignee) ? { agentId: textOf(row.assignee) } : {}),
    ...(typeof row.priority === "number" ? { priorityValue: row.priority } : {}),
    ...(textOf(row.schedulerToken) ? { schedulerToken: textOf(row.schedulerToken) } : {}),
    ...(textOf(row.sessionKey) ? { sessionKey: textOf(row.sessionKey) } : {}),
    ...(textOf(row.revision) ? { revision: textOf(row.revision) } : {}),
    ...(textOf(row.issueType) ? { type: textOf(row.issueType) } : {}),
    ...(boardId ? { boardId } : {}),
    ...(textOf(row.parentId) ? { parentId: textOf(row.parentId) } : {}),
    ...(row.manualOnly === true ? { manualOnly: true as const } : {}),
    ...(["merge", "pull_request", "none"].includes(textOf(row.integrationOverride))
      ? { integrationOverride: textOf(row.integrationOverride) as "merge" | "pull_request" | "none" }
      : {}),
    ...(textOf(row.integrationChoiceError) || (row.integrationOverride !== undefined &&
      !["merge", "pull_request", "none"].includes(textOf(row.integrationOverride)))
      ? { integrationChoiceError: textOf(row.integrationChoiceError) || "invalid integration override" }
      : {}),
    ...(typeof row.requireVerification === "boolean" ? { requireVerification: row.requireVerification } : {}),
    ...(typeof row.requireIntegration === "boolean" ? { requireIntegration: row.requireIntegration } : {}),
    ...(textOf(row.requirementError) ? { requirementError: textOf(row.requirementError) } : {}),
    ...(textOf(row.repository) ? { repository: textOf(row.repository) } : {}),
    ...(textOf(row.worktree) ? { worktree: textOf(row.worktree) } : {}),
    ...(textOf(row.worktreeBranch) ? { worktreeBranch: textOf(row.worktreeBranch) } : {}),
    ...(row.worktreeMode === "managed" || row.worktreeMode === "none"
      ? { worktreeMode: row.worktreeMode as "managed" | "none" }
      : {}),
    ...(textOf(row.worktreeBaseRef) ? { worktreeBaseRef: textOf(row.worktreeBaseRef) } : {}),
    ...(textOf(row.worktreeName) ? { worktreeName: textOf(row.worktreeName) } : {}),
    ...(textOf(row.workdir) ? { workdir: textOf(row.workdir) } : {}),
    ...(isRecord(row.delivery) ? {
      delivery: row.delivery as unknown as PassCard["delivery"],
      hasCodeEvidence: Boolean(
        row.delivery.repositoryId || row.delivery.repositoryRoot || row.delivery.worktreePath ||
        row.delivery.implementationSha || row.delivery.headSha || row.delivery.publication || row.delivery.integration
      ),
    } : row.delivery === undefined ? { hasCodeEvidence: false } : { hasCodeEvidence: true }),
  })).filter((card) => card.id);
  const readyIds = Array.isArray(payload.readyIds)
    ? payload.readyIds.filter((id): id is string => typeof id === "string")
    : undefined;
  const readyError = isRecord(payload.readyError) ? textOf(payload.readyError.message) : textOf(payload.readyError);
  return {
    cards,
    ...(typeof payload.workspaceId === "string" &&
        typeof payload.generation === "number" && Number.isFinite(payload.generation) &&
        typeof payload.capturedAt === "string" && typeof payload.refreshedAt === "string"
      ? { snapshot: {
          workspaceId: payload.workspaceId,
          generation: payload.generation,
          capturedAt: payload.capturedAt,
          refreshedAt: payload.refreshedAt,
          source: typeof payload.source === "string" ? payload.source : "live",
          ...(typeof payload.projectId === "string" ? { projectId: payload.projectId } : {}),
          ...(typeof payload.storeSchemaVersion === "number" ? { schemaVersion: payload.storeSchemaVersion } : {}),
          ...(typeof payload.doltMode === "string" ? { doltMode: payload.doltMode } : {}),
          ...(payload.health === "ok" || payload.health === "stale" || payload.health === "error"
            ? { health: payload.health }
            : {}),
          ...(isRecord(payload.counts) && typeof payload.counts.open === "number" &&
              typeof payload.counts.inProgress === "number"
            ? { counts: { open: payload.counts.open, inProgress: payload.counts.inProgress } }
            : {}),
        } }
      : {}),
    ...(readyIds ? { readyIds } : {}),
    ...(readyError ? { readyError } : {}),
  };
}

export function readDispatcherState(raw: unknown): DispatcherState {
  if (!isRecord(raw) || raw.version !== AUTOMATION_STATE_VERSION) {
    return { version: 1, token: AUTOMATION_TOKEN, tracked: [], reservations: [], updatedAt: new Date(0).toISOString() };
  }
  const tracked: TrackedTicket[] = [];
  for (const entry of Array.isArray(raw.tracked) ? raw.tracked : []) {
    if (!isRecord(entry)) continue;
    const id = textOf(entry.id);
    const token = textOf(entry.token);
    const status = textOf(entry.status);
    if (!id || !token || !status) continue;
    tracked.push({
      id,
      token,
      status,
      ...(textOf(entry.sessionKey) ? { sessionKey: textOf(entry.sessionKey) } : {}),
      ...(entry.confirmedInProgress === true ? { confirmedInProgress: true } : {}),
      ...(typeof entry.launchedAt === "number" && Number.isFinite(entry.launchedAt)
        ? { launchedAt: entry.launchedAt }
        : {}),
      ...(typeof entry.releaseRetryAt === "number" ? { releaseRetryAt: entry.releaseRetryAt } : {}),
      ...(textOf(entry.releaseFailure) ? { releaseFailure: textOf(entry.releaseFailure) } : {}),
      ...(entry.interrupted === true ? { interrupted: true } : {}),
      ...(entry.exclusiveDirect === true ? { exclusiveDirect: true } : {}),
      ...(entry.noCheckout === true ? { noCheckout: true } : {}),
      ...(textOf(entry.repository) ? { repository: textOf(entry.repository) } : {}),
    });
  }
  const reservations: LaunchReservation[] = [];
  for (const entry of Array.isArray(raw.reservations) ? raw.reservations : []) {
    if (!isRecord(entry)) continue;
    const id = textOf(entry.id);
    const token = textOf(entry.token);
    const expiresAt = entry.expiresAt;
    if (!id || !token || typeof expiresAt !== "number" || !Number.isFinite(expiresAt)) continue;
    reservations.push({
      id,
      token,
      expiresAt,
      ...(entry.exclusiveDirect === true ? { exclusiveDirect: true } : {}),
      ...(entry.noCheckout === true ? { noCheckout: true } : {}),
      ...(textOf(entry.repository) ? { repository: textOf(entry.repository) } : {}),
    });
  }
  const pendingArchives: PendingArchive[] = [];
  for (const entry of Array.isArray(raw.pendingArchives) ? raw.pendingArchives : []) {
    if (!isRecord(entry)) continue;
    const ticketId = textOf(entry.ticketId);
    const token = textOf(entry.token);
    const since = entry.since;
    if (!ticketId || !token || typeof since !== "number") continue;
    pendingArchives.push(entry as unknown as PendingArchive);
  }
  const pendingLaunches: DispatcherPendingLaunch[] = [];
  for (const entry of Array.isArray(raw.pendingLaunches) ? raw.pendingLaunches.slice(-100) : []) {
    if (!isRecord(entry)) continue;
    const id = textOf(entry.id);
    const workspaceId = textOf(entry.workspaceId);
    const ticketId = textOf(entry.ticketId);
    const title = textOf(entry.title).slice(0, 240);
    const sessionKey = textOf(entry.sessionKey);
    const agentId = textOf(entry.agentId);
    const schedulerToken = textOf(entry.schedulerToken);
    const promptHash = textOf(entry.promptHash);
    const reason = textOf(entry.reason).slice(0, 320);
    if (!id || !workspaceId || !ticketId || !title || !sessionKey || !agentId || !schedulerToken || !promptHash) continue;
    pendingLaunches.push({
      id,
      workspaceId,
      ticketId,
      title,
      ...(reason ? { reason } : {}),
      sessionKey,
      agentId,
      schedulerToken,
      promptHash,
      ...(typeof entry.message === "string" && hashPrompt(entry.message) === promptHash ? { message: entry.message } : {}),
      ...(textOf(entry.acceptedAt) ? { acceptedAt: textOf(entry.acceptedAt) } : {}),
      ...(textOf(entry.confirmedAt) ? { confirmedAt: textOf(entry.confirmedAt) } : {}),
    });
  }
  return {
    version: 1,
    token: textOf(raw.token) || AUTOMATION_TOKEN,
    tracked,
    reservations,
    ...(pendingArchives.length ? { pendingArchives } : {}),
    ...(pendingLaunches.length ? { pendingLaunches } : {}),
    updatedAt: textOf(raw.updatedAt) || new Date(0).toISOString(),
  };
}

/**
 * Read the captured dashboard from the same workspace catalogue used by the
 * UI. Keep the command's existing defaults when the catalogue is unavailable.
 */
async function readAutomationSettings(deps: DispatcherDeps): Promise<{
  worktree: SessionWorkspacePolicy;
  capacity?: number;
  noCheckoutMaxConcurrent?: number;
  group?: string;
  archive?: DispatcherDeps["archive"];
}> {
  try {
    const payload = await deps.request("factory.viewer.workspaces.list", {});
    const sessions = isRecord(payload) && isRecord(payload.sessions) ? payload.sessions : undefined;
    const workspace = isRecord(payload) && Array.isArray(payload.workspaces)
      ? payload.workspaces.find((entry) => isRecord(entry) && entry.id === deps.workspaceId)
      : undefined;
    const dashboard = isRecord(workspace) && isRecord(workspace.dashboard) ? workspace.dashboard : {};
    const overrides = isRecord(dashboard.sessions) ? dashboard.sessions : {};
    const sources = isRecord(dashboard.sources) ? dashboard.sources : {};
    const defaultArchive = deps.archive ?? DEFAULT_DEPARTURE_ARCHIVE_POLICY;
    const scheduler = isRecord(payload) && isRecord(payload.scheduler) ? payload.scheduler : {};
    const archive = {
      enabled: sources["sessions.archiveOnDeparture"] === "store" && typeof overrides.archiveOnDeparture === "boolean"
        ? overrides.archiveOnDeparture : defaultArchive.enabled,
      idleMs: sources["sessions.archiveOnDepartureIdleMs"] === "store" && typeof overrides.archiveOnDepartureIdleMs === "number"
        ? overrides.archiveOnDepartureIdleMs : defaultArchive.idleMs,
    };
    return {
      worktree: typeof overrides.worktree === "string"
        ? normalizeSessionWorkspacePolicy({
            mode: overrides.worktree,
            baseRef: overrides.worktreeBaseRef,
            name: overrides.worktreeName,
          })
        : normalizeSessionWorkspacePolicy(sessions?.worktree),
      group: sources["sessions.group"] === "store" && typeof overrides.group === "string"
        ? overrides.group : deps.group,
      capacity: typeof scheduler.capacity === "number"
        ? Math.min(scheduler.capacity, typeof dashboard.schedulerCapacity === "number"
          ? dashboard.schedulerCapacity : scheduler.capacity)
        : undefined,
      noCheckoutMaxConcurrent: isRecord(scheduler.noCheckout) &&
        typeof scheduler.noCheckout.maxConcurrent === "number"
        ? scheduler.noCheckout.maxConcurrent
        : undefined,
      archive,
    };
  } catch {
    return { worktree: { mode: "off" }, group: deps.group, archive: deps.archive };
  }
}

/**
 * Runs one dispatch and reports its summary to the Gateway so the Scheduler
 * tooltip can show it. The report is best effort: its failure never fails the run.
 */
export async function runAutomationDispatch(deps: DispatcherDeps): Promise<DispatcherResult> {
  const result = await runDispatch(deps);
  if (result.launched) {
    try {
      await deps.request("factory.scheduler.scan.report", {
        workspaceId: deps.workspaceId,
        launched: result.launched.slice(0, 200),
        failed: result.failed?.slice(0, 200).map((entry) => ({ id: entry.id.slice(0, 128), reason: entry.reason.slice(0, 500) })) ?? [],
        skipped: result.skipped?.slice(0, 200).map((entry) => ({ id: entry.id.slice(0, 128), reason: entry.reason.slice(0, 500) })) ?? [],
        ...(result.pending !== undefined ? { pending: result.pending } : {}),
        ...(result.availableSlots !== undefined ? { availableSlots: result.availableSlots } : {}),
        ...(result.tracked !== undefined ? { tracked: result.tracked } : {}),
        ...(result.confirmedTracked !== undefined ? { confirmedTracked: result.confirmedTracked } : {}),
        ...(result.unconfirmedTracked !== undefined ? { unconfirmedTracked: result.unconfirmedTracked } : {}),
        ...(result.staleTracked !== undefined ? { staleTracked: result.staleTracked } : {}),
        ...(result.reservations !== undefined ? { reservations: result.reservations } : {}),
        reconciliationFailures: result.reconciliationFailures?.slice(0, 200) ?? [],
        sharedSessionCollisions: result.sharedSessionCollisions?.slice(0, 200) ?? [],
        ...(result.snapshot ? { snapshot: result.snapshot } : {}),
      });
    } catch (error) {
      deps.log?.(`scheduler scan report failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return result;
}

async function runDispatch(deps: DispatcherDeps): Promise<DispatcherResult> {
  const now = deps.now ?? (() => Date.now());
  const statusPayload = await deps.request("factory.scheduler.status", { workspaceId: deps.workspaceId });
  const status = (isRecord(statusPayload) && isRecord(statusPayload.scheduler)
    ? statusPayload.scheduler
    : {}) as unknown as DispatcherStatus;
  if (status.workspaceId && status.workspaceId !== deps.workspaceId) {
    return { state: "skipped", reason: "captured scope belongs to another workspace" };
  }

  let persisted: unknown;
  try {
    persisted = JSON.parse(await readFile(deps.stateFile, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (persisted !== undefined && (!isRecord(persisted) || persisted.version !== AUTOMATION_STATE_VERSION)) {
    throw new Error("Unsupported scheduler dispatch state");
  }
  const state = readDispatcherState(persisted);
  const cleanupOnly = status.state !== "playing" && status.state !== "blocked";
  if (cleanupOnly && !state.pendingArchives?.length) {
    return { state: "skipped", reason: status.reason ?? status.state ?? "not playing", pending: status.pending ?? 0 };
  }

  const snapshot = await deps.request("factory.viewer.snapshot.read", { workspaceId: deps.workspaceId });
  const { cards, readyIds, readyError, snapshot: snapshotIdentity } = cardsFromSnapshot(snapshot);
  const links: SessionLinkIndex = await readLinkedSessions({
    request: (method, params) => deps.request(method, (params ?? {}) as Record<string, unknown>),
  } as SessionLinkClient);

  const tracked = new Map(state.tracked.map((ticket) => [ticket.id, ticket]));
  const reservations = new Map(
    liveReservations(state.reservations, now()).map((reservation) => [reservation.id, reservation]),
  );
  const pendingArchives = new Map(
    (state.pendingArchives ?? []).map((entry) => [entry.ticketId, entry]),
  );

  const client = {
    request: <T = unknown>(method: string, params?: unknown) =>
      deps.request(method, (params ?? {}) as Record<string, unknown>) as Promise<T>,
  };
  const settings = await readAutomationSettings(deps);
  const capacity = settings.capacity ?? status.capacity ?? 1;
  const result: PassResult = await runTicketDrivenPass({
    client,
    workspaceId: deps.workspaceId,
    capacity: cleanupOnly ? 0 : capacity,
    ...(settings.noCheckoutMaxConcurrent !== undefined
      ? { noCheckoutMaxConcurrent: settings.noCheckoutMaxConcurrent }
      : {}),
    ...(settings.group ? { group: settings.group } : {}),
    workspace: {
      policy: settings.worktree,
      sourceRoot: async () => {
        const payload = await deps.request("factory.viewer.worktrees.source", {
          workspaceId: deps.workspaceId,
        });
        const cwd = (payload as { cwd?: unknown }).cwd;
        if (typeof cwd !== "string" || !cwd) throw new Error("Managed worktree source repository unavailable");
        return cwd;
      },
      preflight: async (request) =>
        (await deps.request("factory.viewer.worktrees.preflight", {
          workspaceId: deps.workspaceId,
          ...request,
        })) as ManagedWorktreePreflightResult,
      inspect: async (path, branch, baseRef) => {
        const payload = await deps.request("factory.viewer.worktrees.inspect", {
          workspaceId: deps.workspaceId,
          worktree: path,
          ...(branch ? { branch } : {}),
          ...(baseRef ? { baseRef } : {}),
        });
        return payload as {
          readonly ok: boolean;
          readonly reason?: string;
          readonly detail?: string;
          readonly branch?: string;
          readonly currentBranch?: string;
          readonly dirty?: boolean;
          readonly ahead?: number;
        };
      },
    },
    boardFilter: status.boardFilter ?? "__all__",
    cards,
    tracked,
    reservations,
    token: AUTOMATION_TOKEN,
    now: now(),
    ...(cleanupOnly ? { readyIds: [] } : readyIds ? { readyIds } : {}),
    ...(readyError ? { readyError } : {}),
    links,
    reservationMs: RESERVATION_MS,
    archive: {
      ...(settings.archive ? { policy: settings.archive } : {}),
      log: deps.log,
    },
    pendingArchives,
    refreshLinks: async () => readLinkedSessions({
      request: (method, params) => deps.request(method, (params ?? {}) as Record<string, unknown>),
    }),
  });

  // The host phase dispatcher has accepted every launch before the pass reports
  // it. The automation persists only scheduler admission/receipt facts; it does
  // not reconstruct, send or independently confirm a prompt.
  const cardById = new Map(cards.map((card) => [card.id, card]));
  const retainedSessions = new Set(result.tracked.flatMap((entry) => entry.sessionKey ? [entry.sessionKey] : []));
  const pendingBySession = new Map((state.pendingLaunches ?? [])
    .filter((entry) => retainedSessions.has(entry.sessionKey) &&
      (entry.confirmedAt || (entry.acceptedAt && entry.promptHash === "host-phase-dispatch")))
    .map((entry) => [entry.sessionKey, entry]));
  const promptErrors: { ticketId: string; reason: string }[] = [];
  const confirmations: DispatcherConfirmation[] = [...pendingBySession.values()]
    .filter((entry) => !entry.confirmedAt)
    .map((entry) => ({
      id: entry.id,
      workspaceId: entry.workspaceId,
      ticketId: entry.ticketId,
      title: entry.title,
      ...(entry.reason ? { reason: entry.reason } : {}),
      sessionKey: entry.sessionKey,
      schedulerToken: entry.schedulerToken,
    }));
  for (const launch of cleanupOnly ? [] : result.launched) {
    if (!launch.sessionKey) continue;
    const card = cardById.get(launch.id);
    if (!card?.agentId) {
      promptErrors.push({ ticketId: launch.id, reason: "accepted launch could not be matched to the live ticket" });
      continue;
    }
    confirmations.push({
      id: `${deps.workspaceId}:${launch.id}:${launch.sessionKey}`,
      workspaceId: deps.workspaceId,
      ticketId: launch.id,
      title: card.title.slice(0, 240),
      ...(launch.reason ? { reason: launch.reason.slice(0, 320) } : {}),
      sessionKey: launch.sessionKey,
      schedulerToken: AUTOMATION_TOKEN,
    });
  }

  const next: DispatcherState = {
    version: 1,
    token: AUTOMATION_TOKEN,
    tracked: [...tracked.values()],
    reservations: [...reservations.values()],
    ...(pendingArchives.size ? { pendingArchives: [...pendingArchives.values()] } : {}),
    ...(pendingBySession.size ? { pendingLaunches: [...pendingBySession.values()].slice(-100) } : {}),
    updatedAt: new Date(now()).toISOString(),
  };
  await writeDispatcherState(deps.stateFile, next);
  if (result.state !== "error" && deps.deliverPrompts) {
    for (const confirmation of confirmations) {
      const pending: DispatcherPendingLaunch = {
        ...confirmation,
        agentId: cardById.get(confirmation.ticketId)!.agentId!,
        promptHash: "host-phase-dispatch",
        acceptedAt: new Date(now()).toISOString(),
      };
      try {
        await sendLaunchConfirmation(deps.request, pending);
        pendingBySession.set(pending.sessionKey, { ...pending, confirmedAt: new Date(now()).toISOString() });
      } catch (error) {
        pendingBySession.set(pending.sessionKey, pending);
        promptErrors.push({ ticketId: pending.ticketId, reason: `launch confirmation failed: ${String(error)}` });
      }
    }
    if (confirmations.length) {
      await writeDispatcherState(deps.stateFile, {
        ...next,
        pendingLaunches: [...pendingBySession.values()].slice(-100),
      });
    }
  }

  const availableSlots = freeSlots({
    capacity: result.effectiveCapacity,
    tracking: { keep: result.tracked },
    reservations: [...reservations.values()],
    now: now(),
    heldByOtherInstances: result.heldByOtherInstances,
  });
  const trackedCounts = trackedProjectionCounts(result.tracked);
  return {
    state: result.state === "error" ? "error" : "ok",
    reason: result.reason,
    pending: result.selected,
    availableSlots,
    launched: result.launched.map((entry) => entry.id),
    failed: result.failed.map((entry) => ({ id: entry.id, reason: entry.reason })),
    ...((result.skipped?.length || result.archiveSkips?.length) ? { skipped: [
      ...(result.skipped ?? []).map((entry) => ({ ...entry, reason: `eligibility: ${entry.reason}` })),
      ...(result.archiveSkips ?? []).map((entry) => ({ ...entry, reason: `archive: ${entry.reason}` })),
    ] } : {}),
    released: result.released,
    archived: result.archived,
    tracked: trackedInProgressCount(result.tracked),
    confirmedTracked: trackedCounts.confirmed,
    unconfirmedTracked: trackedCounts.unconfirmed,
    staleTracked: trackedCounts.stale,
    reservations: liveReservations([...reservations.values()], now()).length,
    heldByOtherInstances: result.heldByOtherInstances,
    ...(snapshotIdentity ? { snapshot: snapshotIdentity } : {}),
    ...(result.reconciliationFailures?.length
      ? { reconciliationFailures: result.reconciliationFailures }
      : {}),
    ...(result.missingConfirmed !== undefined ? { missingConfirmed: result.missingConfirmed } : {}),
    ...(result.pruned?.length ? { pruned: result.pruned.length } : { pruned: 0 }),
    ...(result.reconciliationUnreadable !== undefined
      ? { reconciliationUnreadable: result.reconciliationUnreadable }
      : {}),
    ...(result.sharedSessionCollisions?.length
      ? { sharedSessionCollisions: result.sharedSessionCollisions }
      : {}),
    ...(!deps.deliverPrompts && confirmations.length ? { confirmations } : {}),
    ...(promptErrors.length ? { promptErrors } : {}),
  };
}

async function writeDispatcherState(path: string, state: DispatcherState): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, JSON.stringify(state, null, 2) + "\n", "utf8");
  await rename(temporary, path);
}

async function sendLaunchConfirmation(request: DispatcherDeps["request"], pending: DispatcherPendingLaunch): Promise<void> {
  await request("factory.scheduler.launch.confirm", {
    id: pending.id,
    workspaceId: pending.workspaceId,
    ticketId: pending.ticketId,
    title: pending.title,
    ...(pending.reason ? { reason: pending.reason } : {}),
    sessionKey: pending.sessionKey,
    schedulerToken: pending.schedulerToken,
  });
}

export async function confirmAutomationLaunch(input: {
  readonly request: DispatcherDeps["request"];
  readonly stateFile: string;
  readonly sessionKey: string;
  /** Set only immediately after the corresponding sessions_send was accepted. */
  readonly promptAccepted: boolean;
  readonly now?: () => number;
}): Promise<{ readonly state: "ok"; readonly id: string; readonly duplicate: boolean }> {
  const persisted = readDispatcherState(JSON.parse(await readFile(input.stateFile, "utf8")));
  const pending = (persisted.pendingLaunches ?? []).find((entry) => entry.sessionKey === input.sessionKey);
  if (!pending) throw new Error("No deferred scheduler launch matches that session");
  if (pending.confirmedAt) return { state: "ok", id: pending.id, duplicate: true };
  if (!input.promptAccepted) {
    const history = await input.request("sessions.get", { key: pending.sessionKey });
    const messages = isRecord(history) && Array.isArray(history.messages) ? history.messages : [];
    if (!containsAcceptedPrompt(messages, pending.promptHash)) {
      throw new Error("The exact scheduler prompt has not been accepted for that session");
    }
  }
  await sendLaunchConfirmation(input.request, pending);
  const confirmedAt = new Date((input.now ?? Date.now)()).toISOString();
  const next: DispatcherState = {
    ...persisted,
    pendingLaunches: (persisted.pendingLaunches ?? []).map((entry) =>
      entry.sessionKey === pending.sessionKey ? { ...entry, confirmedAt } : entry,
    ),
    updatedAt: confirmedAt,
  };
  await writeDispatcherState(input.stateFile, next);
  return { state: "ok", id: pending.id, duplicate: false };
}

interface CliOptions {
  readonly workspaceId: string;
  readonly stateFile: string;
  readonly group?: string;
  readonly confirmSession?: string;
  readonly promptAccepted: boolean;
  readonly archive: { readonly enabled: boolean; readonly idleMs: number };
}

export function parseArguments(argv: readonly string[]): CliOptions {
  let workspaceId = "";
  let stateFile = (process.env.OPENCLAW_STATE_DIR ?? (process.env.HOME ?? "") + "/.openclaw/state") + "/factory-scheduler-automation.json";
  let group: string | undefined;
  let archiveEnabled = true;
  let archiveIdleMs = 60_000;
  let confirmSession: string | undefined;
  let promptAccepted = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const next = () => argv[++index] ?? "";
    if (arg === "--workspace") workspaceId = next();
    else if (arg === "--state") stateFile = next();
    else if (arg === "--group") group = next() || undefined;
    else if (arg === "--confirm-session") confirmSession = next() || undefined;
    else if (arg === "--prompt-accepted") promptAccepted = true;
    else if (arg === "--no-archive-on-departure") archiveEnabled = false;
    else if (arg === "--archive-idle-ms") {
      const value = Number(next());
      if (Number.isFinite(value) && value >= 0) archiveIdleMs = value;
    }
  }
  if (!workspaceId.trim()) throw new Error("--workspace is required");
  return {
    workspaceId: workspaceId.trim(),
    stateFile,
    ...(group ? { group } : {}),
    ...(confirmSession ? { confirmSession } : {}),
    promptAccepted,
    archive: { enabled: archiveEnabled, idleMs: archiveIdleMs },
  };
}

export function commandRequest(command = process.env.OPENCLAW_BIN ?? "openclaw") {
  const timeout = process.env.OPENCLAW_GATEWAY_TIMEOUT_MS ?? "120000";
  return async (method: string, params?: Record<string, unknown>): Promise<unknown> => {
    const result = spawnSync(
      command,
      ["gateway", "call", method, "--params", JSON.stringify(params ?? {}), "--json", "--timeout", timeout],
      { encoding: "utf8", maxBuffer: 4 * 1024 * 1024 },
    );
    const raw = (result.stdout ?? "").trim();
    if (result.error) throw result.error;
    if (result.status !== 0) {
      throw new Error(method + " failed: " + (result.stderr || raw || "no output").slice(0, 600));
    }
    try {
      return JSON.parse(raw);
    } catch {
      throw new Error(method + " returned non-JSON output: " + raw.slice(0, 300));
    }
  };
}

async function main(): Promise<void> {
  const options = parseArguments(process.argv.slice(2));
  const request = commandRequest();
  if (options.confirmSession) {
    const result = await confirmAutomationLaunch({
      request,
      stateFile: options.stateFile,
      sessionKey: options.confirmSession,
      promptAccepted: options.promptAccepted,
    });
    process.stdout.write(JSON.stringify(result) + "\n");
    return;
  }
  const result = await runAutomationDispatch({
    request,
    workspaceId: options.workspaceId,
    stateFile: options.stateFile,
    ...(options.group ? { group: options.group } : {}),
    archive: options.archive,
    deliverPrompts: true,
    log: (message) => console.error(message),
  });
  process.stdout.write(JSON.stringify(result) + "\n");
  if (result.state === "error") process.exitCode = 1;
}

if (process.argv[1]?.endsWith("dispatch.mjs")) {
  await main();
}
