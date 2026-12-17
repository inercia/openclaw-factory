/** @jsxImportSource @solidjs/web */
import { AssigneeRepair } from "./view-assignee-repair.tsx";
import type { JSX } from "@solidjs/web";
import {
  createContext,
  createMemo,
  createSignal,
  createUniqueId,
  onSettled,
  For,
  Show,
  useContext,
} from "solid-js";
import { icons } from "../../components/icons.tsx";
import { AgentAvatar } from "../../components/host-components.tsx";
import { t } from "../../i18n/index.ts";
import type { FactoryCard, FactoryStatus } from "../../lib/workboard/types.ts";
import { updateFactoryCardProperties } from "../../lib/workboard/mutations.ts";
import { formatError } from "../../lib/workboard/normalization-utils.ts";
import { notifyFactory } from "../../lib/workboard/runtime.ts";
import { deliveryTransitionBlockReason } from "../../lib/workboard/delivery-lifecycle.ts";
import { buildAssignableAgentPickerOptions, findCardAgent } from "./agent-filter.ts";
import {
  CardAction,
  CardMoveControl,
  CardStatusActionBar,
  getCardActionState,
  moveCardToStatus,
} from "./view-card-actions.tsx";
import { openCardDetails, factoryCardDetailDrawerId } from "./ticket/card-details-state.ts";
import { InlineAgent } from "./view-inline-properties.tsx";
import {
  factoryMutationContext,
  factoryViewState,
  formatStatusLabel,
  type FactoryProps,
} from "./view-helpers.tsx";
import { closeFactoryPopoverOnAction, factoryPopoverRef } from "./view-popover.ts";

export function equalCardActions(
  previous: ReturnType<typeof getCardActionState>,
  next: ReturnType<typeof getCardActionState>,
) {
  return (
    previous.busy === next.busy &&
    previous.live === next.live &&
    previous.sessionBusy === next.sessionBusy &&
    previous.linkedSessionKey === next.linkedSessionKey &&
    previous.writable === next.writable &&
    previous.showStartControls === next.showStartControls &&
    previous.archived === next.archived &&
    previous.sessionTarget?.sessionKey === next.sessionTarget?.sessionKey &&
    previous.sessionTarget?.agentId === next.sessionTarget?.agentId
  );
}

type CardMenuOwner = {
  id: string;
  prepare: (cardId: string, trigger: HTMLButtonElement) => void;
  release: (trigger: HTMLButtonElement) => void;
};

const CardMenuContext = createContext<CardMenuOwner>();

/** The board card's menu: the shared actions plus the "open details" entry. */
function CardMenuContent(props: { factory: FactoryProps; card: FactoryCard }) {
  const state = factoryViewState(() => props.factory);
  const showDetails = () => {
    openCardDetails(state(), props.card);
    props.factory.onRequestUpdate?.();
  };
  return (
    <TicketCardMenuContent factory={props.factory} card={props.card} onViewDetails={showDetails} />
  );
}

export function FactoryCardMenuTrigger(props: { cardId: string }) {
  const menu = useContext(CardMenuContext);
  let trigger!: HTMLButtonElement;
  onSettled(() => () => menu.release(trigger));
  return (
    <button
      ref={(element) => {
        trigger = element;
      }}
      type="button"
      class="factory-card__menu-trigger"
      aria-label={t("factory.cardActions")}
      aria-haspopup="dialog"
      aria-expanded="false"
      popovertarget={menu.id}
      // The popover opens on click, before Solid has re-rendered the shared
      // panel for this card; without this the panel keeps showing the first
      // card of the board and every action lands on the wrong ticket (ob-3i5.49).
      onPointerDown={(event) => menu.prepare(props.cardId, event.currentTarget)}
      onClick={(event) => menu.prepare(props.cardId, event.currentTarget)}
    >
      {icons.moreHorizontal}
    </button>
  );
}

