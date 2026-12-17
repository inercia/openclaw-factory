/** @jsxImportSource @solidjs/web */
import type { BoardGetParams } from "@openclaw/gateway-protocol";
import type { JSX } from "@solidjs/web";
import { createEffect, createMemo, createSignal, For, onCleanup, Show } from "solid-js";
import { Dialog } from "../../../components/host-components.tsx";
import { FactoryToast } from "../../../components/toast.tsx";
import { icons } from "../../../components/icons.tsx";
import { t } from "../../../i18n/index.ts";
import { latestBlockedReport } from "../../../lib/factory/blocked.ts";
import {
  readTicketComments,
  ticketCommentsReadKey,
  type TicketComment,
} from "../../../lib/factory/body.ts";
import { decideOrder, type DispatchDecision } from "../../../lib/factory/dispatch-decision.ts";
import { integrationDispatchFailure } from "../../../lib/factory/integration-dispatch.ts";
import {
  episodeOf,
  parseOrderComments,
  type OrderRecord,
} from "../../../lib/factory/order-record.ts";
import {
  isActiveFactoryCard,
  nextFactoryCardPosition,
  factoryCardSessionKey,
} from "../../../lib/workboard/card-state.ts";
import {
  canStartFactoryCard,
  discussFactorySession,
  startFactoryCard,
  startRepositoryDecision,
  stopFactoryCard,
  type StartRecoveryPrompt,
} from "../../../lib/workboard/execution.ts";
import {
  busyConflictMessage,
  cardActionOf,
  runCardAction,
} from "../../../lib/workboard/in-flight.ts";
import { refreshFactory } from "../../../lib/workboard/loading.ts";
import { formatError } from "../../../lib/workboard/normalization-utils.ts";
import {
  findFactorySession,
  linkedTicketSessions,
  primaryTicketSession,
  ticketRunState,
} from "../../../lib/workboard/lifecycle.ts";
import type {
  ViewerDeliveryPolicyState,
  ViewerDeliveryRequirements,
  ViewerDeliveryStatus,
} from "../../../lib/factory/types.ts";
import {
  canRecordHumanReview,
  deliveryBlockMessages,
  deliveryLanding,
  deliveryTransitionBlockReason,
  explainIntegrationBlock,
  type DeliveryCapabilities,
  type DeliveryReadinessRead,
  type DeliveryReadStatus,
} from "../../../lib/workboard/delivery-lifecycle.ts";
import {
  completionActionKey,
  resolveCardRequirements,
  sharedDeliveryRequirements,
  type RequirementResolutions,
} from "../../../lib/workboard/delivery-requirements.ts";
import { boardRequirementState } from "../../../lib/workboard/requirement-state.ts";
import {
  applyDeleteScope,
  applyMoveScope,
  refreshAfterCascade,
} from "../../../lib/workboard/scope-cascade.ts";
import { loadDescendantPlan } from "../../../lib/workboard/descendants.ts";
import {
  executeChoice,
  planTransition,
  type TransitionChoiceId,
  type TransitionContext,
} from "../../../lib/workboard/transitions.ts";
import {
  applyEpicAssignmentPlan,
  archiveFactoryCard,
  deleteFactoryCard,
  moveFactoryCard,
  updateFactoryCardProperties,
} from "../../../lib/workboard/mutations.ts";
import {
  unknownRowCouldBelongToTicket,
} from "../../../lib/factory/session-link.ts";
import { findCardAgent } from "../agent-filter.ts";
import { factoryHasActiveWrites, getFactoryState, notifyFactory } from "../../../lib/workboard/runtime.ts";
import { factoryCardSessionTarget } from "../../../lib/workboard/session-resolution.ts";
import { localStoreId, workspaceForId } from "../../../lib/store-identity.ts";
import type {
  FactoryCard,
  FactoryExecutionEngine,
  FactoryExecutionMode,
  FactoryScopeDialog,
  FactoryStatus,
} from "../../../lib/workboard/types.ts";
import { openEditModal } from "../view-card-modal.tsx";
import { startWithRepositoryPrompt } from "../view-repository-start-dialog.tsx";
import { DeliveryActionWarning, deliveryWarningMessages } from "../view-delivery-warning.tsx";
import { DeliveryRecoveryActions } from "../view-delivery-recovery.tsx";
import {
  canMutate,
  cardHasUnresolvedStartedRun,
  engineBlockedByRuntime,
  formatStatusLabel,
  factoryCascadeContext,
  factoryMutationContext,
  factoryViewState,
  clearStartedSession,
  revealStartedSession,
  SessionRunSpinner,
  type FactoryProps,
} from "../view-helpers.tsx";

