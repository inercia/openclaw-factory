/** @jsxImportSource @solidjs/web */
import { createEffect, createMemo, createSignal, onCleanup, Show } from "solid-js";
import { Dialog } from "../../../components/host-components.tsx";
import { icons } from "../../../components/icons.tsx";
import { t } from "../../../i18n/index.ts";
import { latestBlockedReport, pendingQuestions } from "../../../lib/factory/blocked.ts";
import { readTicketComments, ticketCommentsReadKey } from "../../../lib/factory/body.ts";
import { parseOrderComments } from "../../../lib/factory/order-record.ts";
import { startFactoryCard, type StartRecoveryPrompt } from "../../../lib/workboard/execution.ts";
import { refreshFactory } from "../../../lib/workboard/loading.ts";
import type {
  FactoryCard,
  FactoryExecutionEngine,
  FactoryExecutionMode,
} from "../../../lib/workboard/types.ts";
import { findCardAgent } from "../agent-filter.ts";
import { startWithRepositoryPrompt } from "../view-repository-start-dialog.tsx";
import {
  clearStartedSession,
  engineBlockedByRuntime,
  factoryMutationContext,
  factoryViewState,
  revealStartedSession,
  type FactoryProps,
} from "../view-helpers.tsx";
import {
  cardStartDisabledReason,
  dispatchBarDecision,
  getCardActionState,
  type DispatchBarState,
} from "./card-actions-controller.ts";

