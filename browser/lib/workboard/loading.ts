import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { setFactoryCards } from "./card-state.ts";
import { normalizeFactoryChange } from "./change-payload.ts";
import { formatError } from "./normalization-utils.ts";
import { normalizeCardsPayload } from "./normalization.ts";
import {
  getFactoryRuntime,
  getFactoryState,
  notifyFactory,
  factoryHasActiveWrites,
  type FactoryClientContext,
} from "./runtime.ts";
import type { FactoryRefreshSource, FactoryUiState } from "./types.ts";

type LoadFactoryParams = FactoryClientContext & {
  force?: boolean;
  more?: boolean;
  refreshDiagnostics?: boolean;
  /** Ask the store for a fresh read before listing; a manual refresh is authoritative. */
  refreshSnapshot?: boolean;
  preserveError?: boolean;
};

export async function loadFactory(params: LoadFactoryParams): Promise<boolean> {
  const runtime = getFactoryRuntime(params.host);
  const state = getFactoryState(params.host);
  if (
    !params.client ||
    state.dispatching ||
    factoryHasActiveWrites(state) ||
    (params.more && !state.nextCursor) ||
    (!params.force && !params.more && (state.loaded || state.loadAttempted))
  ) {
    return false;
  }
  const client = params.client;
  const existingLoad = runtime.loadPromise;
  if (existingLoad) {
    const result = await existingLoad;
    // Forced callers carry their own diagnostics/task-refresh contract, so a
    // weaker in-flight load cannot satisfy them.
    return params.force &&
      runtime.loadClient === client &&
      !state.dispatching &&
      !factoryHasActiveWrites(state)
      ? await loadFactory(params)
      : result;
  }
  runtime.loadClient = client;
  state.loadAttempted = true;
  state.loading = true;
  if (!params.preserveError) {
    delete runtime.loadError;
    state.error = null;
  }
  state.lastRefreshError = null;
  notifyFactory(params.host);
  const loadPromise: Promise<boolean> = Promise.resolve().then(async () => {
    try {
      if (params.refreshDiagnostics) {
        try {
          await client.request("factory.cards.diagnostics.refresh", {});
        } catch (error) {
          if (runtime.loadPromise === loadPromise) {
            state.lastRefreshError = formatError(error);
          }
        }
      }
      const payload = await client.request(
        "factory.cards.list",
        params.more
          ? { after: state.nextCursor }
          : {
              ...(params.refreshSnapshot ? { refresh: true } : {}),
              ...(runtime.cardsRevision ? { sinceRevision: runtime.cardsRevision } : {}),
            },
      );
      if (runtime.loadPromise !== loadPromise) {
        return false;
      }
      const unchanged = isRecord(payload) && payload.unchanged === true;
      const normalized = unchanged ? state : normalizeCardsPayload(payload);
      if (!unchanged && !params.more) {
        // Refresh the held window through bounded pages; do not collapse a reader
        // back to the first page after every live write.
        while (normalized.nextCursor && normalized.cards.length < state.cards.length) {
          const page = normalizeCardsPayload(
            await client.request("factory.cards.list", { after: normalized.nextCursor }),
          );
          if (runtime.loadPromise !== loadPromise) {
            return false;
          }
          normalized.cards.push(...page.cards);
          normalized.nextCursor = page.nextCursor;
        }
      }
      if (params.preserveError && shouldDeferFactoryLiveRefresh(state)) {
        return false;
      }
      if (!params.more) {
        runtime.cardsRevision = normalizeFactoryChange(
          isRecord(payload) ? payload.revision : null,
        );
      }
      setFactoryCards(
        state,
        params.more
          ? [
              ...new Map(
                [...state.cards, ...normalized.cards].map((card) => [card.id, card]),
              ).values(),
            ]
          : normalized.cards,
      );
      state.nextCursor = normalized.nextCursor;
      state.boards = normalized.boards;
      if (normalized.workspaceId) state.workspaceId = normalized.workspaceId;
      state.statuses = normalized.statuses;
      state.snapshotHealth = normalized.snapshotHealth;
      state.snapshotSource = normalized.snapshotSource;
      state.snapshotGeneration = normalized.snapshotGeneration;
      state.snapshotProjectId = normalized.snapshotProjectId;
      state.snapshotStoreSchemaVersion = normalized.snapshotStoreSchemaVersion;
      state.snapshotDoltMode = normalized.snapshotDoltMode;
      state.snapshotCounts = normalized.snapshotCounts;
      state.snapshotAgeMs = normalized.snapshotAgeMs;
      state.snapshotCapturedAt = normalized.snapshotCapturedAt;
      state.snapshotRefreshedAt = normalized.snapshotRefreshedAt;
      state.snapshotError = normalized.snapshotError;
      // A secondary policy read may be busy while the board itself is good.
      // Keep the last verified policy on screen instead of making delivery
      // actions look unconfigured until the read recovers.
      state.deliveryPolicy = normalized.deliveryPolicy ??
        (normalized.deliveryPolicyError ? state.deliveryPolicy : undefined);
      state.deliveryPolicyError = normalized.deliveryPolicyError;
      if (!params.more) {
        // Readiness belongs to the snapshot, not to a page of cards. A full read
        // replaces it; a live `unchanged` answer keeps the previous set.
        state.readyIds = normalized.readyIds;
        state.readyExplanations = normalized.readyExplanations;
        state.readyError = normalized.readyError;
        const partialError = "partialError" in normalized ? normalized.partialError : undefined;
        if (typeof partialError === "string" && partialError) {
          state.lastRefreshError = partialError;
          state.error = partialError;
        }
      }
      const recoveredLoadError = runtime.loadError;
      if (recoveredLoadError !== undefined && state.error === recoveredLoadError) {
        state.error = null;
      }
      delete runtime.loadError;
      // Preserve stale edit text for recovery, but never re-enable its full-card
      // save payload after canonical state may have changed.
      state.mutationReadiness = state.editingCardId ? "stale_edit_draft" : "ready";
      state.loaded = true;
      return true;
    } catch (error) {
      if (runtime.loadPromise === loadPromise) {
        const formattedError = formatError(error);
        if (params.preserveError) {
          state.lastRefreshError = formattedError;
        } else {
          runtime.loadError = formattedError;
          state.error = formattedError;
        }
      }
      return false;
    } finally {
      if (runtime.loadPromise === loadPromise) {
        if (!state.draftSaving) {
          state.loading = false;
        }
        delete runtime.loadPromise;
      }
      notifyFactory(params.host);
    }
  });
  runtime.loadPromise = loadPromise;
  return await loadPromise;
}