function canStartScope(props: FactoryProps, card: FactoryCard): boolean {
  const state = getFactoryState(props.host);
  return Boolean(
    isActiveFactoryCard(card) &&
      !state.busyCardIds.has(card.id) &&
      !state.dispatching &&
      canMutate(props) &&
      props.connected &&
      props.client,
  );
}

export interface MoveCardOptions {
  /** A drop names the card it landed above. */
  beforeCardId?: string | null;
  boardFilter?: string;
  /**
   * Completion rationale recorded with the close write. Sending it also means
   * the operator already confirmed, so no scope dialog is stacked on top.
   */
  reason?: string;
}

/**
 * The facts a transition rule may judge, read from the card the person acted
 * on. The same admission the Start control uses is what decides whether an
 * execution can be offered; the rule never widens it.
 */
function transitionContextOf(
  props: FactoryProps,
  card: FactoryCard,
  to: FactoryStatus,
): TransitionContext {
  const state = getFactoryState(props.host);
  const current = state.cards.find((candidate) => candidate.id === card.id) ?? card;
  const action = getCardActionState(props, current);
  const scheduledAt = current.metadata?.automation?.scheduledAt;
  const blockedReason =
    admissionBeforeStatus(props) ?? admissionAfterStatus(props, current);
  return {
    cardId: current.id,
    title: current.title,
    from: current.status,
    to,
    ...(current.agentId ? { agentId: current.agentId } : {}),
    agentKnown: Boolean(findCardAgent(current, props.agentsList)),
    linkedSession: Boolean(action.linkedBySession || action.linkedSessionKey),
    ...(typeof scheduledAt === "number" ? { scheduledAt } : {}),
    executionBlockedReason: blockedReason,
  };
}

/**
 * Every move entry point (menu, status selector, arrow keys, drag and drop)
 * passes through here, so a decision is asked once and in the same place. A
 * registered transition opens the shared confirmation before any write; a
 * card with descendants also keeps the existing scope question for the move
 * itself. Anything else keeps its previous behaviour.
 */
export async function moveCardToStatus(
  props: FactoryProps,
  card: FactoryCard,
  status: FactoryStatus,
  options?: MoveCardOptions,
) {
  const state = getFactoryState(props.host);
  if (!canStartScope(props, card) || status === card.status || !props.client) {
    return;
  }
  if (options?.reason !== undefined) {
    // A rationale is a confirmed completion: write the guarded move exactly as
    // given instead of asking a second question about descendants.
    await moveFactoryCard({
      ...factoryMutationContext(props),
      cardId: card.id,
      status,
      expectedStatus: card.status,
      reason: options.reason,
      ...(options.beforeCardId !== undefined
        ? { beforeCardId: options.beforeCardId, boardFilter: options.boardFilter ?? state.boardFilter }
        : { position: nextFactoryCardPosition(state.cards, card, status) }),
    });
    return;
  }
  const blocked = deliveryTransitionBlockReason(
    card,
    status,
    state.deliveryPolicy,
    props.deliveryCapabilities,
  );
  if (blocked) {
    state.error = blocked;
    props.onRequestUpdate?.();
    return;
  }
  if (status === "in_review") {
    await moveFactoryCard({
      ...factoryMutationContext(props),
      cardId: card.id,
      status,
      expectedStatus: card.status,
      position: nextFactoryCardPosition(state.cards, card, status),
    });
    return;
  }
  // A pending confirmation owns the next answer; a second move does not stack
  // another dialog over it.
  if (state.transitionDialog) {
    return;
  }
  const plan = await loadDescendantPlan(props.client, {
    id: card.id,
    title: card.title,
    status: card.status,
  });
  const transition = planTransition(transitionContextOf(props, card, status));
  if (transition) {
    state.transitionDialog = {
      card,
      observedStatus: card.status,
      targetStatus: status,
      plan: transition,
      descendants: plan,
      stage: "confirm",
      ...(options?.beforeCardId !== undefined
        ? { beforeCardId: options.beforeCardId, boardFilter: options.boardFilter ?? state.boardFilter }
        : {}),
    };
    props.onRequestUpdate?.();
    return;
  }
  if (!plan.records.length && !plan.incomplete) {
    await moveFactoryCard({
      ...factoryMutationContext(props),
      cardId: card.id,
      status,
      expectedStatus: card.status,
      ...(options?.beforeCardId !== undefined
        ? {
            beforeCardId: options.beforeCardId,
            boardFilter: options.boardFilter ?? state.boardFilter,
          }
        : { position: nextFactoryCardPosition(state.cards, card, status) }),
    });
    return;
  }
  state.scopeDialog = {
    action: "move",
    card,
    targetStatus: status,
    plan,
    stage: "confirm",
    ...(options?.beforeCardId !== undefined
      ? { beforeCardId: options.beforeCardId, boardFilter: options.boardFilter }
      : {}),
  };
  props.onRequestUpdate?.();
}

