import { WritesNotEnabledError, detachedCard, toCard } from "../adapter.ts";
import { fetchTicketRow } from "../body.ts";
import { resolvePrompts } from "../prompt-settings.ts";
import { normalizeSessionWorkspacePolicy } from "../session-workspace.ts";
import type { ViewerSnapshot, ViewerStoreDisplay, ViewerWorkspace } from "../types.ts";
import type { DeliverySetupState } from "../../../../src/shared/delivery-setup.ts";
import { PROMPT_TEMPLATE_KEYS, type PromptTemplateKey } from "../../../../src/shared/dashboard-prompt-keys.ts";
import {
  ALL_STORES_WORKSPACE_ID,
  isAllStoresWorkspace,
  qualifyStoreId,
  reconcileStoreSelection,
  resolveStoreId,
} from "../../store-identity.ts";

import type {
  SnapshotTransportOptions,
  SnapshotTransport,
  WriteCapability,
  FactorySnapshotChangeEvent,
} from "./types.ts";
import { normalizeWorkspaces } from "./helpers.ts";
import { createRpcClient } from "./rpc-client.ts";

export function createSnapshotCoordinator(options: SnapshotTransportOptions) {
  const ttl = options.ttlMs ?? 15_000;
  const now = options.now ?? (() => Date.now());
  const aggregateTimeoutMs = options.aggregateTimeoutMs ?? 5_000;
  const deliveryConcurrency = Math.max(1, Math.floor(options.deliveryConcurrency ?? 2));
  const deliveryQueueLimit = Math.max(1, Math.floor(options.deliveryQueueLimit ?? 16));
  let workspace: string | undefined;
  let workspaceList: readonly ViewerWorkspace[] | undefined;
  let capability: WriteCapability | undefined;
  let workspaceLookup: Promise<readonly ViewerWorkspace[]> | undefined;
  let cached: { snapshot: ViewerSnapshot; at: number } | undefined;
  // A store switch (ob-gqo.4) and a write (ob-3i5.78) both invalidate reads
  // that started earlier: the epoch prevents a pre-write answer from becoming
  // the view, the selection prevents another store's answer from doing so.
  let selection = 0;
  let inflight: { selection: number; epoch: number; promise: Promise<ViewerSnapshot> } | undefined;
  let cacheEpoch = 0;
  let readSequence = 0;
  let activeDeliveryReads = 0;
  const deliveryWaiters: Array<() => void> = [];
  const deliveryRequests = new Map<string, {
    promise: Promise<unknown>;
    at: number;
    settled?: "success" | "failure";
  }>();
  const DELIVERY_REQUEST_WINDOW_MS = 1_000;
  const deliveryGenerations = new Map<string, number>();
  const snapshotGenerations = new Map<string, number>();
  const snapshotChangeListeners = new Set<(change?: FactorySnapshotChangeEvent) => void>();
  let stopSnapshotEvent: (() => void) | undefined;
  let stopConnectionEvent: (() => void) | undefined;
  let pushRefresh: Promise<void> | undefined;
  let pushRefreshAgain = false;
  let pendingPushChange: FactorySnapshotChangeEvent | undefined;
  let lastConnected = options.events?.connected() ?? true;
  const observeDeliveryGeneration = (workspaceId: string, generation: number) => {
    if (deliveryGenerations.get(workspaceId) === generation) return;
    deliveryGenerations.set(workspaceId, generation);
    for (const key of deliveryRequests.keys()) {
      if (key.startsWith(`${workspaceId}\u0000`)) deliveryRequests.delete(key);
    }
  };

  const acquireDelivery = async (): Promise<void> => {
    if (activeDeliveryReads < deliveryConcurrency) {
      activeDeliveryReads += 1;
      return;
    }
    if (deliveryWaiters.length >= deliveryQueueLimit) {
      throw Object.assign(new Error("The board is busy; retrying"), { code: "BUSY" });
    }
    await new Promise<void>((resolve) => deliveryWaiters.push(resolve));
  };

  const releaseDelivery = () => {
    const next = deliveryWaiters.shift();
    if (next) next();
    else activeDeliveryReads -= 1;
  };

  const deliveryRead = <T>(key: string, load: () => Promise<T>): Promise<T> => {
    const existing = deliveryRequests.get(key);
    if (existing && (existing.settled !== "failure" || now() - existing.at < DELIVERY_REQUEST_WINDOW_MS)) {
      return existing.promise as Promise<T>;
    }
    const entry: typeof deliveryRequests extends Map<string, infer Entry> ? Entry : never = {
      promise: Promise.resolve(undefined),
      at: now(),
    };
    entry.promise = (async () => {
      await acquireDelivery();
      try {
        const value = await load();
        entry.settled = "success";
        return value;
      } catch (error) {
        entry.at = now();
        entry.settled = "failure";
        throw error;
      } finally {
        releaseDelivery();
      }
    })();
    deliveryRequests.set(key, entry);
    return entry.promise as Promise<T>;
  };

  /**
   * Drops the cached snapshot and detaches any read still in flight. The
   * detached read is not cancelled; it is only prevented from caching the
   * store as it was before the write that invalidated it.
   */
  const forgetSnapshot = () => {
    cacheEpoch += 1;
    cached = undefined;
    inflight = undefined;
    deliveryRequests.clear();
  };

  const call = createRpcClient(options.call, forgetSnapshot);

  /**
   * Reads the store list once and derives the capability payload from it. This
   * is also the only place the transport learns which stores exist; it never
   * assumes the first one on behalf of a caller.
   */
  const loadWorkspaces = async (
    refresh = false,
  ): Promise<readonly ViewerWorkspace[]> => {
    if (refresh) {
      workspaceList = undefined;
      workspaceLookup = undefined;
      capability = undefined;
    }
    if (workspaceList) return workspaceList;
    workspaceLookup ??= options
      .call("factory.viewer.workspaces.list", {})
      .then((payload) => {
        const record = payload as {
          workspaces?: readonly ViewerWorkspace[];
          writes?: { enabled?: unknown; allowDelete?: unknown; create?: unknown; repairAssignees?: unknown };
          sessions?: { group?: unknown; openAfterStart?: unknown; worktree?: unknown };
          scheduler?: { enabled?: unknown; capacity?: unknown; pollIntervalMs?: unknown };
          snapshot?: { pollIntervalMs?: unknown };
          prompts?: Partial<Record<PromptTemplateKey, unknown>> & { actions?: unknown };
          columns?: { hidePinnedAndHookedWhenEmpty?: unknown; autoCollapseEmpty?: unknown };
          delivery?: { requestReview?: unknown; reviewDecision?: unknown; reviewAgent?: unknown; integration?: unknown; evidence?: unknown };
          bootstrap?: { available?: unknown };
          discovery?: { candidates?: unknown };
        };
        capability = {
          enabled: record?.writes?.enabled === true,
          allowDelete: record?.writes?.allowDelete === true,
          create: record?.writes?.create === true,
          repairAssignees: record?.writes?.enabled === true && record?.writes?.repairAssignees === true,
          bootstrap: { available: record?.bootstrap?.available === true },
          sessions: {
            ...(typeof record?.sessions?.group === "string" && record.sessions.group.trim()
              ? { group: record.sessions.group.trim() }
              : {}),
            openAfterStart: record?.sessions?.openAfterStart !== false,
            worktree: normalizeSessionWorkspacePolicy(record?.sessions?.worktree),
          },
          scheduler: {
            enabled: record?.scheduler?.enabled === true,
            capacity:
              typeof record?.scheduler?.capacity === "number" ? record.scheduler.capacity : 2,
            pollIntervalMs:
              typeof record?.scheduler?.pollIntervalMs === "number"
                ? record.scheduler.pollIntervalMs
                : 30_000,
          },
          snapshotPollIntervalMs:
            typeof record?.snapshot?.pollIntervalMs === "number"
              ? record.snapshot.pollIntervalMs
              : 30_000,
          prompts: {
            ...Object.fromEntries(
              PROMPT_TEMPLATE_KEYS.flatMap((key) =>
                typeof record?.prompts?.[key] === "string"
                  ? [[key, record.prompts[key]]]
                  : [],
              ),
            ) as Partial<Record<PromptTemplateKey, string>>,
            ...(Array.isArray(record?.prompts?.actions) ? { actions: record.prompts.actions } : {}),
          },
          columns: {
            hidePinnedAndHookedWhenEmpty:
              record?.columns?.hidePinnedAndHookedWhenEmpty !== false,
            autoCollapseEmpty: record?.columns?.autoCollapseEmpty === true,
          },
          delivery: {
            requestReview: record?.delivery?.requestReview === true,
            reviewDecision: record?.delivery?.reviewDecision === true,
            reviewAgent: record?.delivery?.reviewAgent === true,
            integration: record?.delivery?.integration === true,
            evidence: record?.delivery?.evidence === true,
          },
          ...(Array.isArray(record?.discovery?.candidates)
            ? { discoveryCandidates: record.discovery.candidates as WriteCapability["discoveryCandidates"] }
            : {}),
        };
        const list = normalizeWorkspaces(record?.workspaces);
        const nextWorkspace = reconcileStoreSelection(workspace, list);
        if (nextWorkspace !== workspace) {
          const invalidatesActiveRead = workspace !== undefined;
          workspace = nextWorkspace;
          if (invalidatesActiveRead) {
            selection += 1;
            forgetSnapshot();
          }
        }
        workspaceList = list;
        return list;
      })
      .finally(() => {
        workspaceLookup = undefined;
      });
    return workspaceLookup;
  };

  /**
   * The store every RPC is scoped to. A single configured store is unambiguous
   * and keeps working as before; with several, the caller must choose, so no
   * request is ever issued against a store the page is not showing (ob-gqo.4).
   */
  const resolveWorkspace = async (): Promise<string> => {
    if (workspace) return workspace;
    const list = await loadWorkspaces();
    if (!list.length) {
      throw Object.assign(new Error("No Factory workspace is configured"), {
        code: "NO_WORKSPACE",
      });
    }
    if (list.length === 1) {
      workspace = list[0]!.id;
      return workspace;
    }
    throw Object.assign(
      new Error("Select a store before reading or changing it"),
      { code: "WORKSPACE_UNSET" },
    );
  };

  /**
   * Creation may name a destination different from the store currently shown.
   * Refresh the authoritative list first so a removed or newly ambiguous choice
   * cannot silently fall back to another workspace.
   */
  const resolveCreateWorkspace = async (requested: unknown): Promise<string> => {
    const stores = await loadWorkspaces(true);
    const requestedId = typeof requested === "string" ? requested.trim() : "";
    if (isAllStoresWorkspace(requestedId)) {
      throw Object.assign(new Error("Choose one destination store for a new ticket"), {
        code: "ALL_STORES",
      });
    }
    if (requestedId) {
      if (!stores.some((store) => store.id === requestedId)) {
        throw Object.assign(new Error(`Unknown or inaccessible destination store: ${requestedId}`), {
          code: "UNKNOWN_WORKSPACE",
        });
      }
      return requestedId;
    }
    if (stores.length === 1) return stores[0]!.id;
    if (
      workspace &&
      !isAllStoresWorkspace(workspace) &&
      stores.some((store) => store.id === workspace)
    ) {
      return workspace;
    }
    throw Object.assign(new Error("Choose one destination store for a new ticket"), {
      code: "WORKSPACE_UNSET",
    });
  };

  const aggregateWorkspaceIds = (): Promise<readonly ViewerWorkspace[]> => loadWorkspaces();

  /**
   * Effective prompts for one dashboard. The store override travels in the
   * workspace entry; without one the plugin layer and its defaults stay in
   * force, so a prompt sent here matches what the Prompts section shows.
   */
  const promptsForWorkspace = async (workspaceId: string) => {
    const capability = await capabilitiesOf();
    const workspace = (await loadWorkspaces()).find((entry) => entry.id === workspaceId);
    return resolvePrompts(capability.prompts, workspace?.dashboard);
  };

  const qualifySnapshot = (workspaceId: string, source: ViewerSnapshot): ViewerSnapshot => {
    const qualify = (id: string) => qualifyStoreId(workspaceId, id);
    return {
      ...source,
      boards: source.boards.map((board) => ({
        ...board,
        key: qualify(board.key),
        epicId: qualify(board.epicId),
        columns: board.columns.map((column) => ({
          ...column,
          issues: column.issues.map((issue) => ({
            ...issue,
            workspaceId,
            id: qualify(issue.id),
            ...(issue.parentId ? { parentId: qualify(issue.parentId) } : {}),
          })),
        })),
      })),
      unfiled: source.unfiled.map((issue) => ({
        ...issue,
        workspaceId,
        id: qualify(issue.id),
        ...(issue.parentId ? { parentId: qualify(issue.parentId) } : {}),
      })),
      ...(source.readyIds ? { readyIds: source.readyIds.map(qualify) } : {}),
      ...(source.readyExplanations ? {
        readyExplanations: source.readyExplanations.map((entry) => ({
          ...entry,
          issueId: qualify(entry.issueId),
          ...(entry.blockers ? {
            blockers: entry.blockers.map((blocker) => ({ ...blocker, id: qualify(blocker.id) })),
          } : {}),
        })),
      } : {}),
    };
  };

  const bounded = <T>(workspaceId: string, promise: Promise<T>): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<T>((_, reject) => {
      timer = setTimeout(
        () => reject(Object.assign(new Error(`Store ${workspaceId} timed out`), { code: "TIMEOUT" })),
        aggregateTimeoutMs,
      );
    });
    return Promise.race([promise, timeout]).finally(() => {
      if (timer) clearTimeout(timer);
    });
  };

  const aggregateSnapshot = async (force: boolean): Promise<ViewerSnapshot> => {
    const stores = await aggregateWorkspaceIds();
    const settled = await Promise.allSettled(
      stores.map(async (store) => {
        if (force) {
          await bounded(store.id, call("factory.viewer.snapshot.refresh", { workspaceId: store.id }));
        }
        const view = (await bounded(
          store.id,
          call("factory.viewer.snapshot.read", { workspaceId: store.id }),
        )) as ViewerSnapshot;
        return { store, view: qualifySnapshot(store.id, view) };
      }),
    );
    const succeeded = settled.filter(
      (entry): entry is PromiseFulfilledResult<{ store: ViewerWorkspace; view: ViewerSnapshot }> =>
        entry.status === "fulfilled",
    );
    const errors: { code: string; message: string }[] = [];
    const diagnostics: string[] = [];
    settled.forEach((entry, index) => {
      const store = stores[index]!;
      if (entry.status === "fulfilled") {
        observeDeliveryGeneration(entry.value.store.id, entry.value.view.generation);
        snapshotGenerations.set(entry.value.store.id, entry.value.view.generation);
        for (const diagnostic of entry.value.view.diagnostics) {
          diagnostics.push(`${store.id}: ${diagnostic}`);
        }
        if (entry.value.view.lastError) {
          errors.push({
            code: entry.value.view.lastError.code,
            message: `${store.id}: ${entry.value.view.lastError.message}`,
          });
        }
        return;
      }
      const reason = entry.reason as { code?: unknown; message?: unknown };
      const code = typeof reason?.code === "string" ? reason.code : "STORE_UNAVAILABLE";
      const message = typeof reason?.message === "string" && reason.message.trim()
        ? reason.message
        : "The store could not be read";
      errors.push({ code, message: `${store.id}: ${message}` });
      diagnostics.push(`${store.id}: ${message}`);
    });
    const capturedAt = succeeded.reduce<string | undefined>(
      (latest, entry) =>
        !latest || entry.value.view.capturedAt > latest ? entry.value.view.capturedAt : latest,
      undefined,
    ) ?? new Date(now()).toISOString();
    const refreshedAt = succeeded.reduce<string | undefined>(
      (latest, entry) =>
        !latest || entry.value.view.refreshedAt > latest ? entry.value.view.refreshedAt : latest,
      undefined,
    ) ?? capturedAt;
    const readinessComplete = succeeded.length === stores.length && succeeded.every(
      (entry) =>
        entry.value.view.health === "ok" &&
        entry.value.view.readyIds !== undefined,
    );
    const readyIds = readinessComplete
      ? succeeded.flatMap((entry) => entry.value.view.readyIds ?? [])
      : undefined;
    const readyExplanations = readinessComplete
      ? succeeded.flatMap((entry) => entry.value.view.readyExplanations ?? [])
      : undefined;
    const health: ViewerSnapshot["health"] = succeeded.length === stores.length
      ? succeeded.every((entry) => entry.value.view.health === "ok") ? "ok" : "stale"
      : succeeded.length ? "stale" : "error";
    const source = succeeded.some((entry) => entry.value.view.source === "cache")
      ? "cache" as const
      : "live" as const;
    const ageMs = succeeded.reduce(
      (max, entry) => Math.max(max, entry.value.view.ageMs ?? 0),
      0,
    );
    const partialError = errors.map((error) => error.message).join("; ");
    return {
      schemaVersion: 1,
      workspaceId: ALL_STORES_WORKSPACE_ID,
      generation: 0,
      capturedAt,
      refreshedAt,
      health,
      source,
      ageMs,
      boards: succeeded.flatMap((entry) => entry.value.view.boards),
      unfiled: succeeded.flatMap((entry) => entry.value.view.unfiled),
      diagnostics,
      ...(readyIds ? { readyIds } : {}),
      ...(readyExplanations ? { readyExplanations } : {}),
      ...(!readyIds ? {
        readyError: {
          code: "PARTIAL_SNAPSHOT",
          message: "Scheduler readiness is unavailable for all stores",
        },
      } : {}),
      ...(partialError ? {
        partialError,
        lastError: { code: "PARTIAL_SNAPSHOT", message: partialError },
      } : {}),
    };
  };

  const snapshot = async (force = false): Promise<ViewerSnapshot> => {
    if (!force && cached && now() - cached.at < ttl) return cached.snapshot;
    if (!force && inflight?.selection === selection) return inflight.promise;
    const epoch = cacheEpoch;
    const read = ++readSequence;
    const startedFor = selection;
    // Assign the promise before awaiting anything, so concurrent callers share it.
    const pending = (async () => {
      const id = await resolveWorkspace();
      const next = isAllStoresWorkspace(id)
        ? await aggregateSnapshot(force)
        : (await call("factory.viewer.snapshot.read", { workspaceId: id })) as ViewerSnapshot;
      // A published store generation is the client's invalidation signal for
      // settled delivery reads. Card presentation updates alone never clear it.
      if (!isAllStoresWorkspace(id)) observeDeliveryGeneration(id, next.generation);
      if (!isAllStoresWorkspace(id)) snapshotGenerations.set(id, next.generation);
      // A write that landed meanwhile, a newer read, or a store switch owns the
      // cache: this answer predates it and must not become the active view.
      if (epoch === cacheEpoch && read === readSequence && startedFor === selection) {
        cached = { snapshot: next, at: now() };
      }
      return next;
    })().finally(() => {
      if (inflight?.promise === pending) {
        inflight = undefined;
      }
    });
    inflight = { selection: startedFor, epoch, promise: pending };
    return pending;
  };

  const normalizeSnapshotChange = (payload: unknown): FactorySnapshotChangeEvent | undefined => {
    if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return undefined;
    const record = payload as Record<string, unknown>;
    if (
      typeof record.workspaceId !== "string" || !record.workspaceId ||
      typeof record.generation !== "number" || !Number.isSafeInteger(record.generation) ||
      record.generation <= 0 || typeof record.capturedAt !== "string" || !record.capturedAt
    ) return undefined;
    return {
      workspaceId: record.workspaceId,
      generation: record.generation,
      capturedAt: record.capturedAt,
    };
  };

  const notifySnapshotChangeListeners = (change?: FactorySnapshotChangeEvent) => {
    for (const listener of snapshotChangeListeners) {
      try {
        listener(change);
      } catch {
        // Presentation is advisory; one failing page must not block other mounts.
      }
    }
  };

  const refreshAfterSnapshotChange = (change?: FactorySnapshotChangeEvent): Promise<void> => {
    if (pushRefresh) {
      pushRefreshAgain = true;
      pendingPushChange = change ?? pendingPushChange;
      return pushRefresh;
    }
    pendingPushChange = change;
    pushRefresh = (async () => {
      do {
        pushRefreshAgain = false;
        const accepted = pendingPushChange;
        pendingPushChange = undefined;
        try {
          await snapshot(true);
          notifySnapshotChangeListeners(accepted);
        } catch {
          // The regular poll remains the safety net for transient push reads.
        }
      } while (pushRefreshAgain);
    })().finally(() => {
      pushRefresh = undefined;
      pendingPushChange = undefined;
      pushRefreshAgain = false;
    });
    return pushRefresh;
  };

  const handleSnapshotEvent = async (payload: unknown): Promise<void> => {
    if (!snapshotChangeListeners.size) return;
    const change = normalizeSnapshotChange(payload);
    if (!change) return;
    const selected = await resolveWorkspace().catch(() => undefined);
    if (!selected || (!isAllStoresWorkspace(selected) && selected !== change.workspaceId)) return;
    const previous = snapshotGenerations.get(change.workspaceId) ?? 0;
    if (change.generation <= previous) return;
    snapshotGenerations.set(change.workspaceId, change.generation);
    await refreshAfterSnapshotChange(change);
  };

  const detachSnapshotSource = () => {
    if (snapshotChangeListeners.size) return;
    stopSnapshotEvent?.();
    stopConnectionEvent?.();
    stopSnapshotEvent = undefined;
    stopConnectionEvent = undefined;
  };

  const capabilitiesOf = async (): Promise<WriteCapability> => {
    // Capability does not require a chosen store: the page reads it before it
    // can offer the switcher.
    if (!capability) await loadWorkspaces();
    const base =
      capability ?? {
        enabled: false,
        allowDelete: false,
        create: false,
        snapshotPollIntervalMs: 30_000,
        columns: { hidePinnedAndHookedWhenEmpty: true, autoCollapseEmpty: false },
      };
    const selected = workspace
      ? workspaceList?.find((entry) => entry.id === workspace)
      : workspaceList?.length === 1
        ? workspaceList[0]
        : undefined;
    return selected?.columns
      ? {
          ...base,
          columns: {
            hidePinnedAndHookedWhenEmpty: selected.columns.hideEmpty,
            autoCollapseEmpty: selected.columns.autoCollapseEmpty,
          },
        }
      : base;
  };

  const createToken = (): string =>
    (globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random()}`).replace(/[^A-Za-z0-9-]/g, "").slice(0, 64);

  const requireId = (value: unknown): string => {
    if (typeof value !== "string" || !value) {
      throw Object.assign(new Error("issueId is required"), { code: "INVALID_REQUEST" });
    }
    return value;
  };

  const findRow = (snap: ViewerSnapshot, issueId: string) => {
    for (const board of snap.boards) {
      for (const column of board.columns) {
        for (const issue of column.issues) {
          if (issue.id === issueId) return { row: issue, boardKey: board.key };
        }
      }
    }
    const unfiled = snap.unfiled.find((issue) => issue.id === issueId);
    return unfiled ? { row: unfiled, boardKey: undefined } : undefined;
  };

  const issueTarget = async (id: string) => {
    const selected = await resolveWorkspace();
    if (!isAllStoresWorkspace(selected)) return { workspaceId: selected, issueId: id };
    const resolved = resolveStoreId(id, await aggregateWorkspaceIds());
    if (!resolved) {
      throw Object.assign(new Error(`Unknown qualified issue id: ${id}`), {
        code: "INVALID_ISSUE_ID",
      });
    }
    return { workspaceId: resolved.workspaceId, issueId: resolved.localId };
  };

  const localBoardKey = (workspaceId: string, boardKey: string | undefined) => {
    if (!boardKey || !isAllStoresWorkspace(workspace)) return boardKey;
    const prefix = `${workspaceId}/`;
    return boardKey.startsWith(prefix) ? boardKey.slice(prefix.length) : boardKey;
  };

  const qualifyIssuePayload = (payload: unknown, workspaceId: string): unknown => {
    if (!isAllStoresWorkspace(workspace) || typeof payload !== "object" || payload === null) {
      return payload;
    }
    const record = payload as Record<string, unknown>;
    if (typeof record.issue !== "object" || record.issue === null) return payload;
    const issue = record.issue as Record<string, unknown>;
    const qualify = (id: unknown) =>
      typeof id === "string" ? qualifyStoreId(workspaceId, id) : id;
    return {
      ...record,
      workspaceId: ALL_STORES_WORKSPACE_ID,
      issue: {
        ...issue,
        id: qualify(issue.id),
        ...(typeof issue.parentId === "string" ? { parentId: qualify(issue.parentId) } : {}),
        ...(Array.isArray(issue.related)
          ? {
              related: issue.related.map((entry) =>
                typeof entry === "object" && entry !== null
                  ? { ...(entry as Record<string, unknown>), id: qualify((entry as Record<string, unknown>).id) }
                  : entry,
              ),
            }
          : {}),
      },
    };
  };

  const labelsOf = async (issueId: string): Promise<readonly string[] | undefined> => {
    const found = findRow(await snapshot(), issueId);
    if (!found) throw Object.assign(new Error("Unknown issue"), { code: "NOT_FOUND" });
    return found.row.labels;
  };

  /**
   * The ticket as the store has it now (ob-3i5.48). A cached snapshot can be older
   * than an assignment made elsewhere, so the guard and the card a write hands
   * back both come from a direct read instead.
   */
  const liveRowOf = async (workspaceId: string, issueId: string) => {
    // The transport speaks the gateway's method names; the read alias is ours.
    const payload = await call("factory.viewer.issues.read", { workspaceId, issueId });
    return fetchTicketRow({ request: async () => payload }, issueId);
  };

  const liveCardOf = async (id: string) => {
    const { workspaceId, issueId } = await issueTarget(id);
    const row = await liveRowOf(workspaceId, issueId);
    const found = isAllStoresWorkspace(workspace) && cached ? findRow(cached.snapshot, id) : undefined;
    const card = found ? toCard(row, 0, found.boardKey) : detachedCard(row);
    if (!isAllStoresWorkspace(workspace)) return card;
    return {
      ...card,
      id: qualifyStoreId(workspaceId, card.id),
      metadata: card.metadata
        ? {
            ...card.metadata,
            tickets: card.metadata.tickets
              ? {
                  ...card.metadata.tickets,
                  ...(card.metadata.tickets.boardId
                    ? { boardId: qualifyStoreId(workspaceId, card.metadata.tickets.boardId) }
                    : {}),
                  ...(card.metadata.tickets.parentId
                    ? { parentId: qualifyStoreId(workspaceId, card.metadata.tickets.parentId) }
                    : {}),
                }
              : undefined,
          }
        : undefined,
    };
  };

  const cardOf = (snap: ViewerSnapshot, issueId: string) => {
    const found = findRow(snap, issueId);
    if (!found) throw Object.assign(new Error("Unknown issue"), { code: "NOT_FOUND" });
    return toCard(found.row, 0, found.boardKey);
  };

  const transport: Omit<SnapshotTransport, "request"> = {
    workspaceId: () => workspace,
    capabilities: capabilitiesOf,

    workspaces: (options) => loadWorkspaces(options?.refresh === true),

    selectWorkspace(workspaceId: string) {
      const next = typeof workspaceId === "string" ? workspaceId.trim() : "";
      if (!next) {
        throw Object.assign(new Error("workspaceId is required"), { code: "INVALID_REQUEST" });
      }
      if (
        workspaceList &&
        next !== ALL_STORES_WORKSPACE_ID &&
        !workspaceList.some((entry) => entry.id === next)
      ) {
        throw Object.assign(new Error(`Unknown Factory workspace: ${next}`), {
          code: "UNKNOWN_WORKSPACE",
        });
      }
      if (next === workspace) return;
      workspace = next;
      selection += 1;
      // Everything cached belongs to the store that was active until now.
      forgetSnapshot();
    },

    invalidate() {
      forgetSnapshot();
    },
    subscribeSnapshotChanges(listener) {
      snapshotChangeListeners.add(listener);
      if (snapshotChangeListeners.size === 1 && options.events) {
        lastConnected = options.events.connected();
        stopSnapshotEvent = options.events.subscribe((payload) => {
          void handleSnapshotEvent(payload);
        });
        stopConnectionEvent = options.events.subscribeConnection(() => {
          const connected = options.events!.connected();
          const reconnected = !lastConnected && connected;
          lastConnected = connected;
          if (reconnected) void refreshAfterSnapshotChange();
        });
      }
      return () => {
        snapshotChangeListeners.delete(listener);
        detachSnapshotSource();
      };
    },
    async delivery() {
      const workspaceId = await resolveWorkspace();
      const payload = await call("factory.viewer.delivery.read", { workspaceId }) as {
        delivery?: DeliverySetupState;
      };
      if (!payload?.delivery) {
        throw Object.assign(new Error("Delivery setup state is unavailable"), { code: "INVALID_OUTPUT" });
      }
      return payload.delivery;
    },
    async saveDelivery(policy, expectedRevision) {
      if (!(await capabilitiesOf()).enabled) {
        throw new WritesNotEnabledError("factory.write.delivery.save");
      }
      const workspaceId = await resolveWorkspace();
      const payload = await call("factory.write.delivery.save", {
        workspaceId,
        policy,
        ...(expectedRevision !== undefined ? { expectedRevision } : {}),
      }) as { delivery?: DeliverySetupState };
      if (!payload?.delivery) {
        throw Object.assign(new Error("Delivery setup result is unavailable"), { code: "INVALID_OUTPUT" });
      }
      return payload.delivery;
    },
    async saveStore(patch) {
      if (!(await capabilitiesOf()).enabled) {
        throw new WritesNotEnabledError("factory.write.store.update");
      }
      const workspaceId = await resolveWorkspace();
      const payload = await call("factory.write.store.update", { workspaceId, patch }) as {
        display?: ViewerStoreDisplay;
      };
      if (!payload?.display) {
        throw Object.assign(new Error("Store settings result is unavailable"), {
          code: "INVALID_OUTPUT",
        });
      }
      return payload.display;
    },
    async dashboardSettings() {
      const workspaceId = await resolveWorkspace();
      return call("factory.viewer.dashboard.read", { workspaceId });
    },
    async saveDashboardSettings(patch: import("../dashboard-settings.ts").DashboardSettingsPatch) {
      if (!(await capabilitiesOf()).enabled) {
        throw new WritesNotEnabledError("factory.write.dashboard.update");
      }
      const workspaceId = await resolveWorkspace();
      return call("factory.write.dashboard.update", { workspaceId, patch });
    },
  };
  return {
    clearDeliveryReads: () => deliveryRequests.clear(),
    transport,
    now,
    call,
    resolveWorkspace,
    resolveCreateWorkspace,
    capabilitiesOf,
    snapshot,
    forgetSnapshot,
    deliveryRead,
    issueTarget,
    qualifyIssuePayload,
    requireId,
    promptsForWorkspace,
    liveRowOf,
    liveCardOf,
    localBoardKey,
    findRow,
    labelsOf,
    cardOf,
    createToken,
    get workspace() { return workspace; },
  };
}

export type TransportContext = ReturnType<typeof createSnapshotCoordinator>;
