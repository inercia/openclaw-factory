/** @jsxImportSource @solidjs/web */
import { onSettled } from "solid-js";
import { icons } from "../../components/icons.tsx";
import { t } from "../../i18n/index.ts";
import { factoryViewState, type FactoryProps } from "./view-helpers.tsx";

export function FactorySearch(props: {
  factory: FactoryProps;
  onFocusTarget?: (element: HTMLElement) => void;
}) {
  const state = factoryViewState(() => props.factory);
  let pendingFocus: { target: "input" | "trigger"; previous: Element | null } | undefined;
  const focusMounted = (target: "input" | "trigger", element: HTMLElement) => {
    if (pendingFocus?.target !== target) {
      return;
    }
    const previous = pendingFocus.previous;
    pendingFocus = undefined;
    const active = element.ownerDocument.activeElement;
    if (
      element.isConnected &&
      (active === previous ||
        (previous && !previous.isConnected && active === element.ownerDocument.body))
    ) {
      element.focus();
    }
  };
  const close = (restoreFocus: boolean) => {
    pendingFocus = restoreFocus
      ? { target: "trigger", previous: document.activeElement }
      : undefined;
    state().query = "";
    state().searchOpen = false;
    props.factory.onRequestUpdate?.();
  };
  function SearchField() {
    let input!: HTMLInputElement;
    onSettled(() => {
      props.onFocusTarget?.(input);
      focusMounted("input", input);
    });
    return (
      <div class="factory-search">
        <span aria-hidden="true">{icons.search}</span>
        <input
          ref={(element) => {
            input = element;
          }}
          class="settings-input"
          id="factory-search-input"
          type="search"
          aria-label={t("factory.searchPlaceholder")}
          placeholder={t("factory.searchPlaceholder")}
          value={state().query}
          onInput={(event) => {
            state().query = event.currentTarget.value;
            props.factory.onRequestUpdate?.();
          }}
          onKeyDown={(event) => {
            if (event.key !== "Escape") {
              return;
            }
            event.preventDefault();
            event.stopPropagation();
            close(true);
          }}
        />
        <button
          class="btn btn--icon factory-search__clear"
          type="button"
          aria-label={t("factory.closeSearch")}
          onClick={(event) => close(event.detail === 0)}
        >
          {icons.x}
        </button>
      </div>
    );
  }
  function SearchTrigger() {
    let trigger!: HTMLButtonElement;
    onSettled(() => {
      props.onFocusTarget?.(trigger);
      focusMounted("trigger", trigger);
    });
    return (
      <button
        ref={(element) => {
          trigger = element;
        }}
        class="btn btn--icon factory-search-trigger"
        type="button"
        aria-label={t("factory.searchPlaceholder")}
        title={t("factory.searchPlaceholder")}
        aria-expanded="false"
        aria-controls="factory-search-input"
        onClick={() => {
          pendingFocus = { target: "input", previous: document.activeElement };
          state().searchOpen = true;
          props.factory.onRequestUpdate?.();
        }}
      >
        {icons.search}
      </button>
    );
  }
  return (
    <div class="factory-search-control">
      {state().searchOpen || state().query ? <SearchField /> : <SearchTrigger />}
    </div>
  );
}
