/** @jsxImportSource @solidjs/web */
import {
  For,
  Show,
  createEffect,
  createMemo,
  createSignal,
  onCleanup,
} from "solid-js";
import { AgentAvatar, SessionSummary, Dialog } from "../../components/host-components.tsx";
import { icons } from "../../components/icons.tsx";
import { FactoryErrorToast } from "../../components/toast.tsx";
import { t } from "../../i18n/index.ts";
import type { ViewerDeliveryStatus } from "../../lib/factory/types.ts";
import { retryFactoryBusy } from "../../lib/factory/busy-retry.ts";
import {
  fetchTicketChildren,
  fetchTicketBody,
  keepKnownChildren,
  readTicketComments,
  sameTicketChildren,
  sameTicketComments,
  sameTicketBody,
  ticketCommentsReadKey,
  type TicketBody,
  type TicketChildren,
  type TicketComment,
  type TicketComments,
} from "../../lib/factory/body.ts";
import { parseProgressEntries, type ProgressEntry } from "../../lib/factory/progress.ts";
import {
  isOrderCommentLine,
  isOrderOnlyComment,
  isPromptCommentLine,
  parseOrderComments,
  parsePromptComments,
  summarizePromptComments,
  type PromptClass,
  type PromptInitiator,
  type PromptRecord,
  type OrderKind,
  type OrderRecord,
  type OrderState,
} from "../../lib/factory/order-record.ts";
import { latestBlockedReport } from "../../lib/factory/blocked.ts";
import { SESSION_ACTIVE_MESSAGE } from "../../lib/factory/session-launch.ts";
import { createElementRefs } from "../../lib/element-refs.ts";
import {
  factoryCardBoardId,
  FACTORY_ALL_BOARDS_FILTER,
} from "../../lib/workboard/board-filter.ts";
import { factoryBoardName } from "../../lib/workboard/board-presentation.ts";
import { getFactoryDependencyState } from "../../lib/workboard/card-state.ts";
import { epicColorLookup, epicColorVar } from "../../lib/workboard/epic-color.ts";
import { getFactoryLifecycle } from "../../lib/workboard/lifecycle.ts";
import { addFactoryCardComment } from "../../lib/workboard/mutations.ts";
import { getFactoryState } from "../../lib/workboard/runtime.ts";
import type { FactoryCard, FactoryStatus, FactoryUiState } from "../../lib/workboard/types.ts";
import { cardAgentLabel } from "./agent-filter.ts";
import {
  CardStatusActionBar,
  getCardActionState,
  openTicketDiscussionSession,
  OpenSessionCardAction,
} from "./view-card-actions.tsx";
import { TicketCardMenuContent } from "./view-card-menu.tsx";
import {
  DependencyDetailList,
  DetailRow,
  TechnicalDetails,
  technicalDetailsData,
} from "./view-card-detail-records.tsx";
import { CardDiscardDialog } from "./view-card-modal.tsx";
import { CardSessionHeading } from "./view-card-session-heading.tsx";
import {
  formatEventLabel,
  formatLifecycle,
  formatPriorityLabel,
  factoryErrorMessage,
  factoryMutationContext,
  factoryViewState,
  renderPriorityIcon,
  revealStartedSession,
  formatStatusLabel,
  formatUpdatedTime,
  type FactoryProps,
} from "./view-helpers.tsx";
import {
  InlineAgent,
  InlinePriority,
  InlineStatus,
  InlineText,
  type FactoryInlineText,
} from "./view-inline-properties.tsx";
import { liveInputValue } from "./view-input-value.ts";
import { closeFactoryPopoverOnAction, factoryPopoverRef } from "./view-popover.ts";
import { factoryScrollFadeRef } from "./view-scroll-fade.ts";
import { captureAnchor, restoreAnchor, type ScrollAnchor } from "./view-scroll-anchor.ts";
import { DeliveryEvidencePanel } from "./view-delivery.tsx";
import { DetailAdvancedProperties } from "./view-advanced-properties.tsx";
import { WorktreeDetailRow } from "./ticket/card-worktree.tsx";
import { DispatchHistory, TicketActivity, TicketProgress } from "./ticket/card-activity.tsx";
import { shouldShowDeliveryEvidence } from "../../lib/workboard/delivery-lifecycle.ts";
import {
  relationsSummary,
  TicketDetailSection,
  TicketNotesSection,
  TicketParentLink,
} from "./ticket/card-detail-sections.tsx";
import { CardNoCheckoutChip } from "./view-card-content.tsx";

