import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import type { CascadePlan } from "../../../src/shared/cascade.ts";
import { isGatewayRequestError, type GatewayBrowserClient } from "../../api/gateway.ts";
import {
  captureFactoryCard,
  changedDraftPayload,
  draftPayload,
  patchVisibleFactoryCard,
  rebaseFactoryDraft,
  removeCardAndReferences,
  replaceCard,
  resetDraftState,
  restoreFactoryCard,
  selectedFactoryBoardParams,
  setFactoryCards,
} from "./card-state.ts";
import {
  admitCardActions,
  busyConflictMessage,
  cardActionInfo,
  trackCardAction,
} from "./in-flight.ts";
import { loadFactory } from "./loading.ts";
import { formatError } from "./normalization-utils.ts";
import {
  cascadeOutcomeText,
  cascadeReassignPrompt,
  isEpicCard,
  normalizeCascadeOutcome,
  normalizeCascadePlan,
} from "./cascade.ts";
import { normalizeCardPayload, normalizeCardsPayload } from "./normalization.ts";
import {
  getFactoryRuntime,
  getFactoryState,
  notifyFactory,
  invalidateFactoryLoads,
  factoryHasActiveWrites,
  factoryMutationsReady,
  type FactoryClientContext,
} from "./runtime.ts";
import type {
  FactoryCard,
  FactoryDeleteResult,
  FactoryDispatchSummary,
  FactoryPriority,
  FactoryStatus,
} from "./types.ts";

function normalizeDispatchSummary(value: unknown): FactoryDispatchSummary {
  const countArray = (key: string) =>
    isRecord(value) && Array.isArray(value[key]) ? value[key].length : 0;
  return {
    started: countArray("started"),
    failures: countArray("startFailures"),
    promoted: countArray("promoted"),
    blocked: countArray("blocked"),
    reclaimed: countArray("reclaimed"),
    orchestrated: countArray("orchestrated"),
  };
}

/**
 * Applies a write response's card. A write may land while its follow-up read
 * fails; the transport then answers without a card. Reporting that as a failed
 * write would revert a value the store already holds, so the
 * caller keeps its optimistic card and reloads the canonical snapshot instead.
 */
function applyWrittenCard(
  state: ReturnType<typeof getFactoryState>,
  payload: unknown,
): boolean {
  const card = isRecord(payload) ? payload.card : undefined;
  if (!isRecord(card)) return false;
  replaceCard(state, normalizeCardPayload(payload));
  return true;
}

/** The card-visible fields a draft patch changes; body fields stay in the modal. */
function optimisticCardPatch(patch: Record<string, unknown>): Partial<FactoryCard> {
  const result: Partial<FactoryCard> = {};
  if (typeof patch.title === "string") result.title = patch.title;
  if (typeof patch.notes === "string") result.notes = patch.notes;
  if (typeof patch.status === "string") result.status = patch.status as FactoryStatus;
  if (typeof patch.priority === "string") result.priority = patch.priority as FactoryPriority;
  if (Array.isArray(patch.labels)) {
    result.labels = patch.labels.filter((label): label is string => typeof label === "string");
  }
  if (typeof patch.agentId === "string") result.agentId = patch.agentId;
  return result;
}

