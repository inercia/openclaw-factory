/** @jsxImportSource @solidjs/web */
import { asDateTimestampMs } from "openclaw/plugin-sdk/string-coerce-runtime";
import { createEffect, createMemo, createSignal, For, Show } from "solid-js";
import { t } from "../../i18n/index.ts";
import type { createElementRefs } from "../../lib/element-refs.ts";
import {
  getCardAlerts,
  getCardSchedulingBlock,
  visibleCardAlerts,
} from "../../lib/workboard/card-alerts.ts";
import {
  collapsedEpicIdsFor,
  pruneFactorySelectionForCollapse,
  toggleFactoryEpicCollapsed,
} from "../../lib/workboard/collapse.ts";
import { getFactoryDependencyState } from "../../lib/workboard/card-state.ts";
import { epicColorLookup, epicColorVar } from "../../lib/workboard/epic-color.ts";
import type { FactoryCardNesting } from "../../lib/workboard/derived.ts";
import { cardActionKind } from "../../lib/workboard/in-flight.ts";
import { getFactoryLifecycle } from "../../lib/workboard/lifecycle.ts";
import type { FactoryCard } from "../../lib/workboard/types.ts";
import { getCardActionState, CardMoveControl } from "./view-card-actions.tsx";
import {
  CardAlertView,
  CardClosedTime,
  CardUpdatedTime,
  CardPriority,
  CardMeta,
  CardWorktreeChip,
  CardCounts,
  CardSession,
} from "./view-card-content.tsx";
import { openCardDetails, factoryCardDetailDrawerId } from "./view-card-details.tsx";
import { equalCardActions, FactoryCardMenuTrigger } from "./view-card-menu.tsx";
import { factoryViewState, type FactoryProps } from "./view-helpers.tsx";
import { icons } from "../../components/icons.tsx";
import { retryFactoryBusy } from "../../lib/factory/busy-retry.ts";
import { getSessionStatus } from "./view-session-status.tsx";
function isCardActionTarget(event: Event): boolean {
  return event.target instanceof Element
    ? Boolean(event.target.closest("button, a, input, select, textarea, details"))
    : false;
}
export type FactoryCardSurface = "page" | "widget" | "list";
export function FactoryCardView(input: {
  factory: FactoryProps;
  card: FactoryCard;
  surface: FactoryCardSurface;
  /** Child tickets of this epic currently shown on the board view. */
  epicDescendantCount?: number;
  cardRefs?: ReturnType<typeof createElementRefs<HTMLElement>>;
  nesting?: FactoryCardNesting;
  /**
   * Board surface only: the active board holds more than ten closed tickets, so
   * a closed card collapses to its title, closed time and row actions.
   */
  reduced?: boolean;
  /** Collapse state the board resolved, including its reduced closed default. */
  epicCollapsed?: boolean;
  /** The board's reduced closed default is what keeps this epic collapsed. */
  epicDefaultCollapsed?: boolean;
}) {
  const state = factoryViewState(() => input.factory);
  const action = createMemo(
    () => {
      void input.factory.revision;
      return getCardActionState(input.factory, input.card);
    },
    {
      equals: equalCardActions,
    },
  );
  const widget = createMemo(() => input.surface === "widget");
  const dependencies = createMemo(() =>
    getFactoryDependencyState(input.card, state().cards, !state().nextCursor),
  );
  const lifecycle = createMemo(() =>
    getFactoryLifecycle(
      input.card,
      input.factory.sessions,
      input.factory.sessionResolution,
      input.factory.workspaceId,
    ),
  );
  const now = createMemo(() => {
    void input.factory.revision;
    return Date.now();
  });
  const updatedAt = createMemo(() => asDateTimestampMs(input.card.updatedAt));
  const reducedCard = createMemo(
    () => input.reduced === true && input.surface === "page" && input.card.status === "closed",
  );
  // ticket: the adapter normally carries the closed timestamp; the native
  // metadata and finally the update time keep the label when it does not.
  const closedAt = createMemo(
    () =>
      asDateTimestampMs(input.card.completedAt) ??
      asDateTimestampMs(input.card.metadata?.tickets?.closedAt) ??
      asDateTimestampMs(input.card.updatedAt),
  );
  const sessionStatus = createMemo(() => getSessionStatus(input.card, lifecycle(), now()));
  const [integrationBlockReason, setIntegrationBlockReason] = createSignal<string | undefined>();
  createEffect(
    () => [
      input.factory.client,
      input.card.id,
      input.card.status,
      input.card.metadata?.delivery?.revision,
      input.factory.revision,
    ],
    () => {
      const client = input.factory.client;
      if (!client || input.card.status !== "ready_to_integrate" ||
          input.card.metadata?.delivery?.status !== "valid") {
        setIntegrationBlockReason(undefined);
        return;
      }
      const controller = new AbortController();
      void retryFactoryBusy(
        () => client.request("factory.cards.integrationPreview", { id: input.card.id }),
        {
          signal: controller.signal,
          baseDelayMs: 1_000,
          maxDelayMs: 1_000,
          onRetry: () => setIntegrationBlockReason("Integration preflight is busy; retrying"),
        },
      )
        .then((value) => {
          if (controller.signal.aborted) return;
          const record = value as
            | { blockReason?: unknown; implementationAlreadyPresent?: unknown }
            | undefined;
          // An already-landed source is a delivered state, not a blocked merge.
          if (record?.implementationAlreadyPresent === true && record.blockReason === undefined) {
            setIntegrationBlockReason(undefined);
            return;
          }
          const reason = record?.blockReason;
          setIntegrationBlockReason(typeof reason === "string" ? reason : undefined);
        })
        .catch(() => {
          if (!controller.signal.aborted) setIntegrationBlockReason("Integration preflight is unavailable");
        });
      return () => controller.abort();
    },
  );
  const alerts = createMemo(() =>
    visibleCardAlerts(
      [
        ...getCardAlerts(
          input.card,
          lifecycle(),
          dependencies(),
          now(),
          state().deliveryPolicy,
        ),
        ...(integrationBlockReason()
          ? [{
              kind: "delivery" as const,
              severity: "warning" as const,
              title: integrationBlockReason()!,
              timestamp: input.card.updatedAt,
            }]
          : []),
      ],
      sessionStatus().visible || sessionStatus().state === "running"
        ? sessionStatus().state
        : undefined,
    ),
  );
  const schedulingBlock = createMemo(() => getCardSchedulingBlock(input.card, {
    knownAgentIds: input.factory.agentsList?.agents.map((agent) => agent.id) ?? null,
    worktreePolicy: input.factory.sessionWorktree?.mode ?? "off",
    parked: state().schedulerParked,
    readyIds: state().readyIds,
    readyExplanations: state().readyExplanations,
  }));
  const showDetails = () => {
    openCardDetails(state(), input.card);
    input.factory.onRequestUpdate?.();
  };
  const MoveAction = () => (
    <>
      {!action().archived && (action().writable || widget()) ? (
        <CardMoveControl
          factory={input.factory}
          card={input.card}
          busy={action().busy || !action().writable}
          options={{
            wide: widget(),
          }}
        />
      ) : null}
    </>
  );
  // ticket: an epic is the native issue type, not a title, an ID, a label or a
  // parent that happens to have children (ob-tj6.34).
  const epic = createMemo(() => input.card.metadata?.tickets?.type === "epic");
  const collapsibleEpic = createMemo(
    () => epic() && (input.epicDescendantCount ?? 0) > 0,
  );
  // Which action owns the ticket right now, so the busy card says what it is
  // doing instead of only dimming (ob-3i5.226.5).
  const busyAction = createMemo(() => cardActionKind(state(), input.card.id));
  // The board index already applied the reduced closed default; without one
  // (a widget), the reader's own collapse set is the whole state.
  const collapsedEpic = createMemo(
    () => input.epicCollapsed ?? collapsedEpicIdsFor(state()).has(input.card.id),
  );
  const toggleEpic = (event: MouseEvent, button: HTMLButtonElement) => {
    // The toggle is a card action: it must never open the drawer, select, or drag.
    event.stopPropagation();
    toggleFactoryEpicCollapsed(state(), input.card.id, {
      defaultCollapsed: input.epicDefaultCollapsed === true,
    });
    pruneFactorySelectionForCollapse(state());
    input.factory.onRequestUpdate?.();
    // If focus sat on a descendant row that just disappeared, the epic remains.
    queueMicrotask(() => {
      if (!document.activeElement || document.activeElement === document.body) {
        button.focus({ preventScroll: true });
      }
    });
  };
  const EpicToggle = (props: { list?: boolean }) => {
    let button!: HTMLButtonElement;
    return (
      <Show when={collapsibleEpic()}>
        <button
          ref={(element) => {
            button = element;
          }}
          class={[
            "factory-card__epic-toggle",
            props.list ? "factory-card__epic-toggle--list" : "",
            collapsedEpic() ? "factory-card__epic-toggle--collapsed" : "",
          ]}
          type="button"
          draggable="false"
          aria-expanded={collapsedEpic() ? "false" : "true"}
          aria-label={t(
            collapsedEpic() ? "factory.expandEpicChildren" : "factory.collapseEpicChildren",
            { title: input.card.title },
          )}
          title={t(
            collapsedEpic() ? "factory.expandEpicChildren" : "factory.collapseEpicChildren",
            { title: input.card.title },
          )}
          onMouseDown={(event) => event.stopPropagation()}
          onClick={(event) => toggleEpic(event, button)}
        >
          <span aria-hidden="true">{collapsedEpic() ? icons.plus : icons.minus}</span>
        </button>
      </Show>
    );
  };
  // ticket: one accent per epic subtree, from the epic's id (ob-3i5.83). The
  // lookup is cached per snapshot, so a row pays a map read, not a walk.
  const epicColor = createMemo(() => {
    const current = state();
    return epicColorLookup(current.cards, current.epicColors)?.get(input.card.id);
  });
  const epicColorStyle = createMemo(() => {
    const color = epicColor();
    return color ? { "--factory-epic-color": epicColorVar(color) } : undefined;
  });
  const depth = createMemo(() => input.nesting?.depth ?? 0);
  const nestedParentId = createMemo(() => input.nesting?.parentId ?? null);
  const crossColumnParentId = createMemo(() => input.nesting?.crossColumnParentId ?? null);
  const selected = createMemo(() => state().selectedCardIds.has(input.card.id));
  const dragged = createMemo(() => state().draggedCardId === input.card.id);
  const detailOpen = createMemo(() => state().detailCardId === input.card.id);
  const draggable = createMemo(
    () => action().writable && !action().archived && !state().dispatching && !state().nextCursor,
  );
  const alertDescriptionId = createMemo(
    () => `factory-card-alert-${input.surface}-${input.card.id}`,
  );
  const selectable = createMemo(() => !widget() && action().writable && !action().archived);
  const selectionMode = createMemo(() => selectable() && state().selectedCardIds.size > 0);
  const toggleSelection = () => {
    if (!selectable() || action().busy || state().dispatching) {
      return;
    }
    if (state().selectedCardIds.has(input.card.id)) {
      state().selectedCardIds.delete(input.card.id);
    } else {
      state().selectedCardIds.add(input.card.id);
    }
    input.factory.onRequestUpdate?.();
  };
  // ticket: the ellipsis is a navigation affordance, not a write. It exists for
  // every card; the menu decides which actions it can offer.
  const ActionsMenu = () => (
    <Show when={!widget()}>
      <div class="factory-card__action-menu">
        <FactoryCardMenuTrigger cardId={input.card.id} />
      </div>
    </Show>
  );
  const ReferenceRow = () => (
    <div class="factory-card__reference-row">
      <span class="factory-card__id factory-truncate">{input.card.id}</span>
      <Show when={crossColumnParentId()}>
        {(parentId) => (
          <span
            class="factory-card__parent-marker factory-truncate"
            title={t("factory.childOf", { id: parentId() })}
          >
            {t("factory.childOf", { id: parentId() })}
          </span>
        )}
      </Show>
    </div>
  );
  const ListContents = () => (
    <>
      {input.surface === "list" ? (
        <>
          <div class="factory-list-row__priority">
            <CardPriority card={input.card} />
          </div>
          <div class="factory-list-row__identity">
            <div class="factory-list-row__title">
              <h3
                class="factory-truncate"
                title={[input.card.title, input.card.notes].filter(Boolean).join("\n\n")}
              >
                {input.card.title}
              </h3>
              {input.card.labels.length ? (
                <div class="factory-card__labels">
                  <For each={input.card.labels.slice(0, 1)} keyed={(label) => label}>
                    {(label) => (
                      <span class="factory-chip factory-truncate" title={label()}>
                        {label()}
                      </span>
                    )}
                  </For>
                  {input.card.labels.length > 1 ? (
                    <span
                      class="factory-chip"
                      title={input.card.labels.slice(1).join(", ")}
                      aria-label={t("factory.cardMoreLabels", {
                        count: String(input.card.labels.length - 1),
                        labels: input.card.labels.slice(1).join(", "),
                      })}
                    >
                      +{input.card.labels.length - 1}
                    </span>
                  ) : null}
                </div>
              ) : null}
              {action().archived ? (
                <span class="factory-card__archived">{t("factory.archived")}</span>
              ) : null}
            </div>
            <ReferenceRow />
            <div class="factory-list-row__context">
              {alerts().length ? (
                <div class="factory-list-row__alert">
                  <CardAlertView alerts={alerts()} descriptionId={alertDescriptionId()} />
                </div>
              ) : null}
              <CardCounts
                card={input.card}
                recovery={state().schedulerRecovery?.get(input.card.id)}
                scheduling={schedulingBlock()}
              />
              <CardWorktreeChip card={input.card} session={lifecycle().session} />
            </div>
          </div>
          <div class="factory-list-row__session">
            <CardSession
              factory={input.factory}
              card={input.card}
              lifecycle={lifecycle()}
              status={sessionStatus()}
            />
          </div>
          <div class="factory-list-row__updated">
            <CardUpdatedTime updatedAt={updatedAt()} now={now()} />
          </div>
          <div class="factory-list-row__actions">
            <EpicToggle list />
            <ActionsMenu />
          </div>
        </>
      ) : null}
    </>
  );
  // ticket: a closed column can hold dozens of tickets. One row keeps the title,
  // the closed time, the alert indicator and the two card actions reachable
  // without giving history the height of live work (ob-3i5.225).
  const ReducedContents = () => (
    <div class="factory-card__reduced">
      <h3 class="factory-card__reduced-title factory-truncate" title={input.card.title}>
        {input.card.title}
      </h3>
      <div class="factory-card__reduced-meta">
        <CardAlertView alerts={alerts()} descriptionId={alertDescriptionId()} markerOnly />
        <CardClosedTime closedAt={closedAt()} now={now()} />
        <EpicToggle />
        <ActionsMenu />
      </div>
    </div>
  );
  return (
    <article
      ref={input.cardRefs?.ref(() => input.card.id)}
      class={[
        "factory-card",
        input.surface === "list" ? "factory-card--list" : "",
        `priority-${input.card.priority}`,
        action().busy ? "factory-card--busy" : "",
        action().archived ? "factory-card--archived" : "",
        dragged() ? "factory-card--dragging" : "",
        selected() ? "factory-card--selected" : "",
        epic() ? "factory-card--epic" : "",
        depth() > 0 ? "factory-card--nested" : "",
        epicColor() ? "factory-card--epic-color" : "",
        widget() ? "factory-card--widget" : "factory-card--openable",
        reducedCard() ? "factory-card--reduced" : "",
      ]}
      style={epicColorStyle()}
      data-nest-depth={depth() > 0 ? String(depth()) : undefined}
      role={widget() ? undefined : "button"}
      tabindex={widget() ? undefined : "0"}
      aria-busy={busyAction() ? "true" : undefined}
      aria-pressed={selectionMode() ? (selected() ? "true" : "false") : undefined}
      aria-describedby={alerts().length ? alertDescriptionId() : undefined}
      aria-keyshortcuts={selectable() ? "Shift+Enter Shift+Space" : undefined}
      data-busy-action={busyAction()}
      title={
        widget() || !selectionMode()
          ? busyAction()
            ? t("factory.cardBusy")
            : undefined
          : t(selected() ? "factory.deselectCard" : "factory.selectCard", {
              title: input.card.title,
            })
      }
      aria-haspopup={widget() || selectionMode() ? undefined : "dialog"}
      aria-expanded={widget() || selectionMode() ? undefined : detailOpen() ? "true" : "false"}
      aria-controls={widget() || selectionMode() ? undefined : factoryCardDetailDrawerId}
      draggable={draggable() ? "true" : "false"}
      onMouseDown={(event) => {
        if (event.button === 0 && event.shiftKey && selectable() && !isCardActionTarget(event)) {
          event.preventDefault();
          event.currentTarget.focus({ preventScroll: true });
        }
      }}
      onClick={(event: MouseEvent) => {
        if (!widget() && !isCardActionTarget(event)) {
          if (selectionMode() || (event.shiftKey && selectable())) {
            toggleSelection();
            return;
          }
          showDetails();
        }
      }}
      onKeyDown={(event: KeyboardEvent) => {
        if (widget() || isCardActionTarget(event) || (event.key !== "Enter" && event.key !== " ")) {
          return;
        }
        if (selectionMode() || (event.shiftKey && selectable())) {
          toggleSelection();
        } else {
          showDetails();
        }
        event.preventDefault();
      }}
      onDragStart={(event) => {
        if (
          isCardActionTarget(event) ||
          !action().writable ||
          action().archived ||
          state().dispatching ||
          state().nextCursor
        ) {
          event.preventDefault();
          return;
        }
        state().draggedCardId = input.card.id;
        state().dragOverStatus = null;
        state().dragBeforeCardId = null;
        if (event.dataTransfer) {
          event.dataTransfer.effectAllowed = "move";
          event.dataTransfer.setData("text/plain", input.card.id);
          const source = event.currentTarget;
          const bounds = source.getBoundingClientRect();
          event.dataTransfer.setDragImage(
            source,
            event.clientX - bounds.left,
            event.clientY - bounds.top,
          );
        }
        input.factory.onRequestUpdate?.();
      }}
      onDragEnd={() => {
        state().draggedCardId = null;
        state().dragOverStatus = null;
        state().dragBeforeCardId = null;
        input.factory.onRequestUpdate?.();
      }}
    >
      <Show when={nestedParentId()}>
        {(parentId) => (
          <span class="sr-only">{t("factory.nestedUnder", { id: parentId() })}</span>
        )}
      </Show>
      {input.surface === "list" ? (
        <ListContents />
      ) : reducedCard() ? (
        <ReducedContents />
      ) : (
        <>
          {" "}
          {/* The badge gets its own row, so a long title can never collide with
              it (ob-3i5.37). */}
          <Show when={epic()}>
            <div class="factory-card__epic-row">
              <span class="factory-epic-chip" title={t("factory.epicHint")}>
                <span class="factory-epic-chip__icon" aria-hidden="true">
                  {icons.layers}
                </span>
                {t("factory.epicBadge")}
              </span>
              <EpicToggle />
            </div>
          </Show>
          <header class="factory-card__title">
            <h3 class="factory-truncate-two" title={input.card.title}>
              {input.card.title}
            </h3>
            <div class="factory-card__header-actions">
              <ActionsMenu />
            </div>
          </header>
          <ReferenceRow />
          <CardSession
            factory={input.factory}
            card={input.card}
            lifecycle={lifecycle()}
            status={sessionStatus()}
          />
          <CardMeta
            card={input.card}
            archived={action().archived}
            session={lifecycle().session}
          />{" "}
          <CardAlertView alerts={alerts()} descriptionId={alertDescriptionId()} />
          <CardCounts
            card={input.card}
            recovery={state().schedulerRecovery?.get(input.card.id)}
            scheduling={schedulingBlock()}
          />
          <footer class="factory-card__footer">
            <CardPriority card={input.card} />{" "}
            <CardUpdatedTime updatedAt={updatedAt()} now={now()} />
          </footer>
          {widget() ? (
            <div class="factory-card__actions factory-card__actions--widget">
              <MoveAction />
            </div>
          ) : null}
        </>
      )}
    </article>
  );
}