export function FactoryCardMenus(props: {
  factory: FactoryProps;
  cards: FactoryCard[];
  // The caller keeps this stable surface inside its existing inert boundary.
  children: (panel: JSX.Element, selectedCardId: () => string | undefined) => JSX.Element;
}) {
  const id = `factory-card-menu-${createUniqueId()}`;
  let panel!: HTMLDivElement;
  let activeTrigger: HTMLButtonElement | undefined;
  const [selectedId, setSelectedId] = createSignal<string>();
  const card = createMemo(() => {
    const cardId = selectedId();
    return cardId === undefined
      ? props.cards[0]
      : props.cards.find((candidate) => candidate.id === cardId);
  });
  const menu: CardMenuOwner = {
    id,
    prepare(cardId, trigger) {
      if (activeTrigger === trigger) {
        return;
      }
      panel.hidePopover();
      activeTrigger?.setAttribute("aria-expanded", "false");
      activeTrigger = trigger;
      setSelectedId(cardId);
    },
    release(trigger) {
      if (activeTrigger !== trigger) {
        return;
      }
      panel.hidePopover();
      trigger.setAttribute("aria-expanded", "false");
      activeTrigger = undefined;
      setSelectedId(undefined);
    },
  };
  const popover = factoryPopoverRef("end", false, () => activeTrigger);
  return (
    <CardMenuContext value={menu}>
      {props.children(
        <div
          id={id}
          popover="auto"
          role="dialog"
          aria-label={t("factory.cardActions")}
          class="factory-card__action-menu-panel"
          ref={[
            popover,
            (element) => {
              panel = element;
            },
          ]}
          onClick={closeFactoryPopoverOnAction}
        >
          <Show when={card()}>
            {(current) => <CardMenuContent factory={props.factory} card={current()} />}
          </Show>
        </div>,
        selectedId,
      )}
    </CardMenuContext>
  );
}

/**
 * The actions for one ticket, shared by the board card menu and the drawer menu
 * (ob-3i5.22). One definition means the two menus cannot drift: same labels,
 * same order, same grouping, same availability rules.
 *
 * Context differences are explicit props, not forks:
 * - `onViewDetails` exists only on the card menu; the drawer is already open.
 * - `requestAction` exists only in the drawer, where an inline editor may hold
 *   unsaved changes that must be guarded before leaving the panel.
 */
