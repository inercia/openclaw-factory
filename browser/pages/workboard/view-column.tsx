/** @jsxImportSource @solidjs/web */
import type { JSX } from "@solidjs/web";
import { createMemo, For, onSettled, Show } from "solid-js";
import { icons } from "../../components/icons.tsx";
import { factoryLocale } from "../../host.ts";
import { t } from "../../i18n/index.ts";
import { createElementRefs } from "../../lib/element-refs.ts";
import { shouldAutoCollapseEmptyColumn } from "../../lib/factory/empty-columns.ts";
import { isActiveFactoryCard } from "../../lib/workboard/card-state.ts";
import type { FactoryCollapseIndex } from "../../lib/workboard/collapse.ts";
import { moveCardToStatus } from "./view-card-actions.tsx";
import { readFactoryCardNesting } from "../../lib/workboard/derived.ts";
import { deliveryTransitionBlockReason } from "../../lib/workboard/delivery-lifecycle.ts";
import type { FactoryCard, FactoryStatus } from "../../lib/workboard/types.ts";
import { matchesAgentScope } from "./agent-filter.ts";
import { matchesBoardFilter } from "./board-filter.ts";
import { openCreateModal, factoryCardModalId } from "./view-card-modal.tsx";
import { FactoryCardView, type FactoryCardSurface } from "./view-card.tsx";
import { createFactoryColumnWindow } from "./view-column-window.ts";
import {
  canMutate,
  formatStatusLabel,
  factoryViewState,
  type FactoryProps,
} from "./view-helpers.tsx";
import { factoryPopoverRef } from "./view-popover.ts";
import { factoryScrollFadeRef } from "./view-scroll-fade.ts";
function dropBeforeCardId(
  event: DragEvent,
  draggedCardId: string | null,
  cards: readonly FactoryCard[],
  items: () => Iterable<HTMLElement>,
  beforeAt: (clientY: number, draggedId: string | null) => string | null | undefined,
): string | null {
  const row =
    event.target instanceof Element
      ? event.target.closest<HTMLElement>(".factory-column__item")
      : null;
  if (row && row.closest(".factory-column") === event.currentTarget) {
    if (row.dataset.cardId !== draggedCardId) {
      const bounds = row.getBoundingClientRect();
      if (event.clientY < bounds.top + bounds.height / 2) {
        return row.dataset.cardId ?? null;
      }
    }
    // A row's lower half belongs before the next card, excluding the drag source.
    const index = cards.findIndex((card) => card.id === row.dataset.cardId);
    return cards.slice(index + 1).find((card) => card.id !== draggedCardId)?.id ?? null;
  }
  const logical = beforeAt(event.clientY, draggedCardId);
  if (logical !== undefined) {
    return logical;
  }
  for (const item of items()) {
    if (item.dataset.cardId === draggedCardId) {
      continue;
    }
    const bounds = item.getBoundingClientRect();
    if (event.clientY < bounds.top + bounds.height / 2) {
      return item.dataset.cardId ?? null;
    }
  }
  return null;
}
export function FactoryColumn(input: {
  factory: FactoryProps;
  status: FactoryStatus;
  cards: FactoryCard[];
  /** Visible cards from every column, used only for the cross-column parent marker. */
  boardCards?: FactoryCard[];
  cardRefs?: ReturnType<typeof createElementRefs<HTMLElement>>;
  menuCardId?: string;
  options?: {
    surface?: FactoryCardSurface;
    boardFilter?: string;
    /** The active board exceeded the closed threshold; closed cards reduce. */
    reduceClosedCards?: boolean;
  };
  /** Presentation-only collapse resolved from the loaded snapshot. */
  collapse?: FactoryCollapseIndex;
}) {
  const visibleCards = createMemo(() => {
    const hidden = input.collapse?.hiddenIds;
    return hidden?.size ? input.cards.filter((card) => !hidden.has(card.id)) : input.cards;
  });
  const hiddenByCollapse = createMemo(() => input.cards.length - visibleCards().length);
  const rows = createElementRefs<HTMLElement>();
  const orderedRows = () =>
    visibleCards().flatMap((card) => {
      const row = rows.get(card.id);
      return row ? [row] : [];
    });
  const state = factoryViewState(() => input.factory);
  const writable = createMemo(() => {
    state();
    return canMutate(input.factory);
  });
  const surface = createMemo(() => input.options?.surface ?? "page");
  const nesting = createMemo(() => readFactoryCardNesting(input.cards, input.boardCards ?? input.cards));
  const rowDepth = (id: string) => nesting().get(id)?.depth ?? 0;
  const columnWindow = createFactoryColumnWindow({
    cards: visibleCards,
    enabled: () => surface() === "page",
    // Closed rows change height together, so the reduced mode is part of the
    // measured layout: offscreen virtualised rows must never keep the old one.
    layout: () =>
      `${state().layout}:${factoryLocale()}:${
        surface() === "page" && input.options?.reduceClosedCards ? "reduced" : "full"
      }`,
    retained: () => [
      state().draggedCardId,
      state().dragBeforeCardId,
      state().detailCardId,
      input.menuCardId,
      visibleCards().find((card) => state().selectedCardIds.has(card.id))?.id,
    ],
    rows,
  });
  const collapsible = createMemo(() => surface() !== "widget");
  // factory: new cards always start as open work, so only the Open column offers
  // creation. Other columns must not render (or even disable) the affordance.
  const canCreate = createMemo(
    () =>
      input.status === "open" &&
      surface() !== "widget" &&
      writable() &&
      input.factory.canCreate !== false,
  );
  const label = createMemo(() => formatStatusLabel(input.status));
  const hasHiddenCards = createMemo(
    () =>
      input.cards.length === 0 &&
      state().cards.some(
        (card) =>
          card.status === input.status &&
          (state().showArchived || isActiveFactoryCard(card)) &&
          matchesBoardFilter(card, input.options?.boardFilter ?? state().boardFilter) &&
          matchesAgentScope(
            card,
            input.factory.agentsList?.defaultId ?? input.factory.defaultAgentId,
            input.factory.scopeAgentId,
          ),
      ),
  );
  const columnMenuId = createMemo(() => `factory-column-menu-${input.status}`);
  const selectableCards = createMemo(() =>
    visibleCards().filter((card) => isActiveFactoryCard(card) && !state().busyCardIds.has(card.id)),
  );
  const closeColumnMenu = (event: MouseEvent) => {
    if (event.currentTarget instanceof HTMLElement) {
      event.currentTarget.closest<HTMLElement>("[popover]")?.hidePopover();
    }
  };
  const renderCreateButton = (className: string, withLabel = false) => (
    <button
      class={className}
      type="button"
      title={
        withLabel
          ? undefined
          : t("factory.newCardInColumn", {
              column: label(),
            })
      }
      aria-label={t("factory.newCardInColumn", {
        column: label(),
      })}
      aria-haspopup="dialog"
      aria-expanded={state().draftOpen ? "true" : "false"}
      aria-controls={factoryCardModalId}
      disabled={state().dispatching}
      onClick={() => {
        openCreateModal(state(), input.factory, input.status);
        input.factory.onRequestUpdate?.();
      }}
    >
      <span aria-hidden="true">{icons.plus}</span>
      {withLabel ? <span>{t("factory.newCard")}</span> : null}
    </button>
  );
  const autoCollapsed = createMemo(
    () => shouldAutoCollapseEmptyColumn(
      input.status,
      input.cards.length,
      state().emptyColumnMode,
      state().expandedEmptyStatuses.has(input.status),
    ),
  );
  const collapsed = createMemo(
    () => collapsible() && (state().collapsedStatuses.has(input.status) || autoCollapsed()),
  );
  const dropTarget = createMemo(() =>
    Boolean(state().draggedCardId && state().dragOverStatus === input.status),
  );
  const lastDropCardId = createMemo(
    () => visibleCards().findLast((card) => card.id !== state().draggedCardId)?.id,
  );
  let pendingToggleFocus: HTMLButtonElement | undefined;
  const ColumnToggle = (props: JSX.IntrinsicElements["button"]) => {
    let button!: HTMLButtonElement;
    onSettled(() => {
      const previous = pendingToggleFocus;
      pendingToggleFocus = undefined;
      if (
        previous &&
        (document.activeElement === previous || document.activeElement === document.body)
      ) {
        button.focus({
          preventScroll: true,
        });
      }
    });
    return (
      <button
        {...props}
        ref={(element) => {
          button = element;
        }}
      />
    );
  };
  const restoreToggleFocus = (event: MouseEvent) => {
    // List toggles retain their DOM node; board toggles are replaced on collapse.
    pendingToggleFocus =
      surface() !== "list" && event.detail === 0 && event.currentTarget instanceof HTMLButtonElement
        ? event.currentTarget
        : undefined;
  };
  const expandColumn = (event: MouseEvent) => {
    state().collapsedStatuses.delete(input.status);
    if (input.cards.length === 0) {
      state().expandedEmptyStatuses.add(input.status);
    }
    restoreToggleFocus(event);
    input.factory.onRequestUpdate?.();
  };
  const collapseColumn = (event: MouseEvent) => {
    state().collapsedStatuses.add(input.status);
    state().expandedEmptyStatuses.delete(input.status);
    restoreToggleFocus(event);
    input.factory.onRequestUpdate?.();
  };
  return (
    <section
      class={[
        "factory-column",
        `factory-column--${input.status}`,
        state().draggedCardId && state().dragOverStatus === input.status
          ? "factory-column--drop-target"
          : "",
        collapsed() ? "factory-column--collapsed" : "",
      ]}
      aria-label={`${label()}, ${visibleCards().length}`}
      onDragOver={(event: DragEvent) => {
        const dragged = state().cards.find((card) => card.id === state().draggedCardId);
        if (
          writable() &&
          dragged &&
          !deliveryTransitionBlockReason(
            dragged,
            input.status,
            state().deliveryPolicy,
            input.factory.deliveryCapabilities,
          )
        ) {
          event.preventDefault();
          if (event.dataTransfer) {
            event.dataTransfer.dropEffect = "move";
          }
          const beforeCardId = dropBeforeCardId(
            event,
            state().draggedCardId,
            visibleCards(),
            orderedRows,
            columnWindow.beforeAt,
          );
          if (
            state().dragOverStatus !== input.status ||
            state().dragBeforeCardId !== beforeCardId
          ) {
            state().dragOverStatus = input.status;
            state().dragBeforeCardId = beforeCardId;
            input.factory.onRequestUpdate?.();
          }
        }
      }}
      onDragLeave={(event: DragEvent) => {
        const column = event.currentTarget;
        if (!(column instanceof HTMLElement)) {
          return;
        }
        // Moving between cards in the same column keeps that destination active.
        if (event.relatedTarget instanceof Node && column.contains(event.relatedTarget)) {
          return;
        }
        if (state().dragOverStatus === input.status) {
          state().dragOverStatus = null;
          state().dragBeforeCardId = null;
          input.factory.onRequestUpdate?.();
        }
      }}
      onDrop={(event: DragEvent) => {
        event.preventDefault();
        const cardId = event.dataTransfer?.getData("text/plain") || state().draggedCardId;
        const beforeCardId = dropBeforeCardId(
          event,
          cardId,
          visibleCards(),
          orderedRows,
          columnWindow.beforeAt,
        );
        state().draggedCardId = null;
        state().dragOverStatus = null;
        state().dragBeforeCardId = null;
        input.factory.onRequestUpdate?.();
        if (!writable()) {
          return;
        }
        const card = state().cards.find((candidate) => candidate.id === cardId);
        if (!card || !isActiveFactoryCard(card)) {
          return;
        }
        // ticket: factory has no manual ordering, so a drop that does not change the
        // status is not an operation. Ignoring it also avoids a no-op write.
        if (card.status === input.status) {
          return;
        }
        // The same coordinator as the menu, selector and keyboard paths: a
        // drop on a card with descendants asks before moving them too.
        void moveCardToStatus(input.factory, card, input.status, {
          beforeCardId,
          boardFilter: input.options?.boardFilter ?? state().boardFilter,
        });
      }}
    >
      {collapsed() && surface() !== "list" ? (
        <ColumnToggle
          class="factory-column__rail"
          type="button"
          aria-label={t("factory.expandColumn", {
            column: label(),
          })}
          aria-expanded="false"
          onClick={expandColumn}
        >
          <span class="factory-column__rail-title">{label()}</span>
          <span class="factory-column__count">{visibleCards().length}</span>
          <span class="factory-column__rail-icon" aria-hidden="true">
            <span class="factory-column__direction-icon">{icons.maximize}</span>
          </span>
        </ColumnToggle>
      ) : (
        <>
          <div class="factory-column__header">
            <div class="factory-column__heading">
              {surface() === "list" ? (
                <h2>
                  <button
                    class="factory-list-group__toggle"
                    type="button"
                    aria-expanded={collapsed() ? "false" : "true"}
                    aria-controls={`factory-column-cards-${input.status}`}
                    onClick={(event) => (collapsed() ? expandColumn(event) : collapseColumn(event))}
                  >
                    <span class="factory-list-group__chevron" aria-hidden="true">
                      {collapsed() ? icons.chevronRight : icons.chevronDown}
                    </span>
                    <span class="factory-list-group__label">{label()}</span>
                    <span class="factory-column__count">{visibleCards().length}</span>
                  </button>
                </h2>
              ) : (
                <>
                  <h2>{label()}</h2>
                  <span class="factory-column__count">{visibleCards().length}</span>
                </>
              )}
            </div>
            {collapsible() ? (
              <div class="factory-column__header-actions">
                {surface() !== "list" ? (
                  <ColumnToggle
                    class="factory-column__control factory-column__collapse"
                    type="button"
                    aria-label={t("factory.collapseColumn", {
                      column: label(),
                    })}
                    title={t("factory.collapseColumn", {
                      column: label(),
                    })}
                    aria-expanded="true"
                    onClick={collapseColumn}
                  >
                    <span class="factory-column__direction-icon" aria-hidden="true">
                      {icons.minimize}
                    </span>
                  </ColumnToggle>
                ) : null}
                {writable() ? (
                  <div class="factory-column__menu">
                    <button
                      class="factory-column__control"
                      type="button"
                      popovertarget={columnMenuId()}
                      aria-label={t("factory.columnActions", {
                        column: label(),
                      })}
                      title={t("factory.columnActions", {
                        column: label(),
                      })}
                      aria-expanded="false"
                    >
                      {icons.moreHorizontal}
                    </button>
                    <div
                      class="factory-column__popover"
                      id={columnMenuId()}
                      popover="auto"
                      role="group"
                      aria-label={t("factory.columnActions", {
                        column: label(),
                      })}
                      ref={factoryPopoverRef("end")}
                    >
                      <button
                        type="button"
                        disabled={!selectableCards().length || state().dispatching}
                        onClick={(event: MouseEvent) => {
                          closeColumnMenu(event);
                          for (const card of selectableCards()) {
                            state().selectedCardIds.add(card.id);
                          }
                          input.factory.onRequestUpdate?.();
                        }}
                      >
                        {t("factory.selectAllInColumn", {
                          column: label(),
                        })}
                      </button>
                    </div>
                  </div>
                ) : null}
                {canCreate() ? renderCreateButton("factory-column__control") : null}
              </div>
            ) : null}
          </div>
          {collapsed() ? (
            <div id={`factory-column-cards-${input.status}`} hidden />
          ) : (
            <div
              class="factory-column__cards"
              id={surface() === "list" ? `factory-column-cards-${input.status}` : undefined}
              role={surface() === "list" ? "list" : undefined}
              ref={[factoryScrollFadeRef(), columnWindow.viewportRef()]}
              onScroll={columnWindow.scroll}
              onFocusIn={columnWindow.focus}
            >
              <div
                ref={columnWindow.contentRef}
                class={[
                  "factory-column__window",
                  { "factory-column__window--active": columnWindow.active() },
                ]}
                style={{ height: columnWindow.height() }}
                data-window-layout={columnWindow.layoutKey()}
              >
                {visibleCards().length ? (
                  <For each={visibleCards()} keyed={(card) => card.id}>
                    {(card) => (
                      // Stable lightweight slots keep window changes from moving focused rows.
                      <div class="factory-column__slot">
                        <Show when={columnWindow.includes(card().id)}>
                          <div
                            class={[
                              "factory-column__item",
                              dropTarget() && state().dragBeforeCardId === card().id
                                ? "factory-column__item--drop-before"
                                : "",
                              dropTarget() &&
                              state().dragBeforeCardId === null &&
                              card().id === lastDropCardId()
                                ? "factory-column__item--drop-after"
                                : "",
                            ]}
                            role={surface() === "list" ? "listitem" : undefined}
                            aria-level={
                              surface() === "list" ? String(rowDepth(card().id) + 1) : undefined
                            }
                            data-nest-depth={rowDepth(card().id) || undefined}
                            data-card-id={card().id}
                            ref={[rows.ref(() => card().id), columnWindow.rowRef()]}
                            style={
                              columnWindow.active()
                                ? {
                                    position: "absolute",
                                    top: `${columnWindow.top(card().id)}px`,
                                    left: "0",
                                    right: "0",
                                  }
                                : undefined
                            }
                          >
                            <FactoryCardView
                              factory={input.factory}
                              card={card()}
                              epicDescendantCount={
                                input.collapse?.descendantCounts.get(card().id) ?? 0
                              }
                              epicCollapsed={input.collapse?.collapsedIds.has(card().id)}
                              epicDefaultCollapsed={input.collapse?.defaultCollapsedIds.has(
                                card().id,
                              )}
                              cardRefs={input.cardRefs}
                              surface={surface()}
                              reduced={input.options?.reduceClosedCards === true}
                              nesting={nesting().get(card().id)}
                            />
                          </div>
                        </Show>
                      </div>
                    )}
                  </For>
                ) : state().draggedCardId ? (
                  <div class="factory-empty">{t("factory.emptyColumn")}</div>
                ) : hiddenByCollapse() ? (
                  <div class="factory-column__empty">
                    <span>{`${t("factory.emptyCollapsedTitle")} (${hiddenByCollapse()})`}</span>
                    <span>{t("factory.emptyCollapsedHint")}</span>
                  </div>
                ) : !hasHiddenCards() && canCreate() ? (
                  renderCreateButton("factory-column__add factory-column__add--empty", true)
                ) : (
                  <div class="factory-column__empty">
                    <span>
                      {t(
                        hasHiddenCards()
                          ? "factory.emptyFilteredTitle"
                          : "factory.emptyColumnTitle",
                      )}
                    </span>
                    {hasHiddenCards() ? <span>{t("factory.emptyFilteredHint")}</span> : null}
                  </div>
                )}
              </div>
              {canCreate() &&
              !state().draggedCardId &&
              visibleCards().length > 0 &&
              surface() !== "list"
                ? renderCreateButton("factory-column__add", true)
                : null}
              {visibleCards().length > 0 && hiddenByCollapse() > 0 ? (
                <div class="factory-column__empty" role="status">
                  <span>{`${t("factory.emptyCollapsedTitle")} (${hiddenByCollapse()})`}</span>
                  <span>{t("factory.emptyCollapsedHint")}</span>
                </div>
              ) : null}
            </div>
          )}
        </>
      )}
    </section>
  );
}