export async function saveFactoryCardDraft(params: FactoryClientContext & {
  onStoreChange?: (workspaceId: string) => void;
}) {
  const state = getFactoryState(params.host);
  const cardId = state.editingCardId;
  const base = cardId ? state.editingCardBase : null;
  if (
    !params.client ||
    !factoryMutationsReady(state) ||
    !state.draftTitle.trim() ||
    state.dispatching ||
    state.draftSaving ||
    (cardId && state.busyCardIds.has(cardId))
  ) {
    return;
  }
  if (!cardId && state.stores.length > 1 && !state.draftWorkspaceId.trim()) {
    state.error = "Choose one destination store for this ticket.";
    notifyFactory(params.host);
    return;
  }
  if (cardId && (!base || base.id !== cardId)) {
    state.error = "This card changed before editing began. Cancel and reopen it to continue.";
    notifyFactory(params.host);
    return;
  }
  invalidateFactoryLoads(params.host);
  state.draftSaving = true;
  state.loading = true;
  state.error = null;
  const patch = base ? changedDraftPayload(state) : {};
  const snapshot = cardId ? captureFactoryCard(state, cardId) : undefined;
  const optimistic = optimisticCardPatch(patch);
  if (snapshot && Object.keys(optimistic).length) {
    patchVisibleFactoryCard(state, snapshot.card.id, optimistic);
  }
  notifyFactory(params.host);
  try {
    let payload: unknown;
    if (base) {
      if (Object.keys(patch).length === 0) {
        resetDraftState(state);
        return;
      }
      payload = await params.client.request("factory.cards.update", {
        id: cardId,
        expectedUpdatedAt: base.updatedAt,
        expectedStatus: base.status,
        patch,
      });
    } else {
      const workspaceId = state.draftWorkspaceId || (state.stores.length === 1 ? state.stores[0]?.id : "");
      payload = await params.client.request("factory.cards.create", {
        ...draftPayload(state),
        workspaceId,
        ...selectedFactoryBoardParams(state, workspaceId),
      });
    }
    const written = normalizeCardPayload(payload);
    const destination = isRecord(payload) && typeof payload.workspaceId === "string"
      ? payload.workspaceId
      : state.draftWorkspaceId || state.workspaceId || "";
    if (base || !destination || destination === state.workspaceId) {
      replaceCard(state, written);
    }
    resetDraftState(state);
    if (!base) {
      if (destination && destination !== state.workspaceId && params.onStoreChange) {
        params.onStoreChange(destination);
      }
      state.lastCreatedTicket = {
        id: written.id,
        workspaceId: destination,
        key: Date.now(),
      };
    }
  } catch (error) {
    const conflict = base && reconcileCardConflict(state, error);
    if (!conflict && snapshot) {
      restoreFactoryCard(state, snapshot);
    }
    if (conflict) {
      rebaseFactoryDraft(state, conflict.card);
      state.error = `${conflict.message} Your unsaved edits remain in the form.`;
    } else {
      state.error = formatError(error);
    }
  } finally {
    state.draftSaving = false;
    state.loading = false;
    notifyFactory(params.host);
  }
}

export async function addFactoryCardComment(
  params: FactoryClientContext & {
    cardId?: string;
    body?: string;
  },
) {
  const draftState = getFactoryState(params.host);
  const cardId = params.cardId ?? draftState.editingCardId;
  const draftField = params.body === undefined ? "draftCommentBody" : "detailCommentBody";
  const submittedDraft = params.body ?? draftState.draftCommentBody;
  const body = submittedDraft.trim();
  if (!cardId || !body || draftState.draftSaving) {
    return;
  }
  await runFactoryCardMutation(
    { ...params, cardId, reconcileConflict: false, intent: `comment:${body}` },
    async (state, client) => {
      const payload = await client.request("factory.cards.comment", {
        id: cardId,
        body,
      });
      const current = normalizeCardPayload(payload);
      replaceCard(state, current);
      if (state.editingCardId === cardId && state.editingCardBase?.id === cardId) {
        rebaseFactoryDraft(state, current);
      }
      // The operator may type another note or switch cards while this request settles.
      // Clear only the draft that submitted it, preserving the raw text for comparison.
      const draftCardId =
        draftField === "draftCommentBody" ? state.editingCardId : state.detailCardId;
      if (
        draftField === "detailCommentBody" &&
        state.detailCommentDrafts.get(cardId) === submittedDraft
      ) {
        state.detailCommentDrafts.delete(cardId);
      }
      if (draftCardId === cardId && state[draftField] === submittedDraft) {
        state[draftField] = "";
      }
    },
  );
}

function reconcileCardConflict(state: ReturnType<typeof getFactoryState>, error: unknown) {
  if (
    isGatewayRequestError(error) &&
    error.code === "factory_conflict" &&
    isRecord(error.details) &&
    error.details.type === "factory_card_conflict"
  ) {
    const card = normalizeCardPayload(error.details);
    replaceCard(state, card);
    return { card, message: error.message };
  }
  return null;
}

/** What one move actually did; a batch caller needs this per record. */
export type FactoryMoveOutcome = "moved" | "skipped" | "conflict" | "failed";