/**
 * Applies the answer to the shared confirmation. `moveOnly` keeps the guarded
 * status write exactly as before, including the descendant scope question for
 * a card that has descendants; `execute` reuses the Start or Resume workflow,
 * which moves the acted-on ticket to in progress and wakes its primary
 * session. Nothing is written until this function runs, and the plan's own
 * executor name is what selects the workflow.
 */
export async function confirmTransitionChoice(
  props: FactoryProps,
  choice: TransitionChoiceId,
) {
  const state = getFactoryState(props.host);
  const dialog = state.transitionDialog;
  if (!dialog || dialog.stage !== "confirm" || !props.client) {
    return;
  }
  const chosen = dialog.plan.choices.find((entry) => entry.id === choice);
  if (!chosen || chosen.disabled) {
    return;
  }
  if (choice === "moveOnly") {
    state.transitionDialog = null;
    // Descendants are a separate question and keep their existing dialog; the
    // confirmation just answered covers the acted-on ticket only.
    if (dialog.descendants.records.length || dialog.descendants.incomplete) {
      state.scopeDialog = {
        action: "move",
        card: dialog.card,
        targetStatus: dialog.targetStatus,
        plan: dialog.descendants,
        stage: "confirm",
        ...(dialog.beforeCardId !== undefined
          ? { beforeCardId: dialog.beforeCardId, boardFilter: dialog.boardFilter }
          : {}),
      };
      props.onRequestUpdate?.();
      return;
    }
    const current =
      state.cards.find((candidate) => candidate.id === dialog.card.id) ?? dialog.card;
    await moveFactoryCard({
      ...factoryMutationContext(props),
      cardId: dialog.card.id,
      status: dialog.targetStatus,
      // The status the person saw is the precondition; a newer state is
      // reported by the write instead of being overwritten.
      expectedStatus: dialog.observedStatus,
      ...(dialog.beforeCardId !== undefined
        ? { beforeCardId: dialog.beforeCardId, boardFilter: dialog.boardFilter ?? state.boardFilter }
        : { position: nextFactoryCardPosition(state.cards, current, dialog.targetStatus) }),
    });
    props.onRequestUpdate?.();
    return;
  }
  const execute = executeChoice(dialog.plan);
  if (!execute || execute.disabled) {
    return;
  }
  dialog.stage = "running";
  props.onRequestUpdate?.();
  clearStartedSession(props);
  const launch = (card: FactoryCard) =>
    startFactoryCard({
      ...factoryMutationContext(props),
      card,
      // The execution helpers own session-specific logic; the coordinator only
      // names the workflow.
      intent: dialog.plan.execution,
      mode: "autonomous",
      // A deferred ticket's confirmed move starts now, replacing its schedule.
      ...(dialog.observedStatus === "deferred" ? { startNow: true } : {}),
    });
  const finish = (key: string) =>
    revealStartedSession(props, { ticketId: dialog.card.id, sessionKey: key });
  state.transitionDialog = null;
  if (
    !getCardActionState(props, dialog.card).linkedBySession &&
    startWithRepositoryPrompt(props, dialog.card, launch, finish)
  ) {
    props.onRequestUpdate?.();
    return;
  }
  const key = await launch(dialog.card);
  if (key) {
    finish(key);
  } else if (state.error) {
    // A partial failure keeps the state the store actually reports visible.
    if (props.client) {
      void refreshFactory({ host: props.host, client: props.client, source: "live" });
    }
  } else {
    state.error = t("factory.startFailed");
  }
  props.onRequestUpdate?.();
}

