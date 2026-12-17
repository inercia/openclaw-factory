/** @jsxImportSource @solidjs/web */
import type { BoardGetParams } from "@openclaw/gateway-protocol";
import type { JSX } from "@solidjs/web";
import { createEffect, createMemo, createSignal, For, onCleanup, Show } from "solid-js";
import { Dialog } from "../../../components/host-components.tsx";
import { FactoryToast } from "../../../components/toast.tsx";
import { icons } from "../../../components/icons.tsx";
import { t } from "../../../i18n/index.ts";
import { latestBlockedReport, pendingQuestions } from "../../../lib/factory/blocked.ts";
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
import { findFactorySession } from "../../../lib/workboard/lifecycle.ts";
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
  landedCloseBlock,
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
  ticketLinkOfRow,
  linkedRunState,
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

import {
  cardStartDisabledReason,
  cardStatusActions,
  confirmCardScope,
  confirmTransitionChoice,
  dispatchStagedIntegration,
  discussionAgentId,
  dispatchBarDecision,
  getCardActionState,
  moveCardToStatus,
  openTicketDiscussionSession,
  requestDeleteCard,
  stagedIntegrationBlock,
  type CardStatusAction,
  type DispatchBarState,
} from "./card-actions-controller.ts";
import {
  CardAction,
  CardActionButton,
  CardMoveControl,
  OpenSessionCardAction,
} from "./card-action-controls.tsx";
export {
  CardAction,
  CardMoveControl,
  OpenSessionCardAction,
} from "./card-action-controls.tsx";

