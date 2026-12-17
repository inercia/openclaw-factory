/** @jsxImportSource @solidjs/web */
import { For, Show } from "solid-js";
import { SelectPicker } from "../../../components/host-components.tsx";
import { icons } from "../../../components/icons.tsx";
import { t } from "../../../i18n/index.ts";
import { createElementRefs } from "../../../lib/element-refs.ts";
import type { FactoryCollapseIndex } from "../../../lib/workboard/collapse.ts";
import type { FactoryCard, FactoryStatus } from "../../../lib/workboard/types.ts";
import { FactoryColumn } from "../view-column.tsx";
import { clearStartedSession, factoryViewState, type FactoryProps } from "../view-helpers.tsx";
import { factoryPopoverRef } from "../view-popover.ts";
import { boardScrollEdgesRef } from "../view-scroll-fade.ts";
import type { FactorySelectOption } from "../workboard-select.ts";

/**
 * Shown when a manual Start succeeded but the view stayed on the board
 * (ob-3i5.56): auto-open is disabled or the host cannot open sessions. The
 * exact key stays visible and selectable, so the new work is never lost.
 */
export function StartedSessionNotice(props: { factory: FactoryProps }) {
  const state = factoryViewState(() => props.factory);
  let keyElement: HTMLElement | undefined;
  const copyKey = async () => {
    const sessionKey = state().startedSession?.sessionKey;
    if (!sessionKey) return;
    const clipboard = typeof navigator === "undefined" ? undefined : navigator.clipboard;
    if (clipboard && typeof clipboard.writeText === "function") {
      try {
        await clipboard.writeText(sessionKey);
        return;
      } catch {
        // Fall through to selecting the key so it can be copied by hand.
      }
    }
    const selection = typeof window === "undefined" ? undefined : window.getSelection?.();
    if (!selection || !keyElement) return;
    const range = document.createRange();
    range.selectNodeContents(keyElement);
    selection.removeAllRanges();
    selection.addRange(range);
  };
  return (
    <Show when={state().startedSession}>
      {(started) => (
        <div class="factory-start-notice" role="status">
          <span>{t("factory.startedSession", { id: started().ticketId })}</span>
          <code
            class="factory-start-notice__key"
            ref={(element) => {
              keyElement = element;
            }}
          >
            {started().sessionKey}
          </code>
          <Show when={props.factory.onOpenSession}>
            <button
              class="btn"
              type="button"
              onClick={() => {
                props.factory.onOpenSession?.({ sessionKey: started().sessionKey });
                clearStartedSession(props.factory);
              }}
            >
              {t("factory.openSession")}
            </button>
          </Show>
          <button class="btn" type="button" onClick={() => void copyKey()}>
            {t("factory.copySessionKey")}
          </button>
          <button
            class="btn factory-start-notice__dismiss"
            type="button"
            aria-label={t("factory.startedSessionDismiss")}
            onClick={() => clearStartedSession(props.factory)}
          >
            {icons.x}
          </button>
        </div>
      )}
    </Show>
  );
}

export function AgentControl(props: { factory: FactoryProps; options: FactorySelectOption[] }) {
  const state = factoryViewState(() => props.factory);
  return (
    <>
      {props.factory.scopeControl ? (
        props.factory.scopeControl()
      ) : (
        <SelectPicker
          value={state().agentFilter}
          options={props.options}
          accessibleLabel={t("factory.fieldAgent")}
          onSelect={(value) => {
            if (!props.options.some((option) => option.value === value)) {
              return;
            }
            state().agentFilter = value;
            props.factory.onRequestUpdate?.();
          }}
        />
      )}
    </>
  );
}

const FACTORY_SETTINGS_MENU_ID = "factory-settings-menu";

export const FACTORY_VIEW_PRESENTATIONS = [
  {
    id: "kanban",
    labelKey: "factory.viewKanban",
    icon: "kanban",
    supportsKanbanDisplaySettings: true,
  },
  {
    id: "graph",
    labelKey: "factory.viewGraph",
    icon: "gitMerge",
    supportsKanbanDisplaySettings: false,
  },
] as const;

