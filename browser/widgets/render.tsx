/** @jsxImportSource @solidjs/web */
import { createMemo, For, Show } from "solid-js";
import { t } from "../i18n/index.ts";
import {
  factoryCardBoardId,
  matchesBoardFilter,
  FACTORY_ALL_BOARDS_FILTER,
} from "../lib/workboard/board-filter.ts";
import { groupFactoryCardsByStatus } from "../lib/workboard/derived.ts";
import { FACTORY_STATUSES } from "../lib/workboard/types.ts";
import { factoryPageTarget } from "../pages/workboard/page-target.ts";
import { FactoryColumn } from "../pages/workboard/view-column.tsx";
import type { FactoryProps } from "../pages/workboard/view-helpers.tsx";
import type { FactoryWidgetModel } from "./runtime.ts";

type WidgetProps = { model: FactoryWidgetModel; revision: number };

function WidgetAvailability(props: WidgetProps) {
  return (
    <>
      {!props.model.connected ? (
        <p class="factory-widget__state" role="status">
          {t("factory.widget.disconnected")}
        </p>
      ) : !props.model.loaded && !props.model.error ? (
        <p class="factory-widget__state">{t("factory.widget.loading")}</p>
      ) : props.model.error ? (
        <div class="factory-widget__state" role="alert">
          <span>{props.model.error}</span>
          <button class="btn btn--sm" type="button" onClick={() => props.model.retryLoad()}>
            {t("common.retry")}
          </button>
        </div>
      ) : null}
    </>
  );
}

function WidgetPagination(props: WidgetProps) {
  const state = createMemo(() => {
    void props.revision;
    return {
      more: props.model.hasMore,
      count: props.model.loadedCardCount,
      loading: props.model.loading,
    };
  });
  return (
    <Show when={state().more}>
      <div class="factory-widget__state factory-widget__pagination" role="status">
        <span>{t("factory.widget.partialCards", { count: String(state().count) })}</span>{" "}
        <button
          class="btn btn--sm"
          type="button"
          disabled={state().loading}
          onClick={() => void props.model.loadMore()}
        >
          {t("factory.loadMoreCards")}
        </button>
      </div>
    </Show>
  );
}

function isAvailable(model: FactoryWidgetModel) {
  return model.connected && model.loaded && !model.error;
}

export function FactoryMiniWidget(props: WidgetProps) {
  const boardId = () => props.model.readStringProp("boardId");
  const cards = createMemo(() => {
    void props.revision;
    return boardId()
      ? props.model.cards.filter((card) => factoryCardBoardId(card) === boardId())
      : props.model.cards;
  });
  const topCards = createMemo(() =>
    cards()
      .filter((card) => card.status === "open" || card.status === "in_progress")
      .toSorted(
        (left, right) =>
          Number(right.status === "in_progress") - Number(left.status === "in_progress") ||
          left.position - right.position ||
          left.title.localeCompare(right.title),
      )
      .slice(0, Math.min(10, props.model.readPositiveIntegerProp("limit", 5))),
  );
  return (
    <Show when={isAvailable(props.model)} fallback={<WidgetAvailability {...props} />}>
      <section class="factory-widget-mini" data-test-id="factory-mini-widget">
        <header>
          <strong>{boardId() ?? t("factory.allBoards")}</strong>
          <a href={props.model.host.navigation.pageHref(factoryPageTarget(boardId()))}>
            {t("factory.widget.openBoard")}
          </a>
        </header>
        <WidgetPagination {...props} />
        <div class="factory-widget-mini__counts" aria-label={t("factory.widget.statusCounts")}>
          <For each={FACTORY_STATUSES} keyed={(status) => status}>
            {(status) => (
              <span title={t(`factory.status.${status()}`)}>
                <b>{cards().filter((card) => card.status === status()).length}</b>{" "}
                {t(`factory.status.${status()}`)}
              </span>
            )}
          </For>
        </div>
        <div class="factory-widget-mini__cards">
          <For
            each={topCards()}
            keyed={(card) => card.id}
            fallback={<p class="factory-widget__state">{t("factory.widget.noActiveCards")}</p>}
          >
            {(card) => (
              <div class="factory-widget-mini__card">
                <span
                  class={["factory-widget__status", `factory-widget__status--${card().status}`]}
                >
                  {t(`factory.status.${card().status}`)}
                </span>
                <strong>{card().title}</strong>
              </div>
            )}
          </For>
        </div>
      </section>
    </Show>
  );
}