export async function moveFactoryCard(
  params: FactoryClientContext & {
    cardId: string;
    status: FactoryStatus;
    /** Observed status of a record the visible board does not carry. */
    expectedStatus?: FactoryStatus;
    expectedUpdatedAt?: number;
    /** Completion rationale; the store requires one when integration is off. */
    reason?: string;
    /** A batch reports this record; never leave a global error for it. */
    quiet?: boolean;
  } & (
      | { position: number; beforeCardId?: never }
      | { beforeCardId: string | null; boardFilter: string; position?: never }
    ),
): Promise<FactoryMoveOutcome> {
  const current = getFactoryState(params.host);
  if (current.nextCursor && params.beforeCardId !== undefined) {
    return "skipped";
  }
  const cards = current.cards;
  const card = cards.find((candidate) => candidate.id === params.cardId);
  // The guard is the status the caller observed. A descendant outside the
  // visible board has no card here; its observed status travels with the call.
  const observedStatus = params.expectedStatus ?? card?.status;
  // ticket: a drop only changes the status. Factory has no manual ordering, so the
  // ported position planner (which also shifted peers) has nothing to do here.
  const moves =
    params.beforeCardId === undefined
      ? [
          {
            id: params.cardId,
            status: params.status,
            ...(current.nextCursor ? {} : { position: params.position }),
          },
        ]
      : card && card.status !== params.status
        ? [{ id: card.id, status: params.status }]
        : [];
  if (!moves.length) {
    return "skipped";
  }
  let reloadAfterFailure = false;
  let outcome: FactoryMoveOutcome = "failed";
  const admitted = await runFactoryCardMutation(
    {
      ...params,
      cardIds: moves.map((move) => move.id),
      intent: `move:${params.status}`,
      reconcileConflict: false,
      surfaceBusyConflict: params.quiet !== true,
      optimistic: card
        ? (state) => patchVisibleFactoryCard(state, card.id, { status: params.status })
        : undefined,
    },
    async (state, client) => {
      // A recovered older load must not clear an error owned by this move.
      delete getFactoryRuntime(params.host).loadError;
      try {
        for (const move of moves) {
          // ticket: one move per card, carrying the status and its guard. There is
          // no position write: factory orders cards by status, then by the store.
          const payload = (await client.request(
            "factory.cards.move",
            {
            ...move,
            ...(observedStatus ? { expectedStatus: observedStatus } : {}),
            ...(params.expectedUpdatedAt !== undefined && move.id === params.cardId
              ? { expectedUpdatedAt: params.expectedUpdatedAt }
              : {}),
            ...(params.reason !== undefined && move.id === params.cardId
              ? { reason: params.reason }
              : {}),
            },
          )) as { card?: unknown } | undefined;
          // A record the snapshot does not show answers with no card; the write
          // landed, the visible list simply has nothing to patch.
          if (payload?.card) {
            replaceCard(state, normalizeCardPayload(payload.card));
          }
        }
        outcome = "moved";
      } catch (error) {
        if (card) {
          patchVisibleFactoryCard(state, card.id, { status: card.status });
        }
        state.error = formatError(error);
        if (reconcileCardConflict(state, error)) {
          outcome = "conflict";
        } else {
          // Even a single move can commit before its acknowledgment is lost.
          state.mutationReadiness = "canonical_reload_required";
          state.loaded = false;
          state.loadAttempted = false;
          reloadAfterFailure = true;
        }
      } finally {
        if (state.draggedCardId === params.cardId) {
          state.draggedCardId = null;
        }
      }
    },
  );
  if (admitted === false) {
    return "skipped";
  }
  if (reloadAfterFailure) {
    invalidateFactoryLoads(params.host);
    await loadFactory({
      host: params.host,
      client: params.client,
      force: true,
      preserveError: true,
    });
  }
  return outcome;
}

type FactoryCardMutationParams = FactoryClientContext & {
  cardId: string;
};

/** How a refused write settled, for a batch that counts its records. */
export type FactoryCardWriteOutcome =
  | { readonly status: "conflict" }
  | { readonly status: "failed" };