export type FactoryViewPresentation = (typeof FACTORY_VIEW_PRESENTATIONS)[number]["id"];

export function factoryViewPresentation(graphMode: boolean) {
  const id: FactoryViewPresentation = graphMode ? "graph" : "kanban";
  return FACTORY_VIEW_PRESENTATIONS.find((presentation) => presentation.id === id)!;
}

const FACTORY_VIEW_MENU_ID = "factory-view-menu";

export function ViewMenu(props: {
  graphMode: boolean;
  onSelect: (presentation: FactoryViewPresentation) => void;
}) {
  let trigger: HTMLButtonElement | undefined;
  let panel: HTMLElement | undefined;
  const activePresentation = () => factoryViewPresentation(props.graphMode);
  const closeMenu = () => {
    panel?.hidePopover?.();
    trigger?.setAttribute("aria-expanded", "false");
  };
  const items = () => [...(panel?.querySelectorAll<HTMLElement>('[role="menuitemradio"]') ?? [])];
  const focusItem = (index: number) => {
    const list = items();
    if (!list.length) return;
    list[(index + list.length) % list.length]?.focus();
  };
  const onMenuKeyDown = (event: KeyboardEvent) => {
    const list = items();
    const current = list.findIndex((item) => item === document.activeElement);
    switch (event.key) {
      case "ArrowDown":
        event.preventDefault();
        focusItem(current + 1);
        break;
      case "ArrowUp":
        event.preventDefault();
        focusItem(current < 0 ? list.length - 1 : current - 1);
        break;
      case "Home":
        event.preventDefault();
        focusItem(0);
        break;
      case "End":
        event.preventDefault();
        focusItem(list.length - 1);
        break;
      case "Escape":
        event.preventDefault();
        closeMenu();
        trigger?.focus();
        break;
      case "Tab":
        closeMenu();
        break;
    }
  };
  return (
    <span class="factory-view-control">
      <button
        class="btn factory-presentation-toggle factory-view-trigger"
        type="button"
        ref={(element) => {
          trigger = element;
        }}
        aria-label={t("factory.toolbarView")}
        title={t("factory.toolbarViewHelp")}
        aria-haspopup="menu"
        aria-expanded="false"
        popovertarget={FACTORY_VIEW_MENU_ID}
        onKeyDown={(event) => {
          if (event.key !== "ArrowDown") return;
          event.preventDefault();
          trigger?.click();
          queueMicrotask(() => focusItem(
            FACTORY_VIEW_PRESENTATIONS.findIndex((entry) => entry.id === activePresentation().id),
          ));
        }}
      >
        {icons[activePresentation().icon]}
        <span>{t("factory.toolbarView")}</span>
      </button>
      <div
        id={FACTORY_VIEW_MENU_ID}
        class="factory-view-menu"
        popover="auto"
        role="menu"
        aria-label={t("factory.toolbarView")}
        ref={[
          factoryPopoverRef("end", false, () => trigger),
          (element) => {
            panel = element;
          },
        ]}
        onKeyDown={onMenuKeyDown}
        onToggle={(event) => {
          trigger?.setAttribute(
            "aria-expanded",
            (event as Event & { newState?: string }).newState === "open" ? "true" : "false",
          );
        }}
      >
        <For each={FACTORY_VIEW_PRESENTATIONS}>
          {(presentation) => (
            <button
              type="button"
              role="menuitemradio"
              aria-checked={presentation.id === activePresentation().id ? "true" : "false"}
              class="btn"
              onClick={() => {
                closeMenu();
                props.onSelect(presentation.id);
                trigger?.focus();
              }}
            >
              {icons[presentation.icon]}
              <span>{t(presentation.labelKey)}</span>
              <span class="factory-view-menu__check" aria-hidden="true">
                <Show when={presentation.id === activePresentation().id}>{icons.check}</Show>
              </span>
            </button>
          )}
        </For>
      </div>
    </span>
  );
}