/**
 * The delete entry point. A leaf keeps the existing single delete; a card with
 * descendants asks for its scope before anything is removed.
 */
export async function requestDeleteCard(props: FactoryProps, card: FactoryCard) {
  const state = getFactoryState(props.host);
  if (!canStartScope(props, card) || !props.client) {
    return;
  }
  const plan = await loadDescendantPlan(props.client, {
    id: card.id,
    title: card.title,
    status: card.status,
  });
  if (!plan.records.length && !plan.incomplete) {
    void deleteFactoryCard({ ...factoryMutationContext(props), cardId: card.id });
    return;
  }
  state.scopeDialog = { action: "delete", card, plan, stage: "confirm" };
  props.onRequestUpdate?.();
}

/** Applies the confirmed scope; the dialog keeps the frozen plan. */
export async function confirmCardScope(
  props: FactoryProps,
  dialog: FactoryScopeDialog,
  includeDescendants: boolean,
) {
  if (dialog.stage !== "confirm") {
    return;
  }
  dialog.stage = "running";
  props.onRequestUpdate?.();
  if (dialog.action === "assign") {
    const context = factoryMutationContext(props);
    if (includeDescendants && dialog.plan) {
      await applyEpicAssignmentPlan({
        ...context,
        card: dialog.card,
        agentId: dialog.agentId,
        plan: dialog.plan,
      });
    } else if (!includeDescendants) {
      await updateFactoryCardProperties({
        ...context,
        card: dialog.card,
        patch: { agentId: dialog.agentId },
        cascade: false,
      });
    }
    const state = getFactoryState(props.host);
    if (state.scopeDialog === dialog) state.scopeDialog = null;
    props.onRequestUpdate?.();
    return;
  }
  const context = factoryCascadeContext(props);
  dialog.report =
    dialog.action === "delete"
      ? await applyDeleteScope(context, dialog.plan, { includeDescendants })
      : await applyMoveScope(context, dialog.plan, dialog.targetStatus ?? dialog.card.status, {
          includeDescendants,
          ...(dialog.beforeCardId !== undefined
            ? { beforeCardId: dialog.beforeCardId, boardFilter: dialog.boardFilter }
            : {}),
        });
  dialog.stage = "done";
  await refreshAfterCascade(context);
  props.onRequestUpdate?.();
}

export function getCardActionState(props: FactoryProps, card: FactoryCard) {
  const state = getFactoryState(props.host);
  const session = findFactorySession(card, props.sessions, props.sessionResolution);
  const linkedSessionKey = factoryCardSessionKey(card);
  const cardWorkspaceId = workspaceForId(card.id, state.workspaceId, state.stores);
  const localCardId = localStoreId(card.id, state.workspaceId, state.stores);
  const ticketSessions = cardWorkspaceId
    ? linkedTicketSessions(localCardId, props.sessions, cardWorkspaceId)
    : [];
  const discovered = primaryTicketSession(ticketSessions) ?? undefined;
  const sessionTarget = discovered
    ? { sessionKey: discovered.key }
    : factoryCardSessionTarget(session ? {
        sessionKey: session.key,
        ...(session.agentId ? { agentId: session.agentId } : {}),
      } : undefined);
  const busy = state.busyCardIds.has(card.id) || state.dispatching;
  const writable = canMutate(props);
  const relevantSessions = discovered
    ? ticketSessions
    : session
      ? [session, ...ticketSessions.filter((row) => row.key !== session.key)]
      : ticketSessions;
  const sessionRunState = ticketRunState(relevantSessions);
  const live =
    cardHasUnresolvedStartedRun(card) ||
    sessionRunState === "active";
  // An unreadable row may be this ticket's session: that is not a missing link.
  const linkUnknown = !sessionTarget && props.sessions.some((row) => unknownRowCouldBelongToTicket(row, {
    workspaceId: cardWorkspaceId ?? state.workspaceId ?? "",
    ticketId: localCardId,
    ...(linkedSessionKey ? { sessionKey: linkedSessionKey } : {}),
  }));
  const sessionUnavailableReason = sessionTarget
    ? null
    : !props.connected || !props.client
      ? "Gateway is disconnected"
      : busy
        ? "An action is already in progress"
        : linkUnknown
          ? null
          : !writable
            ? "Writes are disabled"
            : null;
  return {
    busy,
    linkUnknown,
    /** The visible link is the session extension, not a legacy card key. */
    linkedBySession: Boolean(discovered),
    /** A missing or frontend-uncertain link is resolved authoritatively on click. */
    sessionCreatable: !sessionTarget,
    live,
    sessionBusy: sessionRunState === "active",
    sessionRunState,
    linkedSessionKey,
    sessionTarget,
    writable,
    sessionUnavailableReason,
    // A session-linked ticket keeps Start available: pressing it resumes that
    // session instead of launching another one. A legacy card key stays
    // disabled until the link is reconciled, so Start never replaces it.
    // Blocked work has its own direct action, Resume work, even without a
    // session: resume is the decision to continue.
    showStartControls:
      (writable || Boolean(startRepositoryDecision(card))) &&
      (canStartFactoryCard(card) || Boolean(discovered) || card.status === "blocked"),
    archived: Boolean(card.metadata?.archivedAt),
  };
}
/** Admission shared by every reference to the store, before the status question. */
function admissionBeforeStatus(props: FactoryProps): string | null {
  const state = getFactoryState(props.host);
  // A missing repository keeps Start reachable on read-only boards solely to
  // explain how an authorized writer can supply it; no launch is attempted.
  if (!props.connected || !props.client) return "Gateway is disconnected";
  if (state.dispatching || factoryHasActiveWrites(state)) return "An action is already in progress";
  return null;
}