export async function runFactoryCardMutation<T>(
  params: FactoryCardMutationParams & {
    cardIds?: readonly string[];
    /**
     * The action identity. A duplicate call with the same intent joins the
     * running promise instead of sending a second request; a different intent
     * is refused and reported. Callers name the fields that make their request
     * distinct (a move's target status, an update's field set, a comment body)
     * so two genuinely different intents are never merged.
     */
    intent: string;
    reconcileConflict?: boolean;
    /**
     * A batch reports each record in its own report; it must not leave a global
     * error behind for a ticket another action legitimately owns.
     */
    surfaceBusyConflict?: boolean;
    /** Classifies a refused write so a batch can count conflicts. */
    onWriteOutcome?: (outcome: FactoryCardWriteOutcome) => void;
    /** Applies the expected result before bd answers; restored on failure. */
    optimistic?: (state: ReturnType<typeof getFactoryState>) => void;
  },
  mutate: (state: ReturnType<typeof getFactoryState>, client: GatewayBrowserClient) => Promise<T>,
): Promise<T | false> {
  const state = getFactoryState(params.host);
  const client = params.client;
  const cardIds = params.cardIds ?? [params.cardId];
  if (!client || !factoryMutationsReady(state) || state.dispatching) {
    return false;
  }
  const info = cardActionInfo(params.intent);
  const admission = admitCardActions(state, cardIds, info);
  if (admission.status === "reuse") {
    // The same action is already running: both callers see its one result and
    // no second request is sent.
    return (await admission.promise) as T | false;
  }
  if (admission.status === "conflict") {
    // A different action owns this ticket. Surface it instead of dropping the
    // click: the operator must know the new intent was not applied.
    if (params.surfaceBusyConflict !== false) {
      state.error = busyConflictMessage(cardIds[0] ?? params.cardId, admission.info);
      notifyFactory(params.host);
    }
    params.onWriteOutcome?.({ status: "conflict" });
    return false;
  }
  invalidateFactoryLoads(params.host);
  const snapshots = params.optimistic
    ? cardIds
        .map((id) => captureFactoryCard(state, id))
        .filter((snapshot): snapshot is NonNullable<typeof snapshot> => Boolean(snapshot))
    : [];
  state.error = null;
  if (params.optimistic) {
    params.optimistic(state);
  }
  const promise = trackCardAction(state, cardIds, info, async () => {
    try {
      return await mutate(state, client);
    } catch (error) {
      for (const snapshot of snapshots) {
        restoreFactoryCard(state, snapshot);
      }
      const conflict = params.reconcileConflict !== false
        ? reconcileCardConflict(state, error)
        : null;
      state.error = formatError(error);
      params.onWriteOutcome?.({ status: conflict ? "conflict" : "failed" });
      return false as T | false;
    }
  });
  notifyFactory(params.host);
  const result = await promise;
  notifyFactory(params.host);
  return result;
}

function confirmWithWindow(message: string): boolean {
  return typeof window !== "undefined" && typeof window.confirm === "function"
    ? window.confirm(message)
    : false;
}

/** A capped or malformed plan is not a safe basis for a descendant write. */
export function isCascadePlanIncomplete(plan: CascadePlan): boolean {
  return Boolean(
    plan.caps.depthReached ||
      plan.caps.countReached ||
      plan.caps.unreadable.length ||
      plan.caps.invalidRows ||
      plan.entries.length !== plan.counts.found,
  );
}

/** Reads and freezes the plan before opening the shared scope decision. */
async function requestEpicAssignmentScope(
  params: FactoryClientContext & {
    card: FactoryCard;
    agentId: string;
  },
): Promise<boolean> {
  return runFactoryCardMutation(
    {
      host: params.host,
      client: params.client,
      cardId: params.card.id,
      intent: `assign:plan:${params.agentId}`,
    },
    async (state, client) => {
      state.cascadeResult = null;
      state.error = null;
      let plan: CascadePlan | undefined;
      let planError: string | undefined;
      try {
        plan = normalizeCascadePlan(
          await client.request("factory.cards.assignCascadePlan", {
            id: params.card.id,
            agentId: params.agentId,
          }),
        );
        if (!plan) {
          planError = "The epic's descendants could not be read. Only this epic can be assigned.";
        }
      } catch (error) {
        planError = `${formatError(error)} Only this epic can be assigned, or cancel.`;
      }
      state.scopeDialog = {
        action: "assign",
        card: params.card,
        agentId: params.agentId,
        ...(plan ? { plan } : {}),
        ...(planError ? { planError } : {}),
        stage: "confirm",
      };
      return true;
    },
  );
}