export function FactoryCardWidget(props: WidgetProps) {
  const cardId = () => props.model.readStringProp("cardId");
  const card = createMemo(() => {
    void props.revision;
    return props.model.cards.find((candidate) => candidate.id === cardId());
  });
  const statuses = () => {
    const status = card()?.status;
    return status && !props.model.statuses.includes(status)
      ? [status, ...props.model.statuses]
      : props.model.statuses;
  };
  const canMutate = () => {
    void props.revision;
    return props.model.canMutate;
  };
  return (
    <Show
      when={cardId()}
      fallback={
        <p class="factory-widget__state" role="alert">
          {t("factory.widget.cardIdRequired")}
        </p>
      }
    >
      <Show when={isAvailable(props.model)} fallback={<WidgetAvailability {...props} />}>
        <WidgetPagination {...props} />
        <Show
          when={card()}
          fallback={
            <p class="factory-widget__state">
              {t(
                props.model.hasMore
                  ? "factory.widget.cardNotLoaded"
                  : "factory.widget.cardMissing",
              )}
            </p>
          }
        >
          {(current) => (
            <article class="factory-widget-card" data-test-id="factory-card-widget">
              <div class="factory-widget-card__heading">
                <strong>{current().title}</strong>
                <span
                  class={[
                    "factory-widget__status",
                    `factory-widget__status--${current().status}`,
                  ]}
                >
                  {t(`factory.status.${current().status}`)}
                </span>
              </div>
              <dl class="factory-widget-card__meta">
                <div>
                  <dt>{t("factory.fieldPriority")}</dt>
                  <dd>
                    {current().priority.charAt(0).toUpperCase() + current().priority.slice(1)}
                  </dd>
                </div>
                <div>
                  <dt>{t("factory.fieldAgent")}</dt>
                  <dd>{current().agentId ?? t("factory.widget.unassigned")}</dd>
                </div>
              </dl>
              <Show when={statuses().length > 1}>
                <label class="factory-widget-card__move">
                  <span>{t("factory.fieldStatus")}</span>
                  <select
                    aria-label={`${t("factory.fieldStatus")}: ${current().title}`}
                    value={current().status}
                    disabled={!canMutate()}
                    onChange={(event: Event) => void props.model.handleStatusChange(event)}
                  >
                    <For each={statuses()} keyed={(status) => status}>
                      {(status) => (
                        <option value={status()} selected={status() === current().status}>
                          {t(`factory.status.${status()}`)}
                        </option>
                      )}
                    </For>
                  </select>
                </label>
              </Show>
            </article>
          )}
        </Show>
      </Show>
    </Show>
  );
}

export function FactoryBoardWidget(props: WidgetProps) {
  // Absent boardId includes every board, matching the summary widget.
  const boardId = () => props.model.readStringProp("boardId");
  const filter = () => boardId() ?? FACTORY_ALL_BOARDS_FILTER;
  const cards = createMemo(() => {
    void props.revision;
    return props.model.cards.filter((card) => matchesBoardFilter(card, filter()));
  });
  const byStatus = createMemo(() => groupFactoryCardsByStatus(cards(), props.model.statuses));
  const factory: FactoryProps = {
    get host() {
      return props.model.factoryStateHost;
    },
    get revision() {
      return props.revision;
    },
    get client() {
      return props.model.factoryClient;
    },
    get connected() {
      return props.model.connected;
    },
    get canWrite() {
      void props.revision;
      return props.model.canMutate;
    },
    agentsList: null,
    sessions: [],
    onOpenSession: (target) => props.model.host.sessions.open(target),
    onRequestUpdate: () => props.model.runtime.notify(),
  };
  return (
    <Show when={isAvailable(props.model)} fallback={<WidgetAvailability {...props} />}>
      <section class="factory-widget-board" data-test-id="factory-board-widget">
        <header class="factory-widget-board__header">
          <strong>{boardId() ?? t("factory.allBoards")}</strong>
          <span>{t("factory.widget.cardCount", { count: String(cards().length) })}</span>
          <a href={props.model.host.navigation.pageHref(factoryPageTarget(boardId()))}>
            {t("factory.widget.openBoard")}
          </a>
        </header>
        <WidgetPagination {...props} />
        <div class="factory-board factory-board--compact factory-widget-board__columns">
          <For each={props.model.statuses} keyed={(status) => status}>
            {(status) => (
              <FactoryColumn
                factory={factory}
                status={status()}
                cards={byStatus().get(status()) ?? []}
                boardCards={cards()}
                options={{ surface: "widget", boardFilter: filter() }}
              />
            )}
          </For>
        </div>
      </section>
    </Show>
  );
}
