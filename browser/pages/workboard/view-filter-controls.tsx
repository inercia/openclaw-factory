/** @jsxImportSource @solidjs/web */
import type { JSX } from "@solidjs/web";
import { createEffect, createMemo, For, Show } from "solid-js";
import { SelectPicker } from "../../components/host-components.tsx";
import { icons } from "../../components/icons.tsx";
import { t } from "../../i18n/index.ts";
import { createElementRefs } from "../../lib/element-refs.ts";
import type {
  FactoryCard,
  FactoryStatus,
  FactoryUiState,
} from "../../lib/workboard/types.ts";
import { factoryViewPresentation } from "./board/controls.tsx";
import { formatStatusLabel } from "./view-helpers.tsx";
import { factoryPopoverRef } from "./view-popover.ts";
import type { FactorySelectOption } from "./workboard-select.ts";
export type ActiveFilter = {
  id: string;
  label: string;
  clear: () => void;
  mobileOnly?: boolean;
};
export function multiFilterLabel<Value extends string>(
  field: string,
  values: ReadonlySet<Value>,
  options: readonly {
    value: Value;
    label: string;
  }[],
  allowExclusion = false,
) {
  const excluded = options.filter((option) => !values.has(option.value));
  const excludeOne = allowExclusion && values.size > 1 && excluded.length === 1;
  const labels = excludeOne ? excluded : options.filter((option) => values.has(option.value));
  return t(excludeOne ? "factory.filterChipExcludes" : "factory.filterChipValue", {
    field,
    value: labels.map((option) => option.label).join(", "),
  });
}
export function ActiveFilters(props: {
  filters: ActiveFilter[];
  onChange?: () => void;
  filterTrigger: () => HTMLButtonElement | undefined;
}) {
  const buttons = createElementRefs<HTMLButtonElement>();
  const visibleButtons = (filters: ActiveFilter[]) =>
    filters.flatMap((filter) => {
      const button = buttons.get(filter.id);
      return button?.getClientRects().length ? [button] : [];
    });
  let pendingFocus:
    | {
        button: HTMLButtonElement;
        index: number;
      }
    | undefined;
  createEffect(
    () => ({ filters: props.filters, trigger: props.filterTrigger() }),
    ({ filters, trigger }) => {
      const pending = pendingFocus;
      pendingFocus = undefined;
      if (!pending) {
        return;
      }
      const doc = pending.button.ownerDocument;
      if (doc.activeElement !== pending.button && doc.activeElement !== doc.body) {
        return;
      }
      const remaining = visibleButtons(filters);
      (remaining[Math.min(pending.index, remaining.length - 1)] ?? trigger)?.focus();
    },
  );
  return (
    <Show when={props.filters.length > 0}>
      <div
        class={[
          "factory-active-filters",
          {
            "factory-active-filters--mobile": props.filters.every((filter) => filter.mobileOnly),
          },
        ]}
        aria-label={t("factory.activeFilters")}
      >
        <For each={props.filters} keyed={(filter) => filter.id}>
          {(filter) => (
            <span
              class={[
                "factory-filter-chip",
                {
                  "factory-filter-chip--mobile": filter().mobileOnly,
                },
              ]}
            >
              <span class="factory-filter-chip__label">{filter().label}</span>
              <button
                class="factory-filter-chip__remove"
                ref={buttons.ref(() => filter().id)}
                type="button"
                aria-label={t("factory.removeFilter", {
                  filter: filter().label,
                })}
                onClick={(event) => {
                  const button = event.currentTarget;
                  const index = visibleButtons(props.filters).indexOf(button);
                  pendingFocus =
                    event.detail === 0
                      ? {
                          button,
                          index,
                        }
                      : undefined;
                  filter().clear();
                  props.onChange?.();
                }}
              >
                {icons.x}
              </button>
            </span>
          )}
        </For>
      </div>
    </Show>
  );
}
function toggleStatus(state: FactoryUiState, status: FactoryStatus | undefined) {
  if (status === undefined) {
    state.statusFilter.clear();
  } else if (state.statusFilter.has(status)) {
    state.statusFilter.delete(status);
  } else {
    state.statusFilter.add(status);
  }
}
type StatusFilterProps = {
  state: FactoryUiState;
  onChange?: () => void;
  revision?: number;
};
export function StatusTabs(props: StatusFilterProps) {
  const state = () => {
    void props.revision;
    return props.state;
  };
  return (
    <div class="factory-status-tabs" role="group" aria-label={t("factory.fieldStatus")}>
      <For each={[undefined, ...state().statuses]} keyed={(status) => status}>
        {(status) => (
          <button
            type="button"
            aria-pressed={
              status() === undefined
                ? state().statusFilter.size === 0
                  ? "true"
                  : "false"
                : state().statusFilter.has(status()!)
                  ? "true"
                  : "false"
            }
            onClick={() => {
              toggleStatus(state(), status());
              props.onChange?.();
            }}
          >
            {status() === undefined ? t("factory.allStatuses") : formatStatusLabel(status()!)}
          </button>
        )}
      </For>
    </div>
  );
}
export function MobileStatusPicker(
  props: StatusFilterProps & {
    cards: readonly FactoryCard[] | null;
  },
) {
  const state = () => {
    void props.revision;
    return props.state;
  };
  const counts = createMemo(() => {
    const result = new Map<FactoryStatus, number>();
    for (const card of props.cards ?? []) {
      result.set(card.status, (result.get(card.status) ?? 0) + 1);
    }
    return result;
  });
  const selected = createMemo(() =>
    state().statuses.filter((status) => state().statusFilter.has(status)),
  );
  const label = () =>
    selected().length ? selected().map(formatStatusLabel).join(", ") : t("factory.allWork");
  const popoverId = "factory-status-popover";
  return (
    <div class="factory-mobile-status">
      <button
        class="btn factory-mobile-status__trigger"
        type="button"
        popovertarget={popoverId}
        aria-haspopup="dialog"
        aria-expanded="false"
        title={label()}
        aria-label={t("factory.filterChipValue", {
          field: t("factory.fieldStatus"),
          value: label(),
        })}
      >
        <span class="factory-mobile-status__label">{label()}</span>
        <span class="factory-mobile-status__chevron" aria-hidden="true">
          {icons.chevronsUpDown}
        </span>
      </button>
      <div
        class="factory-status-popover"
        id={popoverId}
        popover="auto"
        role="dialog"
        aria-label={t("factory.fieldStatus")}
        ref={factoryPopoverRef("start")}
      >
        <For each={[undefined, ...state().statuses]} keyed={(status) => status}>
          {(status) => (
            <button
              class="factory-status-option"
              type="button"
              aria-pressed={
                status() === undefined
                  ? selected().length === 0
                    ? "true"
                    : "false"
                  : state().statusFilter.has(status()!)
                    ? "true"
                    : "false"
              }
              onClick={() => {
                toggleStatus(state(), status());
                props.onChange?.();
              }}
            >
              <span class="factory-status-option__icon" aria-hidden="true">
                {status() === undefined ? (
                  icons.kanban
                ) : (
                  <span class={["factory-status-dot", `factory-status-dot--${status()}`]} />
                )}
              </span>
              <span>
                {status() === undefined ? t("factory.allWork") : formatStatusLabel(status()!)}
              </span>
              <Show when={props.cards}>
                {(cards) => (
                  <span class="factory-mobile-status__count">
                    {status() === undefined ? cards().length : (counts().get(status()!) ?? 0)}
                  </span>
                )}
              </Show>
              <span class="factory-status-option__check" aria-hidden="true">
                {icons.check}
              </span>
            </button>
          )}
        </For>
      </div>
    </div>
  );
}
export function FilterSelect<Value extends string>(props: {
  label: string;
  value: Value;
  options: readonly FactorySelectOption<Value>[];
  onChange: (value: Value) => void;
}) {
  return (
    <div class="factory-filter-row">
      <span>{props.label}</span>
      <SelectPicker
        value={props.value}
        options={props.options}
        accessibleLabel={props.label}
        onSelect={(value) => {
          const option = props.options.find((candidate) => candidate.value === value);
          if (option && !option.disabled) {
            props.onChange(option.value);
          }
        }}
      />
    </div>
  );
}
function DisplayChoice<Field extends "viewMode" | "layout" | "emptyColumnMode">(props: {
  state: FactoryUiState;
  revision?: number;
  onChange?: () => void;
  disabled?: boolean;
  field: Field;
  labelKey: string;
  options: readonly (readonly [FactoryUiState[Field], string, keyof typeof icons, string?])[];
}) {
  const state = () => {
    void props.revision;
    return props.state;
  };
  return (
    <div class="factory-filter-choice">
      <span class="factory-filter-section__label">{t(`factory.${props.labelKey}`)}</span>
      <div
        class="factory-view-toggle"
        role="group"
        aria-label={t(`factory.${props.labelKey}`)}
        aria-disabled={props.disabled ? "true" : undefined}
      >
        <For each={props.options} keyed={(option) => option[0]}>
          {(option) => (
            <button
              class={["btn", { "is-active": state()[props.field] === option()[0] }]}
              type="button"
              disabled={props.disabled}
              aria-disabled={props.disabled ? "true" : undefined}
              aria-pressed={state()[props.field] === option()[0] ? "true" : "false"}
              aria-label={t(`factory.${option()[3] ?? option()[1]}`)}
              title={t(`factory.${option()[3] ?? option()[1]}`)}
              onClick={() => {
                if (props.disabled) return;
                state()[props.field] = option()[0];
                if (props.field === "emptyColumnMode") {
                  // An explicit personal choice outranks the store setting from
                  // now on, including across reloads (ob-3i5.237).
                  state().emptyColumnModeTouched = true;
                  state().expandedEmptyStatuses.clear();
                }
                props.onChange?.();
              }}
            >
              <span aria-hidden="true">{icons[option()[2]]}</span>
              <span>{t(`factory.${option()[1]}`)}</span>
            </button>
          )}
        </For>
      </div>
    </div>
  );
}
export function DisplayChoices(props: StatusFilterProps & { graphMode: boolean }) {
  const disabled = () => {
    void props.revision;
    return !factoryViewPresentation(props.graphMode).supportsKanbanDisplaySettings;
  };
  const disabledHintId = "factory-kanban-display-settings-hint";
  return (
    <>
      <div
        class={[
          "factory-filter-display__kanban-settings",
          { "is-disabled": disabled() },
        ]}
        role="group"
        aria-label={t("factory.kanbanDisplaySettings")}
        aria-disabled={disabled() ? "true" : undefined}
        aria-describedby={disabled() ? disabledHintId : undefined}
        title={disabled() ? t("factory.kanbanDisplaySettingsHint") : undefined}
      >
        <DisplayChoice
          state={props.state}
          revision={props.revision}
          onChange={props.onChange}
          disabled={disabled()}
          field="viewMode"
          labelKey="filterLayout"
          options={[
            ["board", "viewBoard", "kanban"],
            ["list", "viewList", "list"],
          ]}
        />
        <DisplayChoice
          state={props.state}
          revision={props.revision}
          onChange={props.onChange}
          disabled={disabled()}
          field="layout"
          labelKey="filterDensity"
          options={[
            ["comfortable", "densityComfortable", "layoutComfortable"],
            ["compact", "densityCompact", "layoutCompact"],
          ]}
        />
        <DisplayChoice
          state={props.state}
          revision={props.revision}
          onChange={props.onChange}
          disabled={disabled()}
          field="emptyColumnMode"
          labelKey="emptyColumns"
          options={[
            ["show", "emptyColumnsShow", "eye", "showEmptyColumns"],
            ["collapse", "emptyColumnsCollapse", "minimize", "collapseEmptyColumns"],
            ["hide", "emptyColumnsHide", "eyeOff", "hideEmptyColumns"],
          ]}
        />
        <Show when={disabled()}>
          <span id={disabledHintId} class="factory-filter-display__disabled-hint">
            {t("factory.kanbanDisplaySettingsHint")}
          </span>
        </Show>
      </div>
      {/* ticket: a personal switch, not board data (ob-3i5.83). Off restores the
          plain card immediately, without a reload. */}
      <EpicColorsSwitch state={props.state} revision={props.revision} onChange={props.onChange} />
    </>
  );
}