/** Applies the include-descendants answer against the plan frozen in the dialog. */
export async function applyEpicAssignmentPlan(
  params: FactoryClientContext & {
    card: FactoryCard;
    agentId: string;
    plan: CascadePlan;
    confirm?: (message: string) => boolean;
  },
): Promise<boolean> {
  if (isCascadePlanIncomplete(params.plan)) return false;
  const confirm = params.confirm ?? confirmWithWindow;
  const applied = await runFactoryCardMutation(
    {
      host: params.host,
      client: params.client,
      cardId: params.card.id,
      intent: `assign:${params.agentId}`,
    },
    async (state, client) => {
      // Conflict descendants are only reassigned after an explicit second yes.
      const reassignExisting =
        params.plan.counts.conflict > 0 && confirm(cascadeReassignPrompt(params.plan));
      const payload = await client.request("factory.cards.assignCascade", {
        id: params.card.id,
        agentId: params.agentId,
        expectedAssignee: params.card.agentId ?? "",
        reassignExisting,
      });
      const outcome = normalizeCascadeOutcome(payload);
      if (outcome) {
        replaceCard(state, normalizeCardPayload(payload));
        state.cascadeResult = outcome;
        // A partial failure is not a silent count: it owns the persistent error
        // surface until the next read or refresh replaces it.
        if (outcome.failed.length) {
          state.error = cascadeOutcomeText(outcome);
        }
      } else {
        // The write may have landed; never leave the board on the pre-write
        // snapshot. The forced reload below shows what the store actually holds.
        state.error = "The cascade finished but its report was unreadable; the board was reloaded";
      }
      return true;
    },
  );
  if (!applied) return false;
  await loadFactory({
    host: params.host,
    client: params.client,
    force: true,
    preserveError: true,
    refreshSnapshot: true,
  });
  return true;
}

export async function updateFactoryCardProperties(
  params: FactoryClientContext & {
    card: FactoryCard;
    patch: Partial<
      Pick<FactoryCard, "priority" | "labels" | "agentId" | "title" | "notes">
    > & {
      repository?: string;
      worktreeMode?: "managed" | "none";
      workdir?: string;
      worktreeBaseRef?: string;
      worktreeName?: string;
      manualOnly?: boolean;
      /** null unsets the override so the ticket inherits its defaults. */
      requireVerification?: boolean | null;
      requireIntegration?: boolean | null;
    };
    /** Epics cascade by default; bulk flows opt out explicitly. */
    cascade?: boolean;
    /** A batch counts this record instead of owning the global error surface. */
    quiet?: boolean;
    /** Classifies a refused write so a batch can count conflicts. */
    onWriteOutcome?: (outcome: FactoryCardWriteOutcome) => void;
  },
) {
  const agentId = params.patch.agentId;
  if (
    typeof agentId === "string" &&
    agentId &&
    params.cascade !== false &&
    isEpicCard(params.card)
  ) {
    return requestEpicAssignmentScope({ ...params, agentId });
  }
  let reloadRequired = false;
  const applied = await runFactoryCardMutation(
    {
      ...params,
      cardId: params.card.id,
      // The field set is the intent: a second click on the same control joins
      // this write, a different control is reported as a conflict.
      intent: `update:${Object.keys(params.patch).sort().join("+")}`,
      surfaceBusyConflict: params.quiet !== true,
      ...(params.onWriteOutcome ? { onWriteOutcome: params.onWriteOutcome } : {}),
      optimistic: (state) =>
        patchVisibleFactoryCard(state, params.card.id, optimisticCardPatch(params.patch)),
    },
    async (state, client) => {
      const payload = await client.request("factory.cards.update", {
        id: params.card.id,
        expectedUpdatedAt: params.card.updatedAt,
        // The status the person saw is a real precondition bd can enforce.
        expectedStatus: params.card.status,
        expectedAssignee: params.card.agentId ?? "",
        patch: params.patch,
      });
      reloadRequired = !applyWrittenCard(state, payload);
      return true;
    },
  );
  if (applied !== false && reloadRequired && params.client) {
    // The store holds the change; read the canonical card so the next guarded
    // write compares against what was persisted.
    invalidateFactoryLoads(params.host);
    await loadFactory({
      host: params.host,
      client: params.client,
      force: true,
      preserveError: true,
    });
  }
  return applied;
}

