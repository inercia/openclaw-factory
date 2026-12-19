import { isBusyPolicyRead } from "../delivery/delivery-policy.ts";
import { describeStoreTransport } from "../store/store-client.ts";
import type { SnapshotView } from "../store/snapshots.ts";
import {
  METHODS,
  ViewerFailure,
  assertAllowed,
  subscriberOf,
  assertKeys,
  optionalString,
  mapWriteFailure,
} from "./rpc.ts";
import type { ReadContext, WriteContext } from "./context.ts";
import { publicDeliveryPolicyState, type DeliveryState } from "./delivery-state.ts";

export function registerSnapshotAndBoardReads(context: ReadContext, delivery: DeliveryState): void {
  const { options, register, schemaVersion, authorizer, requireWorkspace } = context;
  const { repository, snapshots } = options;
  const { readPolicy } = delivery;

  register(METHODS.boards, async (params, caller) => {
    assertKeys(params, ["workspaceId"]);
    const workspaceId = await requireWorkspace(params, caller);
    const view = await snapshots.read(workspaceId, subscriberOf(caller));
    await assertAllowed(authorizer, caller, workspaceId);
    return boardSummary(schemaVersion, view);
  });

  register(METHODS.snapshot, async (params, caller) => {
    assertKeys(params, ["workspaceId", "boardKey"]);
    const workspaceId = await requireWorkspace(params, caller);
    const boardKey = optionalString(params, "boardKey");
    const view = await snapshots.read(workspaceId, subscriberOf(caller));
    await assertAllowed(authorizer, caller, workspaceId);
    const cachedDelivery = repository.peekDelivery<Awaited<ReturnType<typeof readPolicy>>>(
      workspaceId,
      "__store__",
      "config.delivery-policy",
    );
    const deliveryState = repository.peekDeliveryState(
      workspaceId,
      "__store__",
      "config.delivery-policy",
    );
    // The last known policy is served even when its TTL expired; only a real
    // miss (cold start) or a stale entry starts one coalesced revalidation.
    if (!deliveryState || deliveryState.stale) {
      void readPolicy(workspaceId).catch(() => undefined);
    }
    const delivery = cachedDelivery;
    const payload = snapshotPayload(
      schemaVersion,
      view,
      boardKey,
      delivery?.ok
        ? {
            ...publicDeliveryPolicyState(delivery.state),
            ...(deliveryState?.lastError ? { lastError: deliveryState.lastError } : {}),
          }
        : undefined,
      delivery?.ok ? undefined : {
        code: delivery && !isBusyPolicyRead(delivery) ? delivery.code : "BUSY",
        message: delivery && !isBusyPolicyRead(delivery)
          ? delivery.message
          : "The board is busy; retrying",
      },
    );
    const cache = repository.cacheStats().find((entry) => entry.workspaceId === workspaceId);
    const doltServer = options.readDoltServerState?.(workspaceId);
    const serveServer = options.readServeServerState?.(workspaceId);
    return {
      ...payload,
      repository: {
        ...(cache ? { cache } : {}),
        ...(options.readQueueDepth ? { queue: options.readQueueDepth() } : {}),
        ...(options.storeTransport
          ? { transport: describeStoreTransport(options.storeTransport()) }
          : {}),
        ...(doltServer ? { doltServer } : {}),
        ...(serveServer ? { serveServer } : {}),
      },
    };
  });
}

export function registerSnapshotRefresh(context: ReadContext): void {
  const { register, schemaVersion, authorizer, requireWorkspace, options } = context;
  const { snapshots } = options;

  register(METHODS.refresh, async (params, caller) => {
    assertKeys(params, ["workspaceId"]);
    await options.refreshDiscovery?.();
    const workspaceId = await requireWorkspace(params, caller);
    const view = await snapshots.refresh(workspaceId);
    await assertAllowed(authorizer, caller, workspaceId);
    return {
      schemaVersion,
      workspaceId,
      generation: view.generation,
      capturedAt: view.capturedAt,
      refreshedAt: view.refreshedAt,
      health: view.health,
      source: view.source,
      ageMs: view.ageMs,
    };
  });
}