export function CardStatusActionBar(input: {
  factory: FactoryProps;
  card: FactoryCard;
  detail?: boolean;
  requestAction?: (action: () => void) => void;
  onReview?: () => void;
  onIntegrate?: () => void;
}) {
  const state = factoryViewState(() => input.factory);
  const [deliveryRead, setDeliveryRead] = createSignal<ViewerDeliveryStatus>();
  const [cardRequirements, setCardRequirements] =
    createSignal<ViewerDeliveryRequirements>();
  const [completionOpen, setCompletionOpen] = createSignal(false);
  const [completionReason, setCompletionReason] = createSignal("");
  const [completionSaving, setCompletionSaving] = createSignal(false);
  // Requirements decide whether this ticket completes directly or closes after
  // delivery. The board reads them for every visible open ticket once per
  // revision; this action bar uses that answer, and only a card the board did
  // not answer falls back to its own single-ticket read. A failed read leaves
  // the label on the ticket's own override.
  const boardRequirements = boardRequirementState(input.factory.host);
  let requirementsKey = "";
  createEffect(
    () => [
      input.card.id,
      input.card.updatedAt,
      input.factory.client,
      boardRequirements.settings().get(input.card.id),
      boardRequirements.status(),
      input.card.status === "closed",
    ] as const,
    () => {
      const client = input.factory.client;
      const key = [input.card.id, input.card.updatedAt ?? ""].join("\u0000");
      if (key !== requirementsKey) {
        requirementsKey = key;
        setCardRequirements(undefined);
      }
      if (boardRequirements.settings().get(input.card.id)) return;
      if (!client || input.card.status === "closed") return;
      // A bulk read in flight will answer every open card; reading here would
      // rebuild the per-card fan-out this load exists to remove.
      if (boardRequirements.status() === "loading") return;
      const controller = new AbortController();
      void sharedDeliveryRequirements(client, input.card.id)
        .then((value) => {
          if (!controller.signal.aborted) setCardRequirements(value);
        })
        .catch(() => {
          // The card override still names a usable label; no guessed default.
        });
      return () => controller.abort();
    },
  );
  const requirementSettings = createMemo(
    () => boardRequirements.settings().get(input.card.id) ?? cardRequirements(),
  );
  const requirementResolutions = createMemo<RequirementResolutions | undefined>(() => {
    if (input.card.metadata?.tickets?.requireIntegration === undefined && !requirementSettings()) {
      return undefined;
    }
    return resolveCardRequirements({
      card: input.card,
      ...(requirementSettings() ? { settings: requirementSettings() } : {}),
    });
  });
  const [deliveryReadiness, setDeliveryReadiness] = createSignal<DeliveryReadinessRead>();
  const [readinessReload, setReadinessReload] = createSignal(0);
  // Every open card that offers a delivery handoff reads fresh readiness, not
  // only ready_to_integrate. Otherwise the first sign of a blocker was the
  // refused write after the click.
  const offersDeliveryHandoff = createMemo(() => {
    const policyState = state().deliveryPolicy;
    if (policyState?.status !== "initialized" || !policyState.policy) return false;
    if (input.card.metadata?.archivedAt) return false;
    // In review has a review decision, not a handoff of its own.
    if (input.card.status !== "in_progress" && input.card.status !== "ready_to_integrate") {
      return false;
    }
    const requirements = requirementResolutions();
    if (requirements?.integration.value === false) return false;
    return true;
  });
  let readinessKey = "";
  createEffect(
    () => [
      input.card.id,
      input.card.status,
      input.card.updatedAt,
      input.factory.client,
      input.factory.revision,
      input.factory.connected,
      offersDeliveryHandoff(),
      readinessReload(),
    ] as const,
    () => {
      const client = input.factory.client;
      const offers = offersDeliveryHandoff();
      // A retry keeps the last read visible while it runs: unmounting the
      // recovery controls would drop their pending/result feedback. A changed
      // ticket, phase or policy does start from a clean read.
      const key = [
        input.card.id,
        input.card.status,
        input.card.updatedAt,
        client ? "connected" : "offline",
        input.factory.connected ? "on" : "off",
        offers ? "handoff" : "none",
      ].join("\u0000");
      const contextChanged = key !== readinessKey;
      readinessKey = key;
      if (!client || !offers) {
        setDeliveryRead(undefined);
        setDeliveryReadiness(undefined);
        return;
      }
      if (contextChanged || !deliveryReadiness()) {
        setDeliveryRead(undefined);
        setDeliveryReadiness({ status: "loading" });
      }
      const controller = new AbortController();
      void client
        .request<ViewerDeliveryStatus>("factory.cards.deliveryStatus", { id: input.card.id })
        .then((value) => {
          if (controller.signal.aborted) return;
          if (!value || typeof value !== "object") {
            setDeliveryReadiness({
              status: "error",
              detail: t("factory.deliveryReadinessUnreadable"),
            });
            return;
          }
          setDeliveryRead(value);
          setDeliveryReadiness({ status: "ready", read: value });
        })
        .catch((error) => {
          if (controller.signal.aborted) return;
          setDeliveryReadiness({ status: "error", detail: formatError(error) });
        });
      return () => controller.abort();
    },
  );
  const reloadReadiness = () => setReadinessReload((value) => value + 1);
  const recoveryBlockers = () => {
    const readiness = deliveryReadiness();
    return readiness?.status === "ready" ? readiness.read?.blockerDetails ?? [] : [];
  };
  // The tooltip sentence on a blocked Integrate: structured copy names the
  // stale record and both SHAs, otherwise the policy reason is shown.
  const deliveryReason = createMemo(() => {
    const read = deliveryRead();
    if (!read) return null;
    const explanation = explainIntegrationBlock({
      card: input.card,
      policy: state().deliveryPolicy,
      capabilities: input.factory.deliveryCapabilities,
      readStatus: read,
    });
    return explanation.reason
      ? t(explanation.reason.key, { ...(explanation.reason.params ?? {}) })
      : explanation.fallback ?? null;
  });
  const actions = createMemo(() =>
    cardStatusActions(
      input.factory,
      input.card,
      deliveryRead(),
      requirementResolutions(),
      deliveryReadiness(),
    ),
  );
  const renderActions = createMemo(() => {
    const current = actions();
    const session = current.find((action) => action.id === "open-session");
    // Keep the Session node in a stable DOM slot while a run changes from
    // active to quiet. The primary Resume control remains visually first; a
    // delivery primary (Integrate/Publish PR) keeps its own first position and
    // the session stays a secondary recovery action.
    const deliveryPrimary = current.some(
      (action) => action.primary && (action.id === "integrate" || action.id === "publish-pr"),
    );
    return session && !deliveryPrimary
      ? [session, ...current.filter((action) => action.id !== "open-session")]
      : current;
  });
  const [integrationSent, setIntegrationSent] = createSignal(0);
  // A blocked action is disabled before the click, but the store stays the
  // authority: a race is reported in a toast and the reason is read again.
  const [actionPending, setActionPending] = createSignal<string | null>(null);
  const [actionOutcome, setActionOutcome] = createSignal<{
    message: string;
    key: number;
    tone: "info" | "error";
  } | null>(null);
  const runHandoff = async (target: FactoryStatus) => {
    if (actionPending()) return;
    setActionPending("handoff");
    state().error = null;
    try {
      await moveCardToStatus(input.factory, input.card, target);
      const error = state().error;
      if (error) {
        setActionOutcome({
          message: t("factory.handoffRefused", { reason: error }),
          key: Date.now(),
          tone: "error",
        });
      }
    } finally {
      setActionPending(null);
      reloadReadiness();
      input.factory.onRequestUpdate?.();
    }
  };
  const recoveryFor = (actionId: string) => {
    const blockers = recoveryBlockers();
    // A handoff is never blocked by an integration-only code, so its recovery
    // controls name only the step that actually unblocks it.
    return actionId === "handoff"
      ? blockers.filter((blocker) => !/^(integration_|pull_request_)/.test(blocker.code))
      : blockers;
  };
  const runDelivery = async () => {
    if (input.card.status === "ready_to_integrate") {
      if (await dispatchStagedIntegration(input.factory, input.card)) setIntegrationSent((count) => count + 1);
      return;
    }
    const client = input.factory.client;
    if (!client) return;
    state().error = null;
    notifyFactory(input.factory.host);
    const result = await runCardAction(
      input.factory.host,
      state(),
      input.card.id,
      "integrate",
      async () => {
        try {
          const dispatched = await client.request("factory.cards.integrate", { id: input.card.id });
          const failure = integrationDispatchFailure(dispatched);
          if (failure) throw failure;
          await refreshFactory({ host: input.factory.host, client, source: "live" });
          return true;
        } catch (error) {
          state().error = formatError(error);
          return false;
        }
      },
    );
    if (result.status === "conflict") {
      state().error = result.message;
      notifyFactory(input.factory.host);
    }
    input.factory.onRequestUpdate?.();
  };
  const requestVerification = async () => {
    const client = input.factory.client;
    if (!client) return;
    state().error = null;
    notifyFactory(input.factory.host);
    const result = await runCardAction(
      input.factory.host,
      state(),
      input.card.id,
      "verify",
      async () => {
        try {
          await client.request("factory.cards.requestVerification", { id: input.card.id });
          return true;
        } catch (error) {
          state().error = formatError(error);
          return false;
        }
      },
    );
    if (result.status === "conflict") {
      state().error = result.message;
      notifyFactory(input.factory.host);
    }
    input.factory.onRequestUpdate?.();
  };
  const actionButton = (initial: CardStatusAction) => {
    const actionId = initial.id;
    const action = () => actions().find((entry) => entry.id === actionId) ?? initial;
    const conciseLabelKey = () => {
      switch (actionId) {
        case "handoff":
          return action().targetStatus === "in_review"
            ? "factory.ticketAction.submit"
            : "factory.ticketAction.integrate";
        case "publish-pr":
          return "factory.ticketAction.publish";
        case "request-verification":
          return "factory.ticketAction.check";
        case "review":
          return "factory.ticketAction.review";
        case "integrate":
          return "factory.ticketAction.integrate";
        case "open-session":
          return "factory.ticketAction.session";
        case "reopen":
        case "restore":
          return actionId === "restore" ? "factory.ticketAction.restore" : action().labelKey;
        default:
          return action().labelKey;
      }
    };
    const accessibleLabel = () =>
      actionId === "request-verification"
        ? t("factory.ticketActionFull.requestVerification")
        : t(action().labelKey);
    if (actionId === "start" || actionId === "resume") {
      return (
        <StartExecutionButton
          factory={input.factory}
          card={input.card}
          engine={null}
          mode="autonomous"
          detail={input.detail}
          requestAction={input.requestAction}
        />
      );
    }
    if (actionId === "open-session") {
      const session = getCardActionState(input.factory, input.card);
      return (
        <OpenSessionCardAction
          factory={input.factory}
          session={session.sessionTarget}
          onCreate={session.sessionTarget || !session.sessionCreatable
            ? undefined
            : () => openTicketDiscussionSession(input.factory, input.card)}
          options={{
            busy: getCardActionState(input.factory, input.card).sessionBusy,
            label: t(action().labelKey),
            disabled: Boolean(action().disabledReason),
            className: [
              input.detail ? "factory-action" : "",
              !action().primary ? "factory-status-session--secondary" : "",
            ].filter(Boolean).join(" ") || undefined,
            keepUnavailable: true,
            requestAction: input.requestAction,
            description: action().disabledReason ?? undefined,
            title:
              action().disabledReason ??
              getCardActionState(input.factory, input.card).sessionTarget?.sessionKey,
          }}
        />
      );
    }
    if (actionId === "request-verification") {
      return (
        <CardActionButton
          params={{
            label: t(conciseLabelKey()),
            accessibleLabel: accessibleLabel(),
            icon: icons.messageSquare,
            disabled: Boolean(action().disabledReason),
            title: action().disabledReason ?? accessibleLabel(),
            requestAction: input.requestAction,
            onClick: () => void requestVerification(),
          }}
        />
      );
    }
    if (actionId === "stop") {
      return (
        <CardAction
          kind="stop"
          factory={input.factory}
          card={input.card}
          busy={Boolean(action().disabledReason)}
        />
      );
    }
    if (actionId === "restore") {
      return (
        <CardAction
          kind="archive"
          factory={input.factory}
          card={input.card}
          busy={Boolean(action().disabledReason)}
          archived
          requestAction={input.requestAction}
        />
      );
    }
    const perform = () => {
      if (actionId === "review") {
        input.onReview?.();
      } else if (actionId === "integrate" || actionId === "publish-pr") {
        if (actionId === "integrate" && input.onIntegrate) {
          input.onIntegrate();
        } else {
          void runDelivery();
        }
      } else if (actionId === "close" && action().labelKey === "factory.completeCard") {
        // Completion without integration records why the ticket is done; the
        // store refuses the close without that rationale.
        setCompletionReason("");
        setCompletionOpen(true);
      } else if (actionId === "handoff" && action().targetStatus) {
        void runHandoff(action().targetStatus!);
      } else if (action().targetStatus) {
        void moveCardToStatus(input.factory, input.card, action().targetStatus!);
      }
    };
    const pending = () => actionPending() === actionId;
    const icon = pending()
      ? icons.hourglass
      : actionId === "close"
        ? icons.check
        : actionId === "defer"
          ? icons.info
          : actionId === "reopen"
            ? icons.refresh
            : actionId === "review"
              ? icons.eye
              : actionId === "handoff"
                ? icons.chevronRight
                : icons.check;
    const inlineReason = () => actionId === "integrate" || actionId === "publish-pr"
      ? deliveryReason() ?? action().disabledReason
      : null;
    const isIntegrationAction = actionId === "integrate" ||
      actionId === "publish-pr" ||
      action().labelKey === "factory.markReadyToIntegrate";
    const button = (
      <CardActionButton
        params={{
          label: pending() ? t("factory.deliveryActionPending") : t(conciseLabelKey()),
          accessibleLabel: accessibleLabel(),
          icon,
          className: action().primary ? `${input.detail ? "factory-action " : ""}primary` : "",
          disabled: Boolean(action().disabledReason) || pending(),
          keepDisabledFocusable: isIntegrationAction,
          ariaBusy: pending(),
          ariaDescription: inlineReason() ?? action().disabledReason ?? undefined,
          title: inlineReason() ?? action().disabledReason ?? accessibleLabel(),
          requestAction: input.requestAction,
          onClick: perform,
        }}
      />
    );
    if (actionId !== "handoff" && actionId !== "review" && actionId !== "integrate" && actionId !== "publish-pr") {
      return button;
    }
    const actionLabel = accessibleLabel();
    return (
      <span class="factory-delivery-evidence__action">
        {button}
        <Show when={!isIntegrationAction}>
          <DeliveryActionWarning
            id={`${input.card.id}-${actionId}-delivery-warning`}
            action={actionLabel}
            messages={deliveryWarningMessages(
              input.card.metadata?.delivery?.diagnostics,
              deliveryReason(),
              action().disabledReason,
            )}
          />
        </Show>
        <Show when={deliveryReadiness()?.status === "error"}>
          <button
            class="btn factory-delivery-recovery__action"
            type="button"
            aria-label={t("factory.ticketActionFull.retryReadiness")}
            title={t("factory.ticketActionFull.retryReadiness")}
            onClick={() => reloadReadiness()}
          >
            {icons.refresh}
            <span>{t("factory.ticketAction.retry")}</span>
          </button>
        </Show>
        <Show when={Boolean(action().disabledReason) && recoveryFor(actionId).length > 0}>
          <DeliveryRecoveryActions
            factory={input.factory}
            cardId={input.card.id}
            blockers={recoveryFor(actionId)}
            disabled={
              !input.factory.connected || !input.factory.client || !canMutate(input.factory)
            }
            onRefresh={() => { reloadReadiness(); }}
          />
        </Show>
      </span>
    );
  };
  const submitCompletion = async () => {
    const reason = completionReason().trim();
    if (!reason || completionSaving()) return;
    setCompletionSaving(true);
    try {
      setCompletionOpen(false);
      await moveCardToStatus(input.factory, input.card, "closed", { reason });
    } finally {
      setCompletionSaving(false);
    }
  };
  return (
    <>
      <For
        each={renderActions().filter((action) => !input.detail || action.id !== "open-session")}
        keyed={(action) => action.id}
      >
        {(action) => actionButton(action())}
      </For>
      <FactoryToast
        message={integrationSent() ? t("factory.integrationRequestSent") : ""}
        key={integrationSent()}
      />
      <FactoryToast
        message={actionOutcome()?.message ?? ""}
        key={actionOutcome()?.key ?? 0}
        tone={actionOutcome()?.tone ?? "info"}
      />
      <Show when={completionOpen()}>
        <Dialog
          {...{
            label: t("factory.completeCardTitle", { title: input.card.title }),
            description: t("factory.completeCardHelp"),
            className: "factory-completion-dialog",
            onCancel: () => setCompletionOpen(false),
          }}
        >
          <label class="factory-field">
            <span>{t("factory.completeCardRationale")}</span>
            <textarea
              class="settings-input"
              rows="3"
              placeholder={t("factory.completeCardPlaceholder")}
              value={completionReason()}
              onInput={(event) => setCompletionReason(event.currentTarget.value)}
            />
          </label>
          <div class="factory-completion-dialog__actions">
            <button type="button" class="btn" onClick={() => setCompletionOpen(false)}>
              {t("common.cancel")}
            </button>
            <button
              type="button"
              class="btn primary"
              disabled={!completionReason().trim() || completionSaving()}
              onClick={() => void submitCompletion()}
            >
              {t("factory.completeCard")}
            </button>
          </div>
        </Dialog>
      </Show>
    </>
  );
}

import { StartExecutionButton } from "./card-start-action.tsx";
export { StartExecutionButton } from "./card-start-action.tsx";