function EpicColorsSwitch(props: {
  state: FactoryUiState;
  revision?: number;
  onChange?: () => void;
}) {
  const current = () => {
    void props.revision;
    return props.state;
  };
  return (
    <label
      class="factory-filter-row factory-filter-switch"
      title={t("factory.epicColorsHint")}
    >
      <span>{t("factory.epicColors")}</span>
      <input
        type="checkbox"
        role="switch"
        checked={current().epicColors}
        onChange={(event) => {
          current().epicColors = event.currentTarget.checked;
          props.onChange?.();
        }}
      />
    </label>
  );
}
export function MultiFilter<Value extends string>(props: {
  label: string;
  values: Set<Value>;
  options: readonly {
    value: Value;
    label: string;
    count?: number;
    title?: string;
    icon?: () => JSX.Element;
  }[];
  wide?: boolean;
  onChange: () => void;
}) {
  return (
    <div class="factory-filter-section">
      <div class="factory-filter-section__heading">
        <span class="factory-filter-section__label">{props.label}</span>
      </div>
      <div
        class={[
          "factory-filter-section__options",
          {
            "factory-filter-section__options--wide": props.wide,
          },
        ]}
        role="group"
        aria-label={props.label}
      >
        <For each={props.options} keyed={(option) => option.value}>
          {(option) => (
            <label
              class={[
                "factory-filter-option",
                {
                  active: props.values.has(option().value),
                },
              ]}
              title={option().title ?? option().label}
            >
              <input
                type="checkbox"
                checked={props.values.has(option().value)}
                onChange={(event) => {
                  if (event.currentTarget.checked) {
                    props.values.add(option().value);
                  } else {
                    props.values.delete(option().value);
                  }
                  props.onChange();
                }}
              />
              <span class="factory-filter-option__copy">
                {option().icon ? <i aria-hidden="true">{option().icon?.()}</i> : null}
                {option().label}
              </span>
              <Show when={option().count !== undefined}>
                <span
                  class="factory-filter-option__count"
                  aria-label={t(
                    option().count === 1
                      ? "factory.viewPresetCountOne"
                      : "factory.viewPresetCount",
                    {
                      count: String(option().count),
                    },
                  )}
                >
                  {option().count}
                </span>
              </Show>
            </label>
          )}
        </For>
      </div>
    </div>
  );
}