export function registerBoardWrites(context: WriteContext): void {
  const {
    options,
    registerWrite,
    schemaVersion,
    authorizer,
    requireWritableWorkspace,
    settings,
    writer,
  } = context;
  const { snapshots } = options;

  registerWrite(METHODS.boardUpsert, async (params, caller) => {
    assertKeys(params, [
      "workspaceId",
      "id",
      "create",
      "name",
      "icon",
      "color",
      "clearAppearance",
    ]);
    const workspaceId = await requireWritableWorkspace(params, caller);
    if (typeof params.id !== "string" || !BOARD_KEY.test(params.id)) {
      throw new ViewerFailure("INVALID_REQUEST", "id must be a valid board key");
    }
    const key = params.id;
    const name = params.name;
    if (name !== undefined && typeof name !== "string") {
      throw new ViewerFailure("INVALID_REQUEST", "name must be a string");
    }
    for (const field of ["icon", "color"] as const) {
      if (params[field] !== undefined && typeof params[field] !== "string") {
        throw new ViewerFailure("INVALID_REQUEST", `${field} must be a string`);
      }
    }
    const clearRaw = params.clearAppearance;
    if (
      clearRaw !== undefined &&
      (!Array.isArray(clearRaw) || clearRaw.some((field) => field !== "icon" && field !== "color"))
    ) {
      throw new ViewerFailure("INVALID_REQUEST", "clearAppearance must contain icon or color");
    }
    const clearAppearance = (clearRaw ?? []) as ("icon" | "color")[];

    // Re-read immediately before the uniqueness decision; an older cached
    // snapshot may not contain a board another client just created.
    const view = await snapshots.refresh(workspaceId);
    await assertAllowed(authorizer, caller, workspaceId);
    const existing = view.boards.find((board) => board.key === key);
    if (params.create === true && existing) {
      throw new ViewerFailure(
        "CONFLICT",
        `Board key "${key}" is already used by "${existing.name}"`,
      );
    }

    if (!existing) {
      if (typeof name !== "string" || !name.trim()) {
        throw new ViewerFailure("INVALID_REQUEST", "name is required when creating a board");
      }
      const result = await writer.write(workspaceId, {
        kind: "boardCreate",
        key,
        title: name,
        ...(typeof params.icon === "string" ? { icon: params.icon } : {}),
        ...(typeof params.color === "string" ? { color: params.color } : {}),
      });
      if (!result.ok) mapWriteFailure(result.error);
    } else {
      if (
        name === undefined &&
        params.icon === undefined &&
        params.color === undefined &&
        clearAppearance.length === 0
      ) {
        throw new ViewerFailure("INVALID_REQUEST", "Board update is empty");
      }
      const icon = clearAppearance.includes("icon")
        ? undefined
        : typeof params.icon === "string"
          ? params.icon
          : existing.icon;
      const color = clearAppearance.includes("color")
        ? undefined
        : typeof params.color === "string"
          ? params.color
          : existing.color;
      const result = await writer.write(workspaceId, {
        kind: "boardUpdate",
        id: existing.epicId,
        key: existing.key,
        marker: existing.markerNamespace,
        ...(typeof name === "string" ? { title: name } : {}),
        ...(icon ? { icon } : {}),
        ...(color ? { color } : {}),
      });
      if (!result.ok) mapWriteFailure(result.error);
    }
    await assertAllowed(authorizer, caller, workspaceId);
    snapshots.invalidate(workspaceId);
    const boardView = await snapshots.refresh(workspaceId);
    await assertAllowed(authorizer, caller, workspaceId);
    const saved = boardView.boards.find((board) => board.key === key);
    if (!saved) {
      throw new ViewerFailure("UNAVAILABLE", "The saved board could not be read back");
    }
    return { schemaVersion, workspaceId, board: publicBoardMetadata(saved) };
  });

  registerWrite(METHODS.boardDelete, async (params, caller) => {
    assertKeys(params, ["workspaceId", "id"]);
    if (!settings.allowDelete) {
      throw new ViewerFailure("FORBIDDEN", "Delete is disabled for this plugin");
    }
    const workspaceId = await requireWritableWorkspace(params, caller);
    if (typeof params.id !== "string" || !BOARD_KEY.test(params.id)) {
      throw new ViewerFailure("INVALID_REQUEST", "id must be a valid board key");
    }
    const view = await snapshots.refresh(workspaceId);
    await assertAllowed(authorizer, caller, workspaceId);
    const board = view.boards.find((candidate) => candidate.key === params.id);
    if (!board) throw new ViewerFailure("NOT_FOUND", "Board not found");
    if (board.issues.length > 0) {
      throw new ViewerFailure(
        "CONFLICT",
        `Board "${board.name}" still has ${board.issues.length} member${board.issues.length === 1 ? "" : "s"}; move them to another board or unfile them before deleting it`,
      );
    }
    const result = await writer.write(workspaceId, { kind: "boardDelete", id: board.epicId });
    if (!result.ok) mapWriteFailure(result.error);
    await assertAllowed(authorizer, caller, workspaceId);
    snapshots.invalidate(workspaceId);
    return { schemaVersion, workspaceId, deleted: true };
  });
}

function boardSummary(schemaVersion: number, view: SnapshotView) {
  return {
    schemaVersion,
    workspaceId: view.workspaceId,
    ...(view.projectId ? { projectId: view.projectId } : {}),
    ...(view.schemaVersion !== undefined ? { storeSchemaVersion: view.schemaVersion } : {}),
    ...(view.doltMode ? { doltMode: view.doltMode } : {}),
    ...(view.counts ? { counts: view.counts } : {}),
    generation: view.generation,
    capturedAt: view.capturedAt,
    refreshedAt: view.refreshedAt,
    health: view.health,
    source: view.source,
    ageMs: view.ageMs,
    boards: view.boards.map((board) => ({
      key: board.key,
      epicId: board.epicId,
      name: board.name,
      ...(board.icon ? { icon: board.icon } : {}),
      ...(board.color ? { color: board.color } : {}),
      createdAt: board.createdAt,
      updatedAt: board.updatedAt,
      columns: board.columns.map((column) => ({
        status: column.status,
        count: column.issues.length,
      })),
    })),
  };
}