export function SettingsMenu(props: {
  settingsHref?: string;
  onOpenDashboardSettings?: (returnFocusTarget?: HTMLElement) => void;
}) {
  let trigger: HTMLButtonElement | undefined;
  let panel: HTMLElement | undefined;
  const closeMenu = () => {
    panel?.hidePopover?.();
    trigger?.setAttribute("aria-expanded", "false");
  };
  const items = () => [...(panel?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])];
  const focusItem = (index: number) => {
    const list = items();
    if (!list.length) return;
    list[(index + list.length) % list.length]?.focus();
  };
  const onMenuKeyDown = (event: KeyboardEvent) => {
    const list = items();
    const current = list.findIndex((item) => item === document.activeElement);
    switch (event.key) {
      case "ArrowDown":
        event.preventDefault();
        focusItem(current + 1);
        break;
      case "ArrowUp":
        event.preventDefault();
        focusItem(current < 0 ? list.length - 1 : current - 1);
        break;
      case "Home":
        event.preventDefault();
        focusItem(0);
        break;
      case "End":
        event.preventDefault();
        focusItem(list.length - 1);
        break;
      case "Escape":
        event.preventDefault();
        closeMenu();
        trigger?.focus();
        break;
      case "Tab":
        closeMenu();
        break;
    }
  };
  return (
    <>
      <div
        id={FACTORY_SETTINGS_MENU_ID}
        class="factory-settings-menu"
        popover="auto"
        role="menu"
        aria-label={t("factory.toolbarSettings")}
        ref={[
          factoryPopoverRef("end", false, () => trigger),
          (element) => {
            panel = element;
          },
        ]}
        onKeyDown={onMenuKeyDown}
        onToggle={(event) => {
          trigger?.setAttribute(
            "aria-expanded",
            (event as Event & { newState?: string }).newState === "open" ? "true" : "false",
          );
        }}
      >
        <Show when={props.settingsHref}>
          {(href) => (
            <a
              class="btn"
              href={href()}
              role="menuitem"
              onClick={closeMenu}
            >
              {icons.settings}
              <span>{t("factory.settingsPlugin")}</span>
            </a>
          )}
        </Show>
        <Show when={props.onOpenDashboardSettings}>
          <button
            class="btn"
            type="button"
            role="menuitem"
            onClick={() => {
              closeMenu();
              trigger?.focus();
              props.onOpenDashboardSettings?.(trigger);
            }}
          >
            {icons.kanban}
            <span>{t("factory.settingsDashboard")}</span>
          </button>
        </Show>
      </div>
      <button
        class="btn factory-action factory-settings"
        type="button"
        ref={(element) => {
          trigger = element;
        }}
        aria-label={t("factory.toolbarSettings")}
        title={t("factory.toolbarSettingsHelp")}
        aria-haspopup="menu"
        aria-expanded="false"
        popovertarget={FACTORY_SETTINGS_MENU_ID}
        onKeyDown={(event) => {
          if (event.key === "ArrowDown") {
            event.preventDefault();
            trigger?.click();
            queueMicrotask(() => focusItem(0));
          }
        }}
      >
        {icons.settings}
        <span class="factory-action-label">{t("factory.toolbarSettings")}</span>
      </button>
    </>
  );
}

/**
 * ticket: one icon-only creation control (ob-3i5.23). Two buttons asked the reader
 * to choose a verb before choosing an object; one trigger asks once.
 */