/** Admission of the agent and its link, once the status admits an execution. */
function admissionAfterStatus(props: FactoryProps, current: FactoryCard): string | null {
  if (current.metadata?.archivedAt) return "This ticket is archived";
  if (!current.agentId) return "No agent assigned";
  if (!findCardAgent(current, props.agentsList)) return "Assigned agent is unknown";
  // A session-extension link is a resume target, not a reason to disable Start:
  // the Start action checks its live run state before sending anything. A
  // legacy card key is not authoritative and stays blocked.
  const action = getCardActionState(props, current);
  if (!action.linkedBySession && action.linkedSessionKey) {
    return "A session is already linked";
  }
  return null;
}

/** Shared admission and explanation for the board and detail Start controls. */
export function cardStartDisabledReason(props: FactoryProps, card: FactoryCard): string | null {
  const state = getFactoryState(props.host);
  // The snapshot is what the start guard will read, so the button explains the
  // same row. A card captured before the store moved keeps its old face only
  // until the next snapshot; the admission must not wait for that render.
  const current = state.cards.find((candidate) => candidate.id === card.id) ?? card;
  const before = admissionBeforeStatus(props);
  if (before) return before;
  if (!canMutate(props) && !startRepositoryDecision(current)) return "Writes are disabled";
  if (current.metadata?.archivedAt) return "This ticket is archived";
  // Blocked work has its own direct action: Resume work. Deferred work keeps
  // its previous controls until it is moved or resumed explicitly.
  if (!["open", "in_progress", "blocked", "deferred"].includes(current.status)) {
    return current.status === "closed" ? "This ticket is closed" : "This status cannot start work";
  }
  const blocked = admissionAfterStatus(props, current);
  if (blocked) return blocked;
  const action = getCardActionState(props, current);
  if (action.sessionTarget && action.sessionRunState === "active") {
    return "The agent is still responding";
  }
  if (action.sessionTarget && action.sessionRunState === "unknown") {
    return "Session state is unknown; refresh the board before sending";
  }
  return null;
}

export type DispatchBarState =
  | { readonly status: "loading"; readonly orders: readonly OrderRecord[]; readonly comments: readonly TicketComment[] }
  | { readonly status: "ready"; readonly orders: readonly OrderRecord[]; readonly comments: readonly TicketComment[] }
  | { readonly status: "error"; readonly orders: readonly OrderRecord[]; readonly comments: readonly TicketComment[]; readonly detail: string };

function cardDispatchKind(card: FactoryCard) {
  return card.status === "blocked" || card.status === "deferred" ? "resume" as const : "start" as const;
}

function cardDispatchEpisode(card: FactoryCard): string {
  const delivery = card.metadata?.delivery;
  const revision = delivery?.status === "valid" && delivery.implementationSha
    ? delivery.implementationSha
    : `${card.agentId ?? "unassigned"}:${new Date(card.createdAt).toISOString()}`;
  return episodeOf(card.status, revision);
}