export async function refreshFactory(
  params: FactoryClientContext & {
    source: FactoryRefreshSource;
    refreshDiagnostics?: boolean;
  },
): Promise<boolean> {
  const state = getFactoryState(params.host);
  const passive = params.source === "live";
  if (state.dispatching || factoryHasActiveWrites(state)) {
    return false;
  }
  state.lastRefreshError = null;
  notifyFactory(params.host);
  if (!params.client) {
    state.lastRefreshError = "Gateway client unavailable";
    notifyFactory(params.host);
    return false;
  }
  const refreshed = await loadFactory({
    host: params.host,
    client: params.client,
    force: true,
    refreshSnapshot: params.source === "manual",
    refreshDiagnostics: params.refreshDiagnostics,
    preserveError: passive,
  });
  if (!passive && state.error) {
    state.lastRefreshError = state.error;
  } else if (refreshed) {
    state.lastRefreshAt = Date.now();
  }
  notifyFactory(params.host);
  return refreshed;
}

export function shouldDeferFactoryLiveRefresh(state: FactoryUiState): boolean {
  return Boolean(
    state.draftOpen ||
    state.editingCardId ||
    factoryHasActiveWrites(state) ||
    state.draggedCardId ||
    state.dispatching ||
    state.detailCommentBody.trim() ||
    state.draftCommentBody.trim(),
  );
}