export async function deleteFactoryCard(
  params: FactoryCardMutationParams & {
    expectedUpdatedAt?: number;
    /** Explicit opt-in to delete a closed child of an epic that is still open. */
    allowOpenEpicChildren?: boolean;
    /** A batch reports this record; never leave a global error for it. */
    quiet?: boolean;
  },
): Promise<FactoryDeleteResult | false> {
  return runFactoryCardMutation(
    { ...params, intent: "delete", surfaceBusyConflict: params.quiet !== true },
    async (state, client) => {
    const result = await client.request<FactoryDeleteResult>("factory.cards.delete", {
      id: params.cardId,
      ...(params.expectedUpdatedAt !== undefined
        ? { expectedUpdatedAt: params.expectedUpdatedAt }
        : {}),
      ...(params.allowOpenEpicChildren === true ? { allowOpenEpicChildren: true } : {}),
    });
    const referenceUpdates = new Map(
      (result.referenceUpdates ?? []).map((receipt) => [receipt.id, receipt]),
    );
    const remaining = removeCardAndReferences(state.cards, params.cardId);
    for (const [index, card] of remaining.entries()) {
      const receipt = referenceUpdates.get(card.id);
      if (receipt && card.updatedAt === receipt.previousUpdatedAt) {
        remaining[index] = { ...card, updatedAt: receipt.updatedAt };
      }
    }
    setFactoryCards(state, remaining);
    return result;
  });
}

export async function archiveFactoryCard(
  params: FactoryCardMutationParams & {
    archived?: boolean;
    expectedUpdatedAt?: number;
    /** Observed status of a record the visible board does not carry. */
    expectedStatus?: FactoryStatus;
    /** A batch reports this record; never leave a global error for it. */
    quiet?: boolean;
  },
) {
  const card = getFactoryState(params.host).cards.find(
    (candidate) => candidate.id === params.cardId,
  );
  const expectedStatus = params.expectedStatus ?? card?.status;
  return runFactoryCardMutation(
    {
      ...params,
      intent: `archive:${params.archived ?? true}`,
      surfaceBusyConflict: params.quiet !== true,
    },
    async (state, client) => {
    const payload = await client.request("factory.cards.archive", {
      id: params.cardId,
      archived: params.archived ?? true,
      ...(expectedStatus ? { expectedStatus } : {}),
      ...(params.expectedUpdatedAt !== undefined
        ? { expectedUpdatedAt: params.expectedUpdatedAt }
        : {}),
    });
    replaceCard(state, normalizeCardPayload(payload));
    return true;
  });
}

export async function dispatchFactory(params: FactoryClientContext) {
  const state = getFactoryState(params.host);
  if (
    !params.client ||
    !factoryMutationsReady(state) ||
    state.dispatching ||
    factoryHasActiveWrites(state)
  ) {
    return;
  }
  invalidateFactoryLoads(params.host);
  state.dispatching = true;
  state.error = null;
  state.lastDispatchSummary = null;
  state.bulkResult = null;
  notifyFactory(params.host);
  try {
    const dispatchResult = await params.client.request(
      "factory.cards.dispatch",
      selectedFactoryBoardParams(state),
    );
    const payload = await params.client.request("factory.cards.list", {});
    const normalized = normalizeCardsPayload(payload);
    setFactoryCards(state, normalized.cards);
    state.statuses = normalized.statuses;
    state.nextCursor = normalized.nextCursor;
    state.boards = normalized.boards;
    state.lastDispatchSummary = normalizeDispatchSummary(dispatchResult);
    // A teardown may have invalidated this in-flight dispatch. Keep its cached
    // result reload-required so reconnect cannot treat an old completion as canonical.
    state.loaded = factoryMutationsReady(state);
  } catch (error) {
    state.error = formatError(error);
  } finally {
    state.dispatching = false;
    notifyFactory(params.host);
  }
}