export function TicketCardMenuContent(props: {
  factory: FactoryProps;
  card: FactoryCard;
  onViewDetails?: () => void;
  requestAction?: (action: () => void) => void;
  autofocusFirst?: "view" | "edit";
  hideSessionActions?: boolean;
}) {
  const state = factoryViewState(() => props.factory);
  // factory: operator-defined prompt actions, straight from the capability.
  const promptActions = () => props.card.agentId && props.factory.agentsList && !findCardAgent(props.card, props.factory.agentsList)
    ? [] : props.factory.promptActions ?? [];
  const runAction = (entry: { title: string; confirm: boolean }) => {
    const client = props.factory.client;
    if (!client) return;
    if (entry.confirm && !window.confirm(t("factory.actionConfirm", { title: entry.title }))) {
      return;
    }
    state().error = null;
    notifyFactory(props.factory.host);
    void client
      .request("factory.cards.runAction", { id: props.card.id, title: entry.title })
      .catch((error: unknown) => {
        state().error = formatError(error);
        notifyFactory(props.factory.host);
      });
  };
  const action = createMemo(
    () => {
      state();
      return getCardActionState(props.factory, props.card);
    },
    { equals: equalCardActions },
  );
  const detailOpen = () => state().detailCardId === props.card.id;
  const showDetails = () => {
    openCardDetails(state(), props.card);
    props.factory.onRequestUpdate?.();
  };
  const MoveAction = () => (
    <CardMoveControl factory={props.factory} card={props.card} busy={action().busy} />
  );
  const statuses = () =>
    state().statuses.includes(props.card.status)
      ? state().statuses
      : [props.card.status, ...state().statuses];
  const agentOptions = () =>
    buildAssignableAgentPickerOptions(
      props.factory.agentsList,
      props.card.agentId ?? "",
      props.factory.agentsList?.defaultId ?? "",
    );
  const moveTo = (status: FactoryStatus) => {
    if (status === props.card.status) return;
    void moveCardToStatus(props.factory, props.card, status);
  };
  const assign = (agentId: string) => {
    if ((props.card.agentId ?? "") === agentId) return;
    void updateFactoryCardProperties({
      ...factoryMutationContext(props.factory),
      card: props.card,
      patch: { agentId },
    });
  };
  return (
    <>
      {/*
        Viewer/card actions in the order the operator asked for (ob-3i5.35):
        Start, Edit, Archive, Delete, Move to..., Assign agent.... The two
        pickers are submenus, so a destination or an agent is chosen inside its
        own list instead of an inline control that competes with the menu.
      */}
      <div class="factory-card__menu-group">
        <AssigneeRepair factory={props.factory} cards={[props.card]} />
        <Show when={props.onViewDetails}>
          <button
            class="btn"
            type="button"
            autofocus={props.autofocusFirst !== "edit"}
            aria-label={t("factory.viewDetails")}
            aria-haspopup="dialog"
            aria-expanded={detailOpen() ? "true" : "false"}
            aria-controls={factoryCardDetailDrawerId}
            onClick={showDetails}
          >
            {icons.eye}
            <span>{t("factory.viewDetails")}</span>
          </button>{" "}
        </Show>
        {!props.hideSessionActions ? (
          <CardStatusActionBar
            factory={props.factory}
            card={props.card}
            requestAction={props.requestAction}
            onReview={() => {
              openCardDetails(state(), props.card);
              state().detailTab = "overview";
              props.factory.onRequestUpdate?.();
            }}
          />
        ) : null}
        {action().writable && !action().archived ? (
          <CardAction
            kind="edit"
            factory={props.factory}
            card={props.card}
            requestAction={props.requestAction}
          />
        ) : null}
        {action().writable ? (
          <CardAction
            kind="archive"
            factory={props.factory}
            card={props.card}
            busy={action().busy}
            archived={action().archived}
            requestAction={props.requestAction}
          />
        ) : null}
        {action().writable ? (
          <CardAction
            kind="delete"
            factory={props.factory}
            card={props.card}
            busy={action().busy}
            requestAction={props.requestAction}
          />
        ) : null}
      </div>
      {action().writable && !action().archived ? (
        <div class="factory-card__menu-group" data-factory-menu-keep-open>
          <details class="factory-card__menu-actions factory-card__menu-submenu">
            <summary class="btn" aria-label={t("factory.moveTo")}>
              {icons.chevronRight}
              <span>{t("factory.moveTo")}</span>
            </summary>
            <ul class="factory-detail__list" role="menu" aria-label={t("factory.moveTo")}>
              <For each={statuses()}>
                {(status) => (
                  <li>
                    <button
                      type="button"
                      role="menuitemradio"
                      class="btn"
                      aria-checked={status === props.card.status ? "true" : "false"}
                      disabled={
                        action().busy ||
                        Boolean(
                          deliveryTransitionBlockReason(
                            props.card,
                            status,
                            state().deliveryPolicy,
                            props.factory.deliveryCapabilities,
                          ),
                        )
                      }
                      title={
                        deliveryTransitionBlockReason(
                          props.card,
                          status,
                          state().deliveryPolicy,
                          props.factory.deliveryCapabilities,
                        ) ?? undefined
                      }
                      onClick={() => moveTo(status)}
                    >
                      <span>{formatStatusLabel(status)}</span>
                    </button>
                  </li>
                )}
              </For>
            </ul>
          </details>
        </div>
      ) : null}
      {action().writable && !action().archived ? (
        <div class="factory-card__menu-group" data-factory-menu-keep-open>
          <details class="factory-card__menu-actions factory-card__menu-submenu">
            <summary class="btn" aria-label={t("factory.assignAgent")}>
              {icons.chevronRight}
              <span>{t("factory.assignAgent")}</span>
            </summary>
            <ul class="factory-detail__list" role="menu" aria-label={t("factory.assignAgent")}>
              <li>
                <button
                  type="button"
                  role="menuitemradio"
                  class="btn"
                  aria-checked={props.card.agentId ? "false" : "true"}
                  disabled={action().busy}
                  onClick={() => assign("")}
                >
                  <span>{t("factory.unassigned")}</span>
                </button>
              </li>
              {/* The unassigned entry above already covers an empty value; a second
                  option with the same meaning made the list confusing and did nothing
                  when clicked (ob-3i5.48). */}
              <For each={agentOptions().filter((option) => option.value !== "")}>
                {(option) => (
                  <li>
                    <button
                      type="button"
                      role="menuitemradio"
                      class="btn"
                      aria-checked={option.value === (props.card.agentId ?? "") ? "true" : "false"}
                      disabled={action().busy}
                      onClick={() => assign(option.value)}
                    >
                      {/* The avatar is the agent-specific content this list keeps. */}
                      <AgentAvatar agentId={option.value} label={option.label} />
                      <span>{option.label}</span>
                    </button>
                  </li>
                )}
              </For>
            </ul>
          </details>
        </div>
      ) : null}
      <Show when={promptActions().length > 0}>
        <div class="factory-card__menu-group" data-factory-menu-keep-open>
          <details class="factory-card__menu-actions">
            <summary class="btn" aria-label={t("factory.otherActions")}>
              {icons.chevronRight}
              <span>{t("factory.otherActions")}</span>
            </summary>
            <ul class="factory-detail__list" role="menu">
              <For each={promptActions()}>
                {(entry) => (
                  <li>
                    <button
                      type="button"
                      role="menuitem"
                      class="btn"
                      title={entry.title}
                      onClick={() => runAction(entry)}
                    >
                      <span aria-hidden="true">
                        {entry.icon && Array.from(entry.icon).length <= 2
                          ? entry.icon
                          : (entry.icon && icons[entry.icon as keyof typeof icons]) || icons.info}
                      </span>
                      <span>{entry.title}</span>
                    </button>
                  </li>
                )}
              </For>
            </ul>
          </details>
        </div>
      </Show>
    </>
  );
}