export function StartExecutionButton(input: {
  factory: FactoryProps;
  card: FactoryCard;
  engine: FactoryExecutionEngine | null;
  mode: FactoryExecutionMode;
  detail?: boolean;
  requestAction?: (action: () => void) => void;
}) {
  const state = factoryViewState(() => input.factory);
  const busy = createMemo(() => state().busyCardIds.has(input.card.id) || state().dispatching);
  const [checkingResume, setCheckingResume] = createSignal(false);
  const runtimeBlock = createMemo(() =>
    engineBlockedByRuntime(input.factory, input.card, input.engine),
  );
  const engineName = createMemo(() =>
    input.engine === "codex" ? t("factory.engineOpenAI") : t("factory.engineClaude"),
  );
  const [dispatchState, setDispatchState] = createSignal<DispatchBarState>({
    status: "loading",
    orders: [],
    comments: [],
  });
  const [dispatchReload, setDispatchReload] = createSignal(0);
  const [sentAt, setSentAt] = createSignal<number | null>(null);
  const actionState = createMemo(() => getCardActionState(input.factory, input.card));
  const dispatchDecision = createMemo(() =>
    dispatchBarDecision(input.factory, input.card, dispatchState().orders),
  );
  let sendGuardTimer: ReturnType<typeof setTimeout> | undefined;
  const loadDispatchComments = () => {
    const client = input.factory.client;
    const cardId = input.card.id;
    if (!client) throw new Error("Gateway is disconnected");
    return readTicketComments(
      client,
      cardId,
      ticketCommentsReadKey(input.card, dispatchReload()),
    );
  };
  // A republish of the same ticket is not a reason to read the thread again:
  // the key only changes with the ticket, its comments version, its linked
  // session or an explicit reload (ob-3i5.195).
  const dispatchReadKey = createMemo(() =>
    [
      input.factory.client ? "connected" : "offline",
      input.card.id,
      input.card.status,
      ticketCommentsReadKey(input.card, dispatchReload()),
      actionState().sessionTarget?.sessionKey ?? "",
    ].join("\u0000"),
  );
  createEffect(
    dispatchReadKey,
    () => {
      const client = input.factory.client;
      if (!client) {
        setDispatchState({ status: "error", orders: [], comments: [], detail: "Gateway is disconnected" });
        return;
      }
      if (input.card.metadata?.tickets?.commentCount === 0) {
        setDispatchState({ status: "ready", orders: [], comments: [] });
        return;
      }
      let stale = false;
      void loadDispatchComments()
        .then((comments) => {
          if (stale) return;
          if (comments.commentsError) {
            setDispatchState({
              status: "error",
              orders: parseOrderComments(comments.comments, "openclaw-factory-plugin"),
              comments: comments.comments,
              detail: comments.commentsError.message ?? "Dispatch history is unavailable",
            });
          } else {
            setDispatchState({
              status: "ready",
              orders: parseOrderComments(comments.comments, "openclaw-factory-plugin"),
              comments: comments.comments,
            });
          }
        })
        .catch((error) => {
          if (stale) return;
          setDispatchState({
            status: "error",
            orders: [],
            comments: [],
            detail: error instanceof Error ? error.message : "Dispatch history is unavailable",
          });
        });
      onCleanup(() => { stale = true; });
    },
  );
  onCleanup(() => {
    if (sendGuardTimer) clearTimeout(sendGuardTimer);
  });
  const sentRecently = createMemo(() => {
    const at = sentAt();
    return at !== null && Date.now() - at < 15_000;
  });
  const disabled = createMemo(
    () =>
      Boolean(cardStartDisabledReason(input.factory, input.card)) ||
      busy() ||
      checkingResume() ||
      sentRecently() ||
      dispatchState().status === "error" ||
      dispatchDecision().action === "escalate" ||
      !input.factory.connected ||
      Boolean(runtimeBlock()) ||
      Boolean(input.card.metadata?.archivedAt),
  );
  // A blocked ticket's direct action is the concise Resume verb. The tooltip
  // and accessible name retain the full Resume work meaning, whether or not a
  // session is linked. The click is consent to continue, without a second ask.
  const resume = createMemo(() =>
    input.card.status === "blocked" ||
    input.card.status === "deferred" ||
    (input.card.status === "in_progress" && Boolean(actionState().sessionTarget) && !actionState().live),
  );
  const resumeLabel = createMemo(() =>
    t(input.card.status === "deferred" ? "factory.resumeNow" : "factory.resumeWork"),
  );
  const startLabel = createMemo(() => t("factory.ticketAction.start"));
  const resumeActionLabel = createMemo(() => t("factory.ticketAction.resume"));
  const dispatchLabel = createMemo(() => {
    if (sentRecently()) return t("factory.ticketAction.sent");
    const decision = dispatchDecision();
    if (decision.action === "refuse") {
      return resume() ? resumeActionLabel() : startLabel();
    }
    if (decision.action === "reconcile") return t("factory.ticketAction.reconcile");
    if (decision.action === "escalate") return t("factory.ticketAction.limited");
    if (decision.action === "nudge") {
      return input.card.status === "in_progress"
        ? t("factory.dispatchContinue")
        : t("factory.dispatchNudge");
    }
    return resume() ? resumeActionLabel() : startLabel();
  });
  const title = createMemo(() => {
    const decision = dispatchDecision();
    const blocked = cardStartDisabledReason(input.factory, input.card) ?? runtimeBlock();
    if (blocked) return blocked;
    const dispatch = dispatchState();
    if (dispatch.status === "error") return dispatch.detail;
    if (decision.action === "reconcile" || decision.action === "escalate") return decision.reason;
    if (resume()) return resumeLabel();
    return input.engine
      ? input.mode === "autonomous"
        ? t("factory.runEngine", {
            engine: engineName(),
          })
        : t("factory.openEngine", {
            engine: engineName(),
          })
      : t("factory.runDefaultAgent");
  });
  const accessibleName = createMemo(() => {
    const decision = dispatchDecision();
    if (decision.action === "first") {
      if (resume()) return resumeLabel();
      return input.detail ? t("factory.startWork") : title();
    }
    if (sentRecently()) return t("factory.dispatchSentWaiting");
    if (decision.action === "refuse") {
      return resume() ? resumeLabel() : t("factory.startWork");
    }
    if (decision.action === "reconcile") return t("factory.dispatchReconcile");
    if (decision.action === "escalate") return t("factory.dispatchBudgetExhausted");
    if (decision.action === "nudge") {
      return input.card.status === "in_progress"
        ? t("factory.dispatchContinue")
        : t("factory.dispatchNudge");
    }
    return dispatchLabel();
  });
  // Recovery is a decision, so it gets the board's own dialog instead of a
  // native confirm. Cancel, Escape and dismissal all settle it as declined, and
  // the dialog returns focus to the Start control that asked (ob-3i5.104).
  const [recoveryPrompt, setRecoveryPrompt] = createSignal<StartRecoveryPrompt | null>(null);
  let settleRecovery: ((accepted: boolean) => void) | undefined;
  let startButton: HTMLButtonElement | undefined;
  const settleRecoveryPrompt = (accepted: boolean) => {
    const settle = settleRecovery;
    settleRecovery = undefined;
    setRecoveryPrompt(null);
    settle?.(accepted);
  };
  // A button removed while its dialog is open must not leave the start waiting.
  onCleanup(() => settleRecoveryPrompt(false));
  const askStartRecovery = (prompt: StartRecoveryPrompt) => {
    if (settleRecovery) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      settleRecovery = resolve;
      setRecoveryPrompt(prompt);
    });
  };
  const handleRecoveryKeyDown = (event: KeyboardEvent) => {
    // The card drawer is a dialog too. Escape belongs to this decision only:
    // close it here and keep the drawer underneath (ob-3i5.104). The listener
    // is native because Solid delegates handlers to the document, which would
    // run after the host's own Escape handling.
    if (event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    settleRecoveryPrompt(false);
  };
  const recoverySectionRef = (element: HTMLElement) => {
    element.addEventListener("keydown", handleRecoveryKeyDown);
    onCleanup(() => element.removeEventListener("keydown", handleRecoveryKeyDown));
  };
  const recoveryMessage = () => {
    const prompt = recoveryPrompt();
    if (!prompt) return "";
    return prompt.reason === "archived-link"
      ? t("factory.startRecoveryArchived", { id: prompt.ticketId })
      : t("factory.startRecoveryMissing", { id: prompt.ticketId });
  };
  const start = async () => {
    if (dispatchDecision().action === "reconcile") {
      await refreshFactory({ host: input.factory.host, client: input.factory.client, source: "manual" });
      setDispatchReload((value) => value + 1);
      return;
    }
    if (disabled()) return;
    // A blocked report with unanswered questions is a question flow, not a
    // request to wake the agent. Inspect the current report before doing any
    // write or session operation; answered and explanatory-only reports use
    // the retained-session wake-up path.
    if (resume() && input.factory.client) {
      setCheckingResume(true);
      let hasPendingQuestions = false;
      try {
        const comments = dispatchState().status === "ready"
          ? dispatchState()
          : await loadDispatchComments();
        const report = latestBlockedReport(comments.comments);
        hasPendingQuestions = Boolean(report && pendingQuestions(report).length > 0);
      } catch {
        // The comments read is an admission aid. A failed read preserves the
        // existing Resume behaviour rather than inventing an answer state.
      } finally {
        setCheckingResume(false);
      }
      if (hasPendingQuestions) {
        const owner = state();
        owner.detailCardId = input.card.id;
        owner.detailFallbackCard = owner.cards.some((card) => card.id === input.card.id)
          ? null
          : input.card;
        owner.detailTab = "progress";
        owner.detailCommentBody = owner.detailCommentDrafts.get(input.card.id) ?? "";
        input.factory.onRequestUpdate?.();
        queueMicrotask(() => {
          document.getElementById("factory-detail-tab-progress")?.focus();
        });
        return;
      }
    }
    clearStartedSession(input.factory);
    const launch = (card: FactoryCard) =>
      startFactoryCard({
        ...factoryMutationContext(input.factory),
        card,
        ...(input.engine ? { engine: input.engine } : {}),
        mode: input.mode,
        intent: resume() ? "resume" : "start",
        ...(input.card.status === "deferred" ? { startNow: true } : {}),
        // An in-progress ticket with no live session is recoverable, but a new
        // session is a decision: ask before creating one.
        askStartRecovery,
      });
    const finish = (key: string) =>
      revealStartedSession(input.factory, { ticketId: input.card.id, sessionKey: key });
    if (
      !getCardActionState(input.factory, input.card).linkedBySession &&
      startWithRepositoryPrompt(input.factory, input.card, launch, finish)
    ) {
      return;
    }
    const key = await launch(input.card);
    if (key) {
      setSentAt(Date.now());
      if (sendGuardTimer) clearTimeout(sendGuardTimer);
      sendGuardTimer = setTimeout(() => {
        setSentAt(null);
        setDispatchReload((value) => value + 1);
      }, 15_000);
      finish(key);
      return;
    }
    // A refused start means the store and the drawer disagree. Re-read the
    // snapshot so the drawer follows the status the refusal named, keeping the
    // message on screen instead of only toasting it (ob-3i5.74).
    if (state().error && input.factory.client) {
      void refreshFactory({
        host: input.factory.host,
        client: input.factory.client,
        source: "live",
      });
    }
  };
  return (
    <Show when={!input.card.agentId || !input.factory.agentsList || Boolean(findCardAgent(input.card, input.factory.agentsList))}>
    <>
    <button
      ref={(element) => {
        startButton = element;
      }}
      class={[
        "btn",
        "btn--xs",
        input.detail ? "factory-action" : "factory-card__start",
        `factory-card__start--${input.mode}`,
        input.engine ? "" : "factory-card__start--default",
      ]}
      type="button"
      aria-label={accessibleName()}
      aria-description={title()}
      title={title()}
      disabled={disabled()}
      onClick={() => input.requestAction ? input.requestAction(() => void start()) : void start()}
    >
      {input.engine ? (
        <span>{engineName()}</span>
      ) : (
        <>
          {input.mode === "autonomous" ? icons.play : icons.penLine}
          <span>{dispatchLabel()}</span>
        </>
      )}
    </button>
    <Show when={
      Boolean(input.factory.client) &&
      (actionState().sessionTarget && actionState().sessionRunState === "unknown" ||
        dispatchState().status === "error")
    }>
      <button
        type="button"
        class="btn btn--xs"
        disabled={busy()}
        onClick={() => {
          if (!input.factory.client) return;
          void refreshFactory({
            host: input.factory.host,
            client: input.factory.client,
            source: "manual",
          }).finally(() => setDispatchReload((value) => value + 1));
        }}
      >
        {t("common.refresh")}
      </button>
    </Show>
    <Show when={recoveryPrompt()}>
      <Dialog
        {...{
          label: t("factory.startRecoveryTitle"),
          description: recoveryMessage(),
          returnFocusTarget: startButton ?? null,
          style:
            "--openclaw-modal-width: 440px; --openclaw-modal-backdrop-filter: none; --openclaw-modal-backdrop-color: rgba(0, 0, 0, 0.24);",
          onCancel: () => {
            settleRecoveryPrompt(false);
            return true;
          },
        }}
      >
        <section ref={recoverySectionRef} class="factory-recovery-confirm">
          <h2>{t("factory.startRecoveryTitle")}</h2>
          {/* The localized recovery copy is the whole decision; keep it intact. */}
          <p>{recoveryMessage()}</p>
          <openclaw-modal-actions class="factory-recovery-confirm__actions">
            <button class="btn" type="button" autofocus onClick={() => settleRecoveryPrompt(false)}>
              {t("common.cancel")}
            </button>
            <button class="btn primary" type="button" onClick={() => settleRecoveryPrompt(true)}>
              {t("factory.startRecoveryTitle")}
            </button>
          </openclaw-modal-actions>
        </section>
      </Dialog>
    </Show>
    </>
    </Show>
  );
}