export function dispatchBarDecision(
  props: FactoryProps,
  card: FactoryCard,
  orders: readonly OrderRecord[],
): DispatchDecision {
  const action = getCardActionState(props, card);
  return decideOrder({
    status: card.status,
    kind: cardDispatchKind(card),
    episode: cardDispatchEpisode(card),
    linkState: action.sessionTarget ? "live" : "absent",
    ...(action.sessionTarget ? { sessionKey: action.sessionTarget.sessionKey } : {}),
    ...(action.sessionTarget ? { runState: action.sessionRunState } : {}),
    orders,
    budget: { state: "available", attempts: 0, limit: 1 },
    now: Date.now(),
    ticketId: card.id,
    title: card.title,
  });
}

export type CardPrimaryAction =
  | "start"
  | "resume"
  | "open-session"
  | "handoff"
  | "review"
  | "integrate"
  | "publish-pr"
  | "request-verification"
  | "reopen"
  | "restore";

export type CardStatusAction = {
  readonly id: CardPrimaryAction | "stop" | "defer" | "close";
  readonly primary: boolean;
  readonly labelKey: string;
  readonly disabledReason: string | null;
  readonly targetStatus?: FactoryStatus;
};

/**
 * Why a delivery action cannot advance right now. A lifecycle target is judged
 * by the pure transition rules with the fresh read; an inline delivery has no
 * target status, so its own blockers speak directly. Loading and unreadable
 * readiness are reasons of their own: a delivery action is never offered before
 * the backend answer is known, so the click cannot reach a refused write.
 */
function deliveryActionBlockReason(input: {
  card: FactoryCard;
  target?: FactoryStatus;
  readStatus?: DeliveryReadStatus;
  readiness?: DeliveryReadinessRead;
  policy: ViewerDeliveryPolicyState | undefined;
  capabilities?: DeliveryCapabilities;
}): string | null {
  const readiness = input.readiness;
  if (readiness?.status === "loading") return t("factory.deliveryCheckingReadiness");
  if (readiness?.status === "error") {
    return `${t("factory.deliveryReadinessUnreadable")}: ${readiness.detail}`;
  }
  const read = readiness?.status === "ready" ? readiness.read : input.readStatus;
  if (input.target) {
    const blocked = deliveryTransitionBlockReason(
      input.card,
      input.target,
      input.policy,
      input.capabilities,
      read,
    );
    if (blocked) return blocked;
  }
  if (read) {
    const messages = deliveryBlockMessages(read);
    if (messages.length) return messages.join(" · ");
  }
  return null;
}

/**
 * One status-driven description for every action bar. Rendering can differ
 * between a menu and the drawer, but admission and ordering cannot drift.
 */