/** Only authorized rows leave this function; no paths, stderr or raw metadata. */
function snapshotPayload(
  schemaVersion: number,
  view: SnapshotView,
  boardKey?: string,
  delivery?: ReturnType<typeof publicDeliveryPolicyState>,
  deliveryError?: { readonly code: string; readonly message: string },
) {
  const boards = boardKey
    ? view.boards.filter((board) => board.key === boardKey).map(publicBoard)
    : view.boards.map(publicBoard);
  return {
    schemaVersion,
    workspaceId: view.workspaceId,
    ...(view.projectId ? { projectId: view.projectId } : {}),
    ...(view.schemaVersion !== undefined ? { storeSchemaVersion: view.schemaVersion } : {}),
    ...(view.doltMode ? { doltMode: view.doltMode } : {}),
    ...(view.counts ? { counts: view.counts } : {}),
    generation: view.generation,
    capturedAt: view.capturedAt,
    refreshedAt: view.refreshedAt,
    health: view.health,
    source: view.source,
    ageMs: view.ageMs,
    boards,
    unfiled: view.unfiled.map(publicRow),
    diagnostics: view.diagnostics,
    ...(delivery ? { delivery } : {}),
    ...(deliveryError ? { deliveryError } : {}),
    ...(view.readyIds ? { readyIds: [...view.readyIds] } : {}),
    ...(view.readyExplanations
      ? { readyExplanations: view.readyExplanations.map((entry) => ({
          ...entry,
          ...(entry.blockers ? { blockers: entry.blockers.map((blocker) => ({ ...blocker })) } : {}),
        })) }
      : {}),
    ...(view.readyError ? { readyError: view.readyError } : {}),
    ...(view.lastError ? { lastError: view.lastError } : {}),
  };
}

function publicBoard(board: SnapshotView["boards"][number]) {
  return {
    key: board.key,
    epicId: board.epicId,
    name: board.name,
    ...(board.icon ? { icon: board.icon } : {}),
    ...(board.color ? { color: board.color } : {}),
    createdAt: board.createdAt,
    updatedAt: board.updatedAt,
    columns: board.columns.map((column) => ({
      status: column.status,
      issues: column.issues.map(publicRow),
    })),
  };
}

function publicBoardMetadata(board: SnapshotView["boards"][number]) {
  return {
    id: board.key,
    kind: "cards" as const,
    name: board.name,
    ...(board.icon ? { icon: board.icon } : {}),
    ...(board.color ? { color: board.color } : {}),
    createdAt: Date.parse(board.createdAt) || 0,
    updatedAt: Date.parse(board.updatedAt) || 0,
  };
}

export function publicRow(issue: SnapshotView["unfiled"][number]) {
  return {
    id: issue.id,
    title: issue.title,
    issueType: issue.issueType,
    status: issue.status,
    priority: issue.priority,
    labels: [...issue.labels],
    ...(issue.assignee ? { assignee: issue.assignee } : {}),
    ...(issue.parentId ? { parentId: issue.parentId } : {}),
    ...(issue.workdir ? { workdir: issue.workdir } : {}),
    ...(issue.repository ? { repository: issue.repository } : {}),
    ...(issue.worktree ? { worktree: issue.worktree } : {}),
    ...(issue.worktreeBranch ? { worktreeBranch: issue.worktreeBranch } : {}),
    ...(issue.worktreeMode ? { worktreeMode: issue.worktreeMode } : {}),
    ...(issue.integrationChoice ? { integrationChoice: issue.integrationChoice } : {}),
    ...(issue.integrationChoiceError ? { integrationChoiceError: issue.integrationChoiceError } : {}),
    ...(issue.requireVerification !== undefined ? { requireVerification: issue.requireVerification } : {}),
    ...(issue.requireIntegration !== undefined ? { requireIntegration: issue.requireIntegration } : {}),
    ...(issue.requirementError ? { requirementError: issue.requirementError } : {}),
    ...(issue.worktreeBaseRef ? { worktreeBaseRef: issue.worktreeBaseRef } : {}),
    ...(issue.worktreeName ? { worktreeName: issue.worktreeName } : {}),
    ...(issue.manualOnly === true ? { manualOnly: true } : {}),
    ...(issue.schedulerToken ? { schedulerToken: issue.schedulerToken } : {}),
    ...(issue.delivery ? { delivery: issue.delivery } : {}),
    ...(issue.dependencies?.length ? { dependencies: issue.dependencies.map((edge) => ({ ...edge })) } : {}),
    dependencyCount: issue.dependencyCount,
    dependentCount: issue.dependentCount,
    commentCount: issue.commentCount,
    createdAt: issue.createdAt,
    updatedAt: issue.updatedAt,
  };
}

const BOARD_KEY = /^[a-z0-9][a-z0-9._-]{0,79}$/;