const factoryCardDetailTitleId = "factory-card-detail-title";

import {
  detailEditors,
  inlineDiscardOpen,
  inlineDiscardCancel,
  requestFactoryDetailTransition,
  openLinkedTicketDetails,
  openTicketReference,
  cancelTicketReference,
  closeFactoryCardDetails,
  factoryCardDetailDrawerId,
  getVisibleDetailCard,
} from "./ticket/card-details-state.ts";
export {
  requestFactoryDetailTransition,
  openCardDetails,
  openLinkedTicketDetails,
  openTicketReference,
  cancelTicketReference,
  closeFactoryCardDetails,
  getVisibleDetailCard,
  factoryCardDetailDrawerId,
} from "./ticket/card-details-state.ts";

/** The store answered that the ticket does not exist; retrying cannot help. */
function isNotFoundError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { code?: unknown }).code === "NOT_FOUND"
  );
}

export function CardDetailsPanel(props: FactoryProps) {
  const card = () => {
    void props.revision;
    return getVisibleDetailCard(getFactoryState(props.host));
  };
  return (
    <Show when={card()}>{(visible) => <CardDetailsContent {...props} card={visible()} />}</Show>
  );
}

function CardDetailsContent(props: FactoryProps & { card: FactoryCard }) {
  const initialActiveElement = document.activeElement;
  const initialReturnFocusTarget =
    initialActiveElement instanceof HTMLElement && initialActiveElement !== document.body
      ? initialActiveElement
      : undefined;
  const initialGraphTicketId = initialReturnFocusTarget?.dataset.graphTicketId;
  const state = factoryViewState(() => props);
  onCleanup(() => {
    if (!state().graphMode) return;
    if (initialReturnFocusTarget?.isConnected && !initialGraphTicketId) return;
    const restoreGraphFocus = () => {
      const replacement = initialGraphTicketId
        ? [...document.querySelectorAll<HTMLButtonElement>(".factory-graph__ticket-link")]
            .find((element) => element.dataset.graphTicketId === initialGraphTicketId)
        : undefined;
      if (replacement) {
        replacement.focus({ preventScroll: true });
        return;
      }
      document.querySelector<HTMLButtonElement>(".factory-graph-toggle")?.focus({
        preventScroll: true,
      });
    };
    queueMicrotask(restoreGraphFocus);
    // The host dialog also restores focus during its own disposal. Repeat the
    // graph-specific target in the next task so that the host cannot leave
    // focus on <body> after replacing the reactive graph nodes.
    window.setTimeout(restoreGraphFocus, 0);
  });
  // The body is one show read; comments and the breakdown load on demand
  // (ob-nbd.3), each with its own state and retry.
  const [ticketBody, setTicketBody] = createSignal<TicketBody>();
  const [bodyStatus, setBodyStatus] = createSignal<
    "idle" | "loading" | "ready" | "error" | "not_found"
  >("idle");
  const [bodyReload, setBodyReload] = createSignal(0);
  const [ticketComments, setTicketComments] = createSignal<TicketComments>();
  const [commentsStatus, setCommentsStatus] = createSignal<"idle" | "loading" | "ready" | "error">(
    "idle",
  );
  const [commentsReload, setCommentsReload] = createSignal(0);
  const [ticketChildren, setTicketChildren] = createSignal<TicketChildren>();
  const [childrenStatus, setChildrenStatus] = createSignal<"idle" | "loading" | "ready" | "error">(
    "idle",
  );
  const [childrenReload, setChildrenReload] = createSignal(0);
  const noteValue = liveInputValue(() => state().detailCommentBody);
  const visibleError = () => factoryErrorMessage(state(), props.pageError);
  const card = () => {
    void props.revision;
    return props.card;
  };
  // The read follows the ticket, not the presentation. `state()` tracks the
  // revision signal, so the memo would re-run on every publish; its string value
  // compares equal and keeps the body effect from refetching (ob-3i5.71).
  const detailCardId = createMemo(() => state().detailCardId);
  // `props.connected` comes from a freshly published props object, so reading it
  // tracks the presentation signal even when the value never changes. The memo
  // turns that into a boolean comparison (ob-3i5.71).
  const connected = createMemo(() => props.connected);
  // A snapshot refresh republishes the presentation; only a new version of the
  // ticket (or another ticket) is a reason to read the body again.
  const detailCardVersion = createMemo(() => props.card.updatedAt);

  let bodyIssueId: string | undefined;
  let bodyPendingId: string | undefined;
  createEffect(
    () =>
      `${detailCardId() ?? ""}:${detailCardVersion()}:${connected()}:${bodyReload()}`,
    () => {
      const issueId = detailCardId();
      if (!issueId) {
        setBodyStatus("idle");
        return;
      }
      // One read per ticket in flight: a connection or revision change while the
      // store is answering must not queue a second one behind it.
      if (bodyPendingId === issueId) return;
      // A refresh of the same ticket must not empty the panel: clearing it
      // collapses the content, and the scroll with it (ob-3i5.21). The previous
      // read stays on screen until the new one arrives and differs.
      if (issueId !== bodyIssueId) {
        bodyIssueId = issueId;
        setTicketBody(undefined);
      }
      if (!props.client || !connected()) {
        setBodyStatus("idle");
        return;
      }
      setBodyStatus("loading");
      bodyPendingId = issueId;
      void fetchTicketBody(props.client, issueId)
        .then((next) => {
          if (detailCardId() !== issueId) return;
          // Background refreshes are frequent; an equal read must not become a
          // new state, or the reader pays for a render that changes nothing.
          setTicketBody((current) => (sameTicketBody(current, next) ? current : next));
          setBodyStatus("ready");
        })
        .catch((error: unknown) => {
          if (detailCardId() !== issueId) return;
          if (isNotFoundError(error)) {
            // The ticket is gone: nothing on screen can become true by retrying.
            setTicketBody(undefined);
            setBodyStatus("not_found");
            return;
          }
          setBodyStatus("error");
        })
        .finally(() => {
          if (bodyPendingId === issueId) bodyPendingId = undefined;
        });
    },
  );
  const reloadBody = () => setBodyReload((value) => value + 1);
  // Comments feed both the Activity and the Progress tab; one load serves both.
  const commentsWanted = createMemo(() => {
    const tab = state().detailTab;
    return tab === "overview" || tab === "activity" || tab === "progress";
  });
  const isEpic = createMemo(() => card().metadata?.tickets?.type === "epic");
  // The thread follows the ticket's comments version, not every republish: an
  // edit or a new comment changes it, a snapshot refresh does not (ob-3i5.195).
  const commentsVersion = createMemo(() => ticketCommentsReadKey(card(), commentsReload()));
  let commentsIssueId: string | undefined;
  let commentsPendingId: string | undefined;
  createEffect(
    () => `${detailCardId() ?? ""}:${commentsVersion()}:${connected()}:${commentsWanted()}`,
    () => {
      const issueId = detailCardId();
      if (!issueId || !commentsWanted() || commentsPendingId === issueId) return;
      if (issueId !== commentsIssueId) {
        commentsIssueId = issueId;
        setTicketComments(undefined);
      }
      if (!props.client || !connected()) {
        setCommentsStatus("idle");
        return;
      }
      setCommentsStatus("loading");
      commentsPendingId = issueId;
      void readTicketComments(
        props.client,
        issueId,
        ticketCommentsReadKey(card(), commentsReload()),
      )
        .then((next) => {
          if (detailCardId() !== issueId) return;
          setTicketComments((current) => (sameTicketComments(current, next) ? current : next));
          setCommentsStatus("ready");
        })
        .catch(() => {
          if (detailCardId() === issueId) setCommentsStatus("error");
        })
        .finally(() => {
          if (commentsPendingId === issueId) commentsPendingId = undefined;
        });
    },
  );
  const reloadComments = () => setCommentsReload((value) => value + 1);
  let childrenIssueId: string | undefined;
  let childrenPendingId: string | undefined;
  createEffect(
    () =>
      `${detailCardId() ?? ""}:${detailCardVersion()}:${connected()}:${isEpic()}:${childrenReload()}`,
    () => {
      const issueId = detailCardId();
      if (!issueId || !isEpic() || childrenPendingId === issueId) return;
      if (issueId !== childrenIssueId) {
        childrenIssueId = issueId;
        setTicketChildren(undefined);
      }
      if (!props.client || !connected()) {
        setChildrenStatus("idle");
        return;
      }
      setChildrenStatus("loading");
      childrenPendingId = issueId;
      void fetchTicketChildren(props.client, issueId)
        .then((next) => {
          if (detailCardId() !== issueId) return;
          setTicketChildren((current) => {
            const merged = keepKnownChildren(current, next);
            return sameTicketChildren(current, merged) ? current : merged;
          });
          setChildrenStatus("ready");
        })
        .catch(() => {
          if (detailCardId() === issueId) setChildrenStatus("error");
        })
        .finally(() => {
          if (childrenPendingId === issueId) childrenPendingId = undefined;
        });
    },
  );
  const reloadChildren = () => setChildrenReload((value) => value + 1);
  // A refresh may add or remove blocks while the ticket is being read; the body
  // keeps the reader where it was and clamps when the content shrinks.
  let detailBody: HTMLElement | undefined;
  let bodyAnchor: ScrollAnchor | undefined;
  const rememberScroll = () => {
    if (detailBody) bodyAnchor = captureAnchor(detailBody);
  };
  createEffect(
    () => ticketBody(),
    () => {
      // Runs after the DOM committed the new body.
      if (detailBody && bodyAnchor) bodyAnchor = restoreAnchor(detailBody, bodyAnchor);
      else rememberScroll();
    },
  );
  const editors = new Set<FactoryInlineText>();
  let body: HTMLElement | undefined;
  const tabButtons = createElementRefs<HTMLButtonElement>();
  const registerEditor = (editor: FactoryInlineText) => {
    editors.add(editor);
    return () => editors.delete(editor);
  };
  const drawerOwner = createMemo(() => getFactoryState(props.host));
  createEffect(drawerOwner, (detailState) => {
    detailEditors.set(detailState, editors);
    return () => {
      if (detailEditors.get(detailState) === editors) {
        detailEditors.delete(detailState);
        inlineDiscardOpen.delete(detailState);
      }
    };
  });
  const [idCopyHint, setIdCopyHint] = createSignal<"idle" | "copied" | "manual">("idle");
  let ticketIdElement: HTMLElement | undefined;
  let copyReset: ReturnType<typeof setTimeout> | undefined;
  const settleIdCopy = (next: "copied" | "manual") => {
    setIdCopyHint(next);
    if (copyReset) clearTimeout(copyReset);
    copyReset = setTimeout(() => setIdCopyHint("idle"), 2000);
  };
  onCleanup(() => {
    if (copyReset) clearTimeout(copyReset);
  });
  const copyTicketId = async () => {
    try {
      if (!navigator.clipboard?.writeText) throw new Error("clipboard unavailable");
      await navigator.clipboard.writeText(card().id);
      settleIdCopy("copied");
    } catch {
      const selection = window.getSelection();
      if (selection && ticketIdElement) {
        const range = document.createRange();
        range.selectNodeContents(ticketIdElement);
        selection.removeAllRanges();
        selection.addRange(range);
      }
      settleIdCopy("manual");
    }
  };
  const requestTransition = (transition: () => void) => {
    return requestFactoryDetailTransition(state(), transition, props.onRequestUpdate);
  };
  const dismissDetails = () =>
    requestTransition(() => {
      closeFactoryCardDetails(state());
      props.onRequestUpdate?.();
    });
  // A ticket opened from a relation or the parent has no row on the board. Once
  // the store says it is gone there is nothing left to read and nothing a retry
  // could recover, so the drawer closes itself. A draft always wins: never close
  // over unsaved work (ob-3i5.71).
  createEffect(
    () => bodyStatus(),
    (status) => {
      if (status !== "not_found") return;
      const owner = state();
      const id = owner.detailCardId;
      if (!id || owner.detailFallbackCard?.id !== id || owner.draftOpen) return;
      const hasDraft = [...editors].some(
        (editor) => editor.hasUnsavedChanges || editor.pendingSave,
      );
      if (hasDraft) return;
      closeFactoryCardDetails(owner);
      props.onRequestUpdate?.();
    },
  );
  // A link inside the drawer is a transition too: an unsaved edit is offered the
  // same discard dialog instead of being thrown away by the navigation
  // (ob-3i5.40).
  const openReference = (issueId: string) =>
    new Promise<boolean>((resolve) => {
      const started = requestTransition(() => {
        void openTicketReference(state(), props.client, issueId).then((opened) => {
          props.onRequestUpdate?.();
          resolve(opened);
        });
      });
      // Deferred to the discard dialog: it runs the transition once the edit is
      // resolved, so the link owes no further answer here.
      if (!started) resolve(false);
    });
  const navigateAutomation = (event: MouseEvent) => {
    if (
      event.defaultPrevented ||
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey
    ) {
      return;
    }
    const link = event.currentTarget;
    if (!(link instanceof HTMLAnchorElement) || (link.target && link.target !== "_self")) {
      return;
    }
    let requesting = true;
    const proceed = requestTransition(() => {
      // Clean clicks retain native navigation. Replay a deferred click only after discard.
      if (!requesting && link.isConnected) {
        link.click();
      }
    });
    requesting = false;
    if (!proceed) {
      event.preventDefault();
    }
  };
  const action = createMemo(() => getCardActionState(props, card()));
  // ticket: the drawer header carries the same accent as the card (ob-3i5.83).
  const epicColorStyle = createMemo(() => {
    const current = state();
    const color = epicColorLookup(current.cards, current.epicColors)?.get(card().id);
    return color ? { "--factory-epic-color": epicColorVar(color) } : undefined;
  });
  const selectTab = (tab: FactoryUiState["detailTab"], target: EventTarget | null) => {
    if (tab !== state().detailTab && target instanceof HTMLElement) {
      if (body) {
        body.scrollTop = 0;
      }
    }
    state().detailTab = tab;
    props.onRequestUpdate?.();
  };
  const revealDeliveryControls = () => {
    selectTab("overview", document.activeElement);
    queueMicrotask(() => {
      if (!body) return;
      const target = body.querySelector<HTMLElement>(".factory-delivery-evidence");
      if (!target) return;
      body.scrollTop += target.getBoundingClientRect().top - body.getBoundingClientRect().top;
      target.focus({ preventScroll: true });
    });
  };
  const lifecycle = createMemo(() =>
    getFactoryLifecycle(card(), props.sessions, props.sessionResolution, props.workspaceId),
  );
  const formatted = createMemo(() => formatLifecycle(lifecycle()));
  const comments = createMemo(() => [...(card().metadata?.comments ?? [])]);
  const boardId = () => factoryCardBoardId(card());
  const board = () => state().boards.find((entry) => entry.id === boardId());
  const events = createMemo(() => (card().events ?? []).toReversed());
  const dependencies = createMemo(() =>
    getFactoryDependencyState(card(), state().cards, !state().nextCursor),
  );
  const technical = createMemo(() => technicalDetailsData(card(), action().linkedSessionKey));
  // ticket: Overview and Details only. There is no session to inspect and the read
  // surface exposes no comment or event feed yet (ob-tj6.13), so those tabs are
  // absent rather than empty.
  const tabs = () =>
    [
      { id: "overview", label: t("factory.detailTabOverview") },
      { id: "progress", label: t("factory.detailTabProgress") },
      { id: "activity", label: t("factory.detailTabComments") },
      { id: "details", label: t("factory.detailTabDetails") },
    ] as const;
  const activeTab = () =>
    tabs().some((tab) => tab.id === state().detailTab) ? state().detailTab : "overview";
  const detailsDialog = (
    <Dialog
      {...{
        returnFocusTarget: initialReturnFocusTarget,
        className: "drawer drawer--floating",
        label: card().title,
        description: lifecycle().session?.displayName ?? formatted().detail,
        style:
          "--openclaw-modal-width: 620px; --openclaw-modal-backdrop-filter: none; --openclaw-modal-backdrop-color: rgba(0, 0, 0, 0.24);",
        onCancel: dismissDetails,
      }}
    >
      <>
        <aside id={factoryCardDetailDrawerId} class="factory-detail-drawer">
          <div class="factory-detail">
            <header
              class={[
                "factory-detail__header",
                epicColorStyle() ? "factory-detail__header--epic-color" : "",
              ]}
              style={epicColorStyle()}
            >
              <div class="factory-detail__header-main">
                {/* ticket: the drawer names the same identity the card carries. */}
                <Show when={card().metadata?.tickets?.type === "epic"}>
                  <span class="factory-epic-chip" title={t("factory.epicHint")}>
                    <span class="factory-epic-chip__icon" aria-hidden="true">
                      {icons.layers}
                    </span>
                    {t("factory.epicBadge")}
                  </span>
                </Show>
                <CardNoCheckoutChip card={card()} />
                <h2 id={factoryCardDetailTitleId} tabindex="-1" autofocus>
                  <span class="sr-only">{t("factory.detailTitle")}: </span>
                  <InlineText
                    owner={props}
                    card={card()}
                    field={"title"}
                    register={registerEditor}
                    disabled={action().busy}
                    readOnly={!action().writable || action().archived}
                  />
                </h2>
                <button
                  type="button"
                  class="factory-detail__ticket-id"
                  aria-label={t("factory.copyIdLabel", { id: card().id })}
                  title={t("factory.copyIdHint")}
                  onClick={() => void copyTicketId()}
                >
                  <span
                    class="factory-detail__ticket-id-value"
                    ref={ticketIdElement}
                  >
                    {card().id}
                  </span>
                </button>
                <span class="sr-only factory-detail__copy-status" aria-live="polite">
                  {idCopyHint() === "copied"
                    ? t("factory.copied")
                    : idCopyHint() === "manual"
                      ? t("factory.copyManual")
                      : ""}
                </span>
              </div>
              <div class="factory-detail__header-actions">
                {action().writable ? (
                  <>
                    <button
                      class="btn btn--icon factory-detail__icon"
                      type="button"
                      popovertarget="factory-detail-actions"
                      aria-label={t("factory.cardActions")}
                      aria-haspopup="true"
                      aria-expanded="false"
                    >
                      {icons.moreHorizontal}
                    </button>
                    <div
                      id="factory-detail-actions"
                      class="factory-detail__menu"
                      popover="auto"
                      role="group"
                      aria-label={t("factory.cardActions")}
                      ref={factoryPopoverRef("end")}
                      onClick={closeFactoryPopoverOnAction}
                    >
                      {/* Same actions, order and grouping as the board card menu. */}
                      <TicketCardMenuContent
                        factory={props}
                        card={card()}
                        requestAction={requestTransition}
                        autofocusFirst="edit"
                      />
                    </div>
                  </>
                ) : undefined}
                <button
                  class="btn btn--icon factory-detail__icon factory-detail__close"
                  type="button"
                  aria-label={t("common.close")}
                  onClick={dismissDetails}
                >
                  {icons.x}
                </button>
              </div>
            </header>
            <div class="factory-detail__actions factory-detail__header-execution">
              <OpenSessionCardAction factory={props} session={action().sessionTarget}
                onCreate={!action().sessionTarget && action().sessionCreatable
                  ? () => openTicketDiscussionSession(props, card())
                  : undefined}
                options={{
                  keepUnavailable: true,
                  busy: action().sessionRunState === "active",
                  requestAction: requestTransition,
                  disabled: Boolean(action().sessionUnavailableReason),
                  description: action().sessionUnavailableReason ?? undefined,
                  title: action().sessionUnavailableReason ?? action().sessionTarget?.sessionKey,
                }} />
              <CardStatusActionBar
                factory={props}
                card={card()}
                detail
                requestAction={requestTransition}
                onReview={revealDeliveryControls}
              />
            </div>
            <div
              class="factory-detail__tabs"
              role="tablist"
              aria-label={t("factory.detailTitle")}
              onKeyDown={(event) => {
                const index = tabs().findIndex((tab) => tab.id === activeTab());
                let next: number;
                if (event.key === "ArrowRight") {
                  next = (index + 1) % tabs().length;
                } else if (event.key === "ArrowLeft") {
                  next = (index + tabs().length - 1) % tabs().length;
                } else if (event.key === "Home") {
                  next = 0;
                } else if (event.key === "End") {
                  next = tabs().length - 1;
                } else {
                  return;
                }
                const nextTab = tabs()[next];
                if (!nextTab) {
                  return;
                }
                event.preventDefault();
                selectTab(nextTab.id, event.currentTarget);
                tabButtons.get(nextTab.id)?.focus();
              }}
            >
              <For each={tabs()} keyed={(tab) => tab.id}>
                {(tab) => (
                  <button
                    type="button"
                    role="tab"
                    ref={tabButtons.ref(() => tab().id)}
                    id={`factory-detail-tab-${tab().id}`}
                    aria-controls={`factory-detail-panel-${tab().id}`}
                    aria-selected={activeTab() === tab().id ? "true" : "false"}
                    tabindex={activeTab() === tab().id ? "0" : "-1"}
                    onClick={(event: MouseEvent) => selectTab(tab().id, event.currentTarget)}
                  >
                    {tab().label}
                  </button>
                )}
              </For>
            </div>
            <div
              class="factory-detail__body"
              ref={[
                factoryScrollFadeRef(),
                (element) => {
                  body = element;
                  detailBody = element;
                  // Remember the position as the reader scrolls, so a later
                  // content change can be corrected against it.
                  bodyAnchor = captureAnchor(element);
                  element.addEventListener("scroll", rememberScroll, { passive: true });
                },
              ]}
            >
              <section
                class="factory-detail__tabpanel"
                id="factory-detail-panel-overview"
                role="tabpanel"
                aria-labelledby="factory-detail-tab-overview"
                tabindex="0"
                hidden={activeTab() !== "overview"}
              >
                <div class="factory-detail__layout">
                  <aside
                    class="factory-detail__properties"
                    aria-label={t("factory.detailProperties")}
                  >
                    <div class="factory-detail__row">
                      <span>{t("factory.fieldStatus")}</span>
                      {action().writable && !action().archived && state().statuses.length > 1 ? (
                        <InlineStatus factory={props} card={card()} disabled={action().busy} />
                      ) : (
                        <strong>{formatStatusLabel(card().status)}</strong>
                      )}
                    </div>
                    <div class="factory-detail__row">
                      <span>{t("factory.fieldPriority")}</span>
                      {action().writable && !action().archived ? (
                        <InlinePriority factory={props} card={card()} disabled={action().busy} />
                      ) : (
                        <strong
                          class={[
                            "factory-detail__priority",
                            `factory-detail__priority--${card().priority}`,
                          ]}
                        >
                          {renderPriorityIcon(card().priority)}
                          {formatPriorityLabel(card().priority)}
                        </strong>
                      )}
                    </div>
                    {/* ticket: an unassigned ticket has no agent; never render a default one. */}
                    <Show when={card().agentId || action().writable}>
                      <div class="factory-detail__row">
                        <span>{t("factory.fieldAgent")}</span>
                        {action().writable && !action().archived ? (
                          <InlineAgent factory={props} card={card()} disabled={action().busy} />
                        ) : (
                          <strong class="factory-detail__agent">
                            <AgentAvatar
                              {...{
                                agentId: card().agentId?.trim() ?? "",
                                label: cardAgentLabel(card(), props.agentsList),
                              }}
                            />
                            <span>{card().agentId ? cardAgentLabel(card(), props.agentsList) : t("factory.unassigned")}</span>
                          </strong>
                        )}
                      </div>
                    </Show>
                    {/* ticket: the native fields live in the same properties panel
                        as the presentation fields, so each fact is stated once
                        instead of twice with two formats (ob-3i5.89). */}
                    <DetailRow label={t("factory.fieldType")} value={card().metadata?.tickets?.type} />
                    <Show when={card().metadata?.tickets?.parentId}>
                      {(parentId) => (
                        <div class="factory-detail__row">
                          <span>{t("factory.fieldParent")}</span>
                          <TicketParentLink id={parentId()} onOpen={() => openReference(parentId())} />
                        </div>
                      )}
                    </Show>
                    <div class="factory-detail__row">
                      <span>{t("factory.fieldRelations")}</span>
                      <strong class="factory-detail__relations-summary">
                        {relationsSummary(card())}
                      </strong>
                    </div>
                    <DetailRow
                      label={t("factory.detailUpdated")}
                      value={formatUpdatedTime(card().updatedAt)}
                    />
                    {/* ticket: the ticket's board is the epic key the adapter captured. */}
                    <Show when={card().metadata?.tickets?.boardId ?? boardId()}>
                      {(key) => <DetailRow label={t("factory.detailBoard")} value={key()} />}
                    </Show>
                    <div class="factory-detail__label-group">
                      <span>{t("factory.fieldLabels")}</span>
                      <InlineText
                        owner={props}
                        card={card()}
                        field={"labels"}
                        register={registerEditor}
                        disabled={action().busy}
                        readOnly={!action().writable || action().archived}
                      />
                    </div>
                  </aside>
                  <div class="factory-detail__content">
                    <TicketDetailSection
                      factory={props}
                      card={card()}
                      body={ticketBody()}
                      status={bodyStatus()}
                      reload={reloadBody}
                      children={ticketChildren()}
                      childrenStatus={childrenStatus()}
                      reloadChildren={reloadChildren}
                      onOpenTicket={(child) => {
                        requestTransition(() => {
                          openLinkedTicketDetails(getFactoryState(props.host), child);
                          props.onRequestUpdate?.();
                        });
                      }}
                      onOpenReference={openReference}
                    />
                    <DependencyDetailList dependencies={dependencies()} />
                    <Show when={shouldShowDeliveryEvidence(card())}>
                      <DeliveryEvidencePanel factory={props} card={card()} />
                    </Show>
                    <DispatchHistory
                      comments={ticketComments()}
                      status={commentsStatus()}
                      reload={reloadComments}
                    />
                    {/* ticket: notes close the Overview content, after the ticket's
                        own description, children, relations and dependencies. */}
                    <TicketNotesSection
                      factory={props}
                      card={card()}
                      notes={ticketBody()?.notes}
                      ready={ticketBody() !== undefined}
                      reload={reloadBody}
                      register={registerEditor}
                      disabled={action().busy}
                      writable={action().writable}
                      archived={action().archived}
                    />
                  </div>
                </div>
              </section>
              <section
                class="factory-detail__tabpanel factory-detail__activity-panel"
                id="factory-detail-panel-activity"
                role="tabpanel"
                aria-labelledby="factory-detail-tab-activity"
                tabindex="0"
                hidden={activeTab() !== "activity"}
              >
                <TicketActivity
                  card={card()}
                  client={props.client}
                  connected={props.connected}
                  comments={ticketComments()}
                  status={commentsStatus()}
                  reload={reloadComments}
                  writable={action().writable}
                  onRequestUpdate={() => props.onRequestUpdate?.()}
                />
              </section>
              <section
                class="factory-detail__tabpanel factory-detail__progress-panel"
                id="factory-detail-panel-progress"
                role="tabpanel"
                aria-labelledby="factory-detail-tab-progress"
                tabindex="0"
                hidden={activeTab() !== "progress"}
              >
                <TicketProgress
                  card={card()}
                  active={activeTab() === "progress"}
                  client={props.client}
                  comments={ticketComments()}
                  notes={ticketBody()?.notes}
                  status={commentsStatus()}
                  reload={reloadComments}
                  writable={action().writable}
                  live={action().live}
                  onRequestUpdate={() => props.onRequestUpdate?.()}
                  onOpenSession={(sessionKey) =>
                    revealStartedSession(props, { ticketId: card().id, sessionKey })
                  }
                  onRequestSessionRecovery={() => {
                    state().detailTab = "overview";
                    props.onRequestUpdate?.();
                    queueMicrotask(() => {
                      document.querySelector<HTMLButtonElement>(
                        "#factory-detail-tab-overview",
                      )?.focus();
                    });
                  }}
                />
              </section>
              <TechnicalDetails
                data={technical()}
                active={state().detailTab === "details"}
                content={
                  <>
                    <DetailAdvancedProperties
                      factory={props}
                      card={card()}
                      writable={action().writable && !action().archived}
                      live={action().live}
                      busy={action().busy}
                    />
                    <div class="factory-detail__advanced-worktrees">
                      <WorktreeDetailRow
                        factory={props}
                        card={card()}
                        session={lifecycle().session}
                      />
                    </div>
                  </>
                }
              />
            </div>
          </div>
        </aside>
        <FactoryErrorToast owner={state()} error={visibleError()} />
      </>
    </Dialog>
  );
  return (
    <>
      {detailsDialog}
      {inlineDiscardOpen.has(state()) ? (
        <CardDiscardDialog
          {...{
            title: t("factory.discardChangesTitle"),
            onKeepEditing: () => {
              const cancel = inlineDiscardCancel.get(state());
              inlineDiscardOpen.delete(state());
              inlineDiscardCancel.delete(state());
              cancel?.();
              props.onRequestUpdate?.();
            },
            onDiscard: () => {
              const transition = inlineDiscardOpen.get(state());
              inlineDiscardOpen.delete(state());
              inlineDiscardCancel.delete(state());
              for (const editor of editors) {
                editor.discardDraft();
              }
              transition?.();
              props.onRequestUpdate?.();
            },
          }}
        />
      ) : undefined}
    </>
  );
}

/**
 * factory: the native ticket view. The card carries the summary; the body comes from
 * one read per open ticket, with explicit states so a failure offers a retry
 * instead of an empty panel.
 */