export function cardStatusActions(
  props: FactoryProps,
  card: FactoryCard,
  readStatus?: DeliveryReadStatus,
  requirements?: RequirementResolutions,
  readiness?: DeliveryReadinessRead,
): readonly CardStatusAction[] {
  const state = getFactoryState(props.host);
  const action = getCardActionState(props, card);
  const read = readiness?.status === "ready" ? readiness.read ?? readStatus : readStatus;
  const pending = cardActionOf(state, card.id);
  const busyReason = action.busy
    ? pending
      ? busyConflictMessage(card.id, pending)
      : "An action is already in progress"
    : !props.connected || !props.client
      ? "Gateway is disconnected"
      : !action.writable
        ? "Writes are disabled"
        : null;
  // Session stays reachable without a link. The backend resolves exact current
  // lineage before it resumes, restores or creates; a stale browser roster is
  // not used as replacement authority.
  const sessionReason = action.sessionUnavailableReason;
  // Both states read "Session": the icon says whether the control opens the
  // linked session or creates one.
  const sessionLabelKey = "factory.openSession";
  const moveReason = busyReason;

  if (action.archived) {
    return [{
      id: "restore",
      primary: true,
      labelKey: "factory.unarchiveCard",
      disabledReason: busyReason,
    }];
  }
  if (card.status === "closed") {
    return [{
      id: "reopen",
      primary: true,
      labelKey: "factory.reopenCard",
      disabledReason: moveReason,
      targetStatus: "open",
    }];
  }
  // Already landed: there is no integration left to dispatch. Explicit close
  // remains an operator decision and must not be disabled by stale or missing
  // delivery evidence; the status write still carries its observed-state guard
  // and Beads remains authoritative for live blockers and open children.
  const landing = deliveryLanding(card, state.deliveryPolicy, read);
  const integrationChoice = card.metadata?.tickets?.integrationChoice;
  const effectiveMode = integrationChoice === "none"
    ? "none"
    : integrationChoice === "merge"
      ? "direct_merge"
      : integrationChoice === "pull_request"
        ? "pull_request"
        : state.deliveryPolicy?.policy?.integrationMode;
  if (
    landing.landed &&
    effectiveMode !== "none" &&
    (card.status === "in_progress" || card.status === "ready_to_integrate") &&
    requirements?.integration.value !== false
  ) {
    const actions: CardStatusAction[] = [{
      id: "close",
      primary: true,
      labelKey: completionActionKey(requirements),
      disabledReason: busyReason,
      targetStatus: "closed",
    }];
    actions.push({
      id: "open-session",
      primary: false,
      labelKey: sessionLabelKey,
      disabledReason: sessionReason,
    });
    return actions;
  }
  if (card.status === "in_review") {
    const reviewReason = canRecordHumanReview(card, state.deliveryPolicy, props.deliveryCapabilities);
    return [{
      id: "review",
      primary: true,
      labelKey: "factory.reviewCard",
      disabledReason: busyReason ?? reviewReason,
    }, {
      id: "close",
      primary: false,
      labelKey: completionActionKey(requirements),
      disabledReason: moveReason,
      targetStatus: "closed",
    }];
  }
  if (card.status === "ready_to_integrate") {
    const integrationChoice = card.metadata?.tickets?.integrationChoice;
    const mode = integrationChoice === "merge"
      ? "direct_merge"
      : integrationChoice === "pull_request"
        ? "pull_request"
        : integrationChoice === "none"
          ? "none"
          : state.deliveryPolicy?.policy?.integrationMode;
    if (mode === "none") {
      return [{
        id: "close",
        primary: false,
        labelKey: completionActionKey(requirements),
        disabledReason: moveReason,
        targetStatus: "closed",
      }];
    }
    return [{
      id: "integrate",
      primary: true,
      labelKey: "factory.integrateCard",
      // Staged integration dispatches a dedicated integrator role session.
      // Readiness, CHECK and blocker state are the integrator's problem to
      // resolve; they stay visible as warnings without blocking the dispatch.
      disabledReason: stagedIntegrationBlock(props, card),
    }, {
      id: "close",
      primary: false,
      labelKey: completionActionKey(requirements),
      disabledReason: moveReason,
      targetStatus: "closed",
    }];
  }

  const primary: CardStatusAction = card.status === "in_progress" && action.live
    ? { id: "open-session", primary: true, labelKey: "factory.openSession", disabledReason: sessionReason }
    : card.status === "in_progress" || card.status === "blocked" || card.status === "deferred"
      ? {
          id: "resume",
          primary: true,
          labelKey: card.status === "deferred" ? "factory.resumeNow" : "factory.resumeWork",
          disabledReason: cardStartDisabledReason(props, card),
        }
      : {
          id: "start",
          primary: true,
          labelKey: "factory.startWork",
          disabledReason: cardStartDisabledReason(props, card),
        };
  const result: CardStatusAction[] = [];
  // A configured delivery lifecycle takes precedence over continuing ordinary
  // implementation once the ticket is in progress. A ticket whose effective
  // integration is not required has no delivery stage to hand off to, so it
  // completes from its own status instead.
  if (
    card.status === "in_progress" &&
    state.deliveryPolicy?.status === "initialized" &&
    requirements?.integration.value !== false
  ) {
    if (
      state.deliveryPolicy.policy?.review.required === false &&
      state.deliveryPolicy.policy?.integration.handoff === "inline"
    ) {
      const choice = card.metadata?.tickets?.integrationChoice;
      const mode = choice === "merge"
        ? "direct_merge"
        : choice === "pull_request"
          ? "pull_request"
          : choice === "none"
            ? "none"
            : state.deliveryPolicy.policy.integrationMode;
      if (mode !== "none") {
        result.push({
          id: mode === "pull_request" ? "publish-pr" : "integrate",
          primary: true,
          labelKey: mode === "pull_request" ? "factory.publishPullRequest" : "factory.integrateCard",
          disabledReason: busyReason ?? deliveryActionBlockReason({
            card,
            readStatus,
            ...(readiness ? { readiness } : {}),
            policy: state.deliveryPolicy,
            ...(props.deliveryCapabilities ? { capabilities: props.deliveryCapabilities } : {}),
          }),
        });
      }
    } else {
      const target = state.deliveryPolicy.policy?.review.required
        ? "in_review"
        : "ready_to_integrate";
      result.push({
        id: "handoff",
        primary: true,
        // The label names the result of the move, not a process word.
        labelKey: target === "in_review"
          ? "factory.submitForReview"
          : "factory.markReadyToIntegrate",
        targetStatus: target,
        disabledReason: busyReason ?? deliveryActionBlockReason({
          card,
          target,
          readStatus,
          ...(readiness ? { readiness } : {}),
          policy: state.deliveryPolicy,
          ...(props.deliveryCapabilities ? { capabilities: props.deliveryCapabilities } : {}),
        }),
      });
    }
  } else {
    result.push(primary);
  }
  // Any ticket a person can work on also offers its session: opening or
  // starting a conversation is safe in every pre-delivery status.
  if (
    (card.status === "open" ||
      card.status === "in_progress" ||
      card.status === "blocked" ||
      card.status === "deferred") &&
    !result.some((item) => item.id === "open-session")
  ) {
    result.push({
      id: "open-session",
      primary: false,
      labelKey: sessionLabelKey,
      disabledReason: sessionReason,
    });
  }
  if (card.status === "in_progress" && action.live) {
    result.push({
      id: "stop",
      primary: false,
      labelKey: "factory.stopSession",
      disabledReason: busyReason,
    });
  }
  if (card.status !== "deferred") {
    result.push({
      id: "defer",
      primary: false,
      labelKey: "factory.deferCard",
      disabledReason: moveReason,
      targetStatus: "deferred",
    });
  }
  result.push({
    id: "close",
    primary: false,
    // Completion, not closure, when the effective lifecycle needs no integration.
    labelKey: completionActionKey(requirements),
    disabledReason: moveReason,
    targetStatus: "closed",
  });
  return result;
}