export function CreateMenu(props: {
  factory: FactoryProps;
  disabled?: boolean;
  onTicket: () => void;
  onBoard?: () => void;
}) {
  const id = "factory-create-menu";
  let trigger: HTMLButtonElement | undefined;
  let panel: HTMLElement | undefined;
  const closeMenu = () => {
    panel?.hidePopover?.();
    trigger?.setAttribute("aria-expanded", "false");
  };
  const items = () => [...(panel?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])];
  const focusItem = (index: number) => {
    const list = items();
    if (!list.length) return;
    list[(index + list.length) % list.length]?.focus();
  };
  const onKeyDown = (event: KeyboardEvent) => {
    const list = items();
    const current = list.findIndex((item) => item === document.activeElement);
    switch (event.key) {
      case "ArrowDown":
        event.preventDefault();
        focusItem(current + 1);
        break;
      case "ArrowUp":
        event.preventDefault();
        focusItem(current < 0 ? list.length - 1 : current - 1);
        break;
      case "Home":
        event.preventDefault();
        focusItem(0);
        break;
      case "End":
        event.preventDefault();
        focusItem(list.length - 1);
        break;
      case "Escape":
        event.preventDefault();
        closeMenu();
        trigger?.focus();
        break;
      case "Tab":
        closeMenu();
        break;
    }
  };
  return (
    <>
      <button
        // One toolbar family (ob-3i5.36): the same box, padding and height as
        // its neighbours, so the icon and its word sit inside the border.
        class="btn primary factory-action factory-create"
        type="button"
        ref={(element) => {
          trigger = element;
        }}
        aria-label={t("factory.newItem")}
        title={t("factory.newItem")}
        aria-haspopup="menu"
        aria-expanded="false"
        popovertarget={id}
        disabled={props.disabled}
        onKeyDown={(event) => {
          // The menu opens under the button; ArrowDown lands on its first item.
          if (event.key === "ArrowDown") {
            event.preventDefault();
            trigger?.click();
            queueMicrotask(() => focusItem(0));
          }
        }}
      >
        {icons.plus}
        <span class="factory-action-label">{t("factory.toolbarNew")}</span>
      </button>
      <div
        id={id}
        class="factory-create-menu"
        popover="auto"
        role="menu"
        aria-label={t("factory.newItem")}
        ref={[
          factoryPopoverRef("end"),
          (element) => {
            panel = element;
          },
        ]}
        onKeyDown={onKeyDown}
      >
        <button
          type="button"
          role="menuitem"
          class="btn"
          autofocus
          onClick={() => {
            closeMenu();
            props.onTicket();
          }}
        >
          {icons.list}
          <span>{t("factory.newCard")}</span>
        </button>
        <Show when={props.onBoard}>
          <button
            type="button"
            role="menuitem"
            class="btn"
            onClick={() => {
              // Focus goes back to a control that still exists before the
              // dialog captures its return target.
              closeMenu();
              trigger?.focus();
              props.onBoard?.();
            }}
          >
            {icons.kanban}
            <span>{t("factory.newBoard")}</span>
          </button>
        </Show>
      </div>
    </>
  );
}

export function FactoryColumns(props: {
  factory: FactoryProps;
  statuses: FactoryStatus[];
  byStatus: Map<FactoryStatus, FactoryCard[]>;
  collapse: FactoryCollapseIndex;
  boardCards: FactoryCard[];
  cardRefs: ReturnType<typeof createElementRefs<HTMLElement>>;
  menuCardId?: string;
  reduceClosedCards: boolean;
}) {
  const state = factoryViewState(() => props.factory);
  const boardEdges = boardScrollEdgesRef();
  return (
    <div
      class={[
        "factory-board-viewport",
        { "factory-board-viewport--list": state().viewMode === "list" },
      ]}
      aria-busy={state().refreshing ? "true" : undefined}
    >
      <div
        ref={boardEdges}
        class={[
          "factory-board factory-board--page",
          `factory-board--${state().layout}`,
          {
            "factory-board--list": state().viewMode === "list",
            "factory-board--single-column": props.statuses.length === 1,
          },
        ]}
      >
        {state().viewMode === "list" ? (
          <div class="factory-list-header" aria-hidden="true">
            <span>{t("factory.fieldPriority")}</span>
            <span>{t("factory.fieldTitle")}</span>
            <span>{t("factory.fieldSession")}</span>
            <span>{t("factory.detailUpdated")}</span>
            <span />
          </div>
        ) : null}
        <For each={props.statuses} keyed={(status) => status}>
          {(status) => (
            <FactoryColumn
              factory={props.factory}
              status={status()}
              cards={props.byStatus.get(status()) ?? []}
              collapse={props.collapse}
              boardCards={props.boardCards}
              cardRefs={props.cardRefs}
              menuCardId={props.menuCardId}
              options={{
                surface: state().viewMode === "list" ? "list" : "page",
                reduceClosedCards: props.reduceClosedCards,
              }}
            />
          )}
        </For>
      </div>
    </div>
  );
}