export function discussionAgentId(factory: FactoryProps, card: FactoryCard): string | undefined {
  return card.agentId || factory.defaultAgentId || undefined;
}

/**
 * Opens the ticket's session, creating and linking it when none exists. The
 * result is opened through the host, so a refusal leaves the page reporting the
 * reason instead of implying a session that was never linked.
 */
export async function openTicketDiscussionSession(
  factory: FactoryProps,
  card: FactoryCard,
): Promise<void> {
  const agentId = discussionAgentId(factory, card);
  const target = await discussFactorySession({
    host: factory.host,
    client: factory.client,
    card,
    ...(agentId ? { agentId } : {}),
  });
  if (target && factory.onOpenSession) factory.onOpenSession(target);
}

/**
 * The ticket's Session control. With a resolved link it opens that session;
 * without one and when creation is offered it creates and links the ticket's
 * primary session instead. The icon says which before the click, and a
 * creation in flight keeps the button busy rather than opening twice.
 */

export function stagedIntegrationBlock(factory: FactoryProps, card: FactoryCard) {
  const state = getFactoryState(factory.host);
  const policy = state.deliveryPolicy?.policy;
  if (state.busyCardIds.has(card.id) || state.dispatching) return "An action is already in progress";
  if (!factory.connected || !factory.client || !canMutate(factory)) return "Integration writes are unavailable";
  if (!factory.deliveryCapabilities?.integration) return "Verified integration is unavailable on this host";
  if (state.deliveryPolicyError || !policy || policy.integration?.handoff === "inline") {
    return state.deliveryPolicyError ?? "Staged integration policy is unavailable";
  }
  return null;
}

export async function dispatchStagedIntegration(factory: FactoryProps, card: FactoryCard) {
  const state = getFactoryState(factory.host);
  const client = factory.client;
  if (!client || stagedIntegrationBlock(factory, card)) return false;
  state.error = null;
  // The same "integrate" intent is shared with the inline path, so the two
  // entry points can never launch two integrations for one ticket.
  const result = await runCardAction(factory.host, state, card.id, "integrate", async () => {
    try {
      const dispatched = await client.request("factory.cards.integrate", { id: card.id });
      const failure = integrationDispatchFailure(dispatched);
      if (failure) throw failure;
      return true;
    } catch (error) {
      state.error = formatError(error);
      return false;
    }
  });
  factory.onRequestUpdate?.();
  if (result.status === "conflict") {
    state.error = result.message;
    notifyFactory(factory.host);
    return false;
  }
  return result.value;
}
