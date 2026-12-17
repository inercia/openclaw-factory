/** @jsxImportSource @solidjs/web */
import { dynamic, type JSX } from "@solidjs/web";
import {
  action,
  createMemo,
  createOptimistic,
  createSignal,
  createEffect,
  onSettled,
  For,
  Show,
  untrack,
} from "solid-js";
import { AgentPicker } from "../../components/host-components.tsx";
import { icons } from "../../components/icons.tsx";
import { t } from "../../i18n/index.ts";
import { listen } from "../../lib/listener.ts";
import { normalizeDraftLabels } from "../../lib/workboard/card-state.ts";
import { updateFactoryCardProperties } from "../../lib/workboard/mutations.ts";
import { deliveryTransitionBlockReason } from "../../lib/workboard/delivery-lifecycle.ts";
import { getFactoryState } from "../../lib/workboard/runtime.ts";
import {
  FACTORY_PRIORITIES,
  type FactoryCard,
  type FactoryPriority,
  type FactoryStatus,
} from "../../lib/workboard/types.ts";
import { buildAssignableAgentPickerOptions } from "./agent-filter.ts";
import { moveCardToStatus } from "./view-card-actions.tsx";
import {
  formatPriorityLabel,
  formatStatusLabel,
  PriorityIcon,
  factoryMutationContext,
  factoryViewState,
  type FactoryProps,
} from "./view-helpers.tsx";
import { liveInputValue } from "./view-input-value.ts";
import { factoryPopoverRef } from "./view-popover.ts";
function closePropertyPicker(input: HTMLInputElement) {
  const panel = input.closest<HTMLElement>("[popover]");
  panel?.hidePopover();
  if (panel?.previousElementSibling instanceof HTMLElement) {
    panel.previousElementSibling.focus({
      preventScroll: true,
    });
  }
}
function PropertyPicker<T extends string>(params: {
  id: string;
  label: string;
  value: T;
  options: readonly {
    value: T;
    label: string;
    icon: () => JSX.Element;
    className?: string;
    disabledReason?: string;
  }[];
  className?: string;
  disabled: boolean;
  revision?: number;
  onSelect: (value: T) => void | Promise<unknown>;
}) {
  const selected = createMemo(() => params.options.find((option) => option.value === params.value));
  const select = async (input: HTMLInputElement, value: T) => {
    const trigger = input.closest("[popover]")?.previousElementSibling;
    closePropertyPicker(input);
    if (value !== params.value) {
      await params.onSelect(value);
    }
    // A pending mutation disables the trigger. Restore keyboard position
    // after it renders enabled, unless the operator has focused elsewhere.
    requestAnimationFrame(() => {
      if (
        trigger instanceof HTMLElement &&
        trigger.isConnected &&
        document.activeElement === document.body
      ) {
        trigger.focus({
          preventScroll: true,
        });
      }
    });
  };
  return (
    <div class="factory-detail__property-control">
      <button
        type="button"
        class={["factory-detail__property-trigger", params.className ?? ""]}
        aria-label={`${params.label}: ${selected()?.label ?? params.value}`}
        aria-haspopup="dialog"
        aria-expanded="false"
        popovertarget={params.id}
        disabled={params.disabled}
      >
        <span class="factory-detail__property-icon" aria-hidden="true">
          {selected()?.icon()}
        </span>
        <span>{selected()?.label ?? params.value}</span>
        <span class="factory-detail__property-chevron" aria-hidden="true">
          {icons.chevronDown}
        </span>
      </button>
      <div
        id={params.id}
        popover="auto"
        class="factory-detail__property-menu"
        role="dialog"
        aria-label={params.label}
        ref={factoryPopoverRef()}
      >
        <div role="radiogroup" aria-label={params.label}>
          <For each={params.options} keyed={(option) => option.value}>
            {(option) => {
              const checked = () => {
                void params.revision;
                return params.value === option().value;
              };
              return (
                <label class={["factory-detail__property-option", option().className ?? ""]}>
                  <input
                    checked={checked()}
                    type="radio"
                    name={params.id}
                    value={option().value}
                    autofocus={params.value === option().value}
                    disabled={params.disabled || Boolean(option().disabledReason)}
                    title={option().disabledReason}
                    onClick={(event) => {
                      if (params.value === option().value) {
                        closePropertyPicker(event.currentTarget);
                      }
                    }}
                    onChange={(event) => {
                      void select(event.currentTarget, option().value);
                    }}
                  />
                  <span class="factory-detail__property-icon" aria-hidden="true">
                    {option().icon()}
                  </span>
                  <span>{option().label}</span>
                  <span class="factory-detail__property-check" aria-hidden="true">
                    {params.value === option().value ? icons.check : null}
                  </span>
                </label>
              );
            }}
          </For>
        </div>
      </div>
    </div>
  );
}
export function InlinePriority(input: {
  factory: FactoryProps;
  card: FactoryCard;
  disabled: boolean;
}) {
  return (
    <PropertyPicker<FactoryPriority>
      {...{
        id: `factory-detail-priority-${input.card.id}`,
        label: t("factory.fieldPriority"),
        value: input.card.priority,
        options: FACTORY_PRIORITIES.map((priority) => ({
          value: priority,
          label: formatPriorityLabel(priority),
          icon: () => <PriorityIcon priority={priority} />,
          className: `factory-detail__priority--${priority}`,
        })),
        className: `factory-detail__priority factory-detail__priority--${input.card.priority}`,
        disabled: input.disabled || !input.factory.connected || !input.factory.client,
        revision: input.factory.revision,
        onSelect: (priority) => {
          return updateFactoryCardProperties({
            ...factoryMutationContext(input.factory),
            card: input.card,
            patch: {
              priority,
            },
          });
        },
      }}
    />
  );
}
export function InlineStatus(input: {
  factory: FactoryProps;
  card: FactoryCard;
  disabled: boolean;
}) {
  const state = factoryViewState(() => input.factory);
  const statuses = createMemo(() =>
    state().statuses.includes(input.card.status)
      ? state().statuses
      : [input.card.status, ...state().statuses],
  );
  return (
    <PropertyPicker<FactoryStatus>
      {...{
        id: `factory-detail-status-${input.card.id}`,
        label: t("factory.fieldStatus"),
        value: input.card.status,
        options: statuses().map((status) => ({
          value: status,
          label: formatStatusLabel(status),
          icon: () => <span class={["factory-status-dot", `factory-status-dot--${status}`]} />,
          ...(status !== input.card.status
            ? {
                disabledReason:
                  deliveryTransitionBlockReason(
                    input.card,
                    status,
                    state().deliveryPolicy,
                    input.factory.deliveryCapabilities,
                  ) ?? undefined,
              }
            : {}),
        })),
        disabled: input.disabled || !input.factory.connected || !input.factory.client,
        revision: input.factory.revision,
        onSelect: (status) => moveCardToStatus(input.factory, input.card, status),
      }}
    />
  );
}
export function InlineAgent(input: {
  factory: FactoryProps;
  card: FactoryCard;
  disabled: boolean;
}) {
  const defaultAgentId = createMemo(
    () => input.factory.agentsList?.defaultId ?? input.factory.defaultAgentId ?? "",
  );
  const options = createMemo(() =>
    buildAssignableAgentPickerOptions(
      input.factory.agentsList,
      input.card.agentId ?? "",
      defaultAgentId(),
    ),
  );
  // A rejected assignment has already been reverted in the card by the mutation
  // layer. The drawer keeps the refusal on screen with the action to repeat, and
  // the token remounts the host picker so it cannot keep showing the value the
  // store never accepted.
  const [pickerToken, setPickerToken] = createSignal(1);
  const [failedAgentId, setFailedAgentId] = createSignal<string | null>(null);
  const assign = async (agentId: string): Promise<void> => {
    const applied = await updateFactoryCardProperties({
      ...factoryMutationContext(input.factory),
      card: input.card,
      patch: {
        agentId,
      },
    });
    if (applied === false) {
      setFailedAgentId(agentId);
      setPickerToken((value) => value + 1);
      return;
    }
    setFailedAgentId(null);
  };
  return (
    <div class="factory-detail__agent-assignment">
      <Show when={pickerToken()} keyed>
        {(_token) => (
          <AgentPicker
            {...{
              options: options(),
              value: input.card.agentId ?? "",
              accessibleLabel: t("factory.fieldAgent"),
              disabled: input.disabled || !input.factory.connected || !input.factory.client,
              onSelect: (agentId) => {
                if (agentId !== (input.card.agentId ?? "")) void assign(agentId);
              },
            }}
            class={"factory-detail__property-control factory-detail__agent-picker"}
          />
        )}
      </Show>
      <Show when={failedAgentId()}>
        <div class="factory-detail__property-error" role="alert">
          <span>{t("factory.assignNotApplied")}</span>
          <button
            type="button"
            class="btn btn--xs"
            disabled={input.disabled || !input.factory.connected || !input.factory.client}
            onClick={() => {
              const agentId = failedAgentId();
              if (agentId) void assign(agentId);
            }}
          >
            {t("common.retry")}
          </button>
        </div>
      </Show>
    </div>
  );
}
type InlineTextField = "title" | "notes" | "labels";
type InlineTextProps = {
  owner: FactoryProps;
  card: FactoryCard;
  field: InlineTextField;
  /**
   * Native notes as loaded by the drawer's body read. The card payload does not
   * carry them, and the write surface only appends, so the editor starts empty
   * and the saved text is one new note rather than the whole field.
   */
  notes?: string;
  /** Called after an append lands, so the drawer re-reads the body. */
  onNotesSaved?: () => void;
  disabled: boolean;
  readOnly?: boolean;
  register?: (editor: FactoryInlineText) => () => void;
};
export type FactoryInlineText = {
  readonly draftCardId: string | undefined;
  discardDraft(): void;
  readonly pendingSave: boolean;
  readonly hasUnsavedChanges: boolean;
};
export function InlineText(props: InlineTextProps) {
  let host!: HTMLElement;
  let trigger: HTMLElement | undefined;
  let popover: HTMLElement | undefined;
  let editorInput: HTMLInputElement | HTMLTextAreaElement | undefined;
  let base: FactoryCard | undefined;
  let editing = false;
  let value = "";
  let busy = false;
  const [saving, setSaving] = createOptimistic(false);
  const presentSaving = action(function* (
    pending: Promise<boolean>,
  ): Generator<Promise<boolean>, boolean, boolean> {
    setSaving(true);
    return yield pending;
  });
  let disposed = false;
  let disposeSaveFocus: (() => void) | undefined;
  const [revision, setRevision] = createSignal(0);
  const publish = () => setRevision((previous) => previous + 1);
  const isEditing = () => {
    revision();
    return editing;
  };
  const draftValue = () => {
    revision();
    return value;
  };
  const disabled = () =>
    props.disabled || props.readOnly || !props.owner.connected || !props.owner.client;
  const changed = () => {
    revision();
    if (!base) {
      return false;
    }
    // A note is a new append: an empty draft has nothing to add, and comparing
    // against the stored text would republish the whole field on every save.
    if (props.field === "notes") {
      return value.trim() !== "";
    }
    return props.field === "labels"
      ? JSON.stringify(normalizeDraftLabels(value)) !== JSON.stringify(base.labels)
      : value.trim() !== (base[props.field] ?? "").trim();
  };
  const finish = (restoreFocus = true) => {
    base = undefined;
    const doc = host.ownerDocument;
    const previousFocus = doc.activeElement;
    popover?.hidePopover();
    editing = false;
    publish();
    queueMicrotask(() => {
      if (
        restoreFocus &&
        host.isConnected &&
        (doc.activeElement === previousFocus || doc.activeElement === doc.body)
      ) {
        trigger?.focus();
      }
    });
  };
  const save = async () => {
    if (
      busy ||
      disabled() ||
      !base ||
      ((props.field === "title" || props.field === "notes") && !value.trim())
    ) {
      return;
    }
    const doc = host.ownerDocument;
    let restoreFocus = host.contains(doc.activeElement);
    const trackFocus = (event: Event) => {
      if (
        event.target instanceof Node &&
        event.target !== doc.body &&
        !host.contains(event.target)
      ) {
        restoreFocus = false;
      }
    };
    const trackPointer = (event: Event) => {
      if (event.target instanceof Node && !host.contains(event.target)) {
        restoreFocus = false;
      }
    };
    const stopFocus = listen(doc, "focusin", trackFocus);
    const stopPointer = listen(doc, "pointerdown", trackPointer);
    disposeSaveFocus = () => {
      stopFocus();
      stopPointer();
    };
    busy = true;
    const owner = props.owner;
    const field = props.field;
    const observed = base;
    const patch =
      field === "labels"
        ? {
            labels: normalizeDraftLabels(value),
          }
        : {
            [field]: value,
          };
    let saved = false;
    try {
      const pending = updateFactoryCardProperties({
        ...factoryMutationContext(owner),
        card: observed,
        patch,
      });
      // Publish the owner's busy state before joining the saving transition.
      await Promise.resolve();
      saved = await presentSaving(pending);
    } finally {
      disposeSaveFocus?.();
      disposeSaveFocus = undefined;
      busy = false;
      if (!disposed) {
        publish();
      }
    }
    if (disposed || base?.id !== observed.id) {
      return;
    }
    if (saved) {
      if (field === "notes") {
        props.onNotesSaved?.();
      }
      finish(restoreFocus);
    } else {
      base =
        getFactoryState(owner.host).cards.find((card) => card.id === observed.id) ?? observed;
      publish();
    }
  };
  const openEditor = () => {
    if (!base || !changed()) {
      base = props.card;
      value =
        props.field === "labels"
          ? props.card.labels.join(", ")
          : props.field === "notes"
            ? ""
            : (props.card[props.field] ?? "");
    }
    editing = true;
    publish();
    queueMicrotask(() => {
      if (!host.isConnected || !editing) {
        return;
      }
      if (props.field === "labels") {
        popover?.showPopover();
      }
      editorInput?.focus();
    });
  };
  createEffect(
    () => props.card.id,
    (id) => {
      if (base && base.id !== id) {
        base = undefined;
        editing = false;
        value = "";
        publish();
      }
    },
  );
  onSettled(() => {
    const unregister = props.register?.({
      get draftCardId() {
        return base?.id;
      },
      discardDraft: () => finish(false),
      get pendingSave() {
        return busy;
      },
      get hasUnsavedChanges() {
        return untrack(changed);
      },
    });
    return () => {
      disposed = true;
      disposeSaveFocus?.();
      unregister?.();
    };
  });
  const fieldLabel = () =>
    t(
      props.field === "title"
        ? "factory.fieldTitle"
        : props.field === "notes"
          ? "factory.fieldNotes"
          : "factory.fieldLabels",
    );
  const labelsPopoverId = () => `factory-detail-labels-${props.card.id}`;
  const currentNotes = () => props.notes ?? props.card.notes ?? "";
  const triggerDisabled = () => disabled() && !(props.field === "labels" && changed() && !saving());
  const TriggerContent = () => (
    <span class="factory-detail__text-value">
      {props.field === "labels" ? (
        props.card.labels.length ? (
          <span class="factory-detail__labels">
            <For each={props.card.labels} keyed={(label) => label}>
              {(label) => <span>{label()}</span>}
            </For>
          </span>
        ) : (
          t("factory.inlineAddLabels")
        )
      ) : (
        props.field === "notes"
          ? currentNotes() || t("factory.notePlaceholder")
          : props.card[props.field] || t("factory.inlineAddDescription")
      )}
    </span>
  );
  const Trigger = () => (
    <>
      {props.field === "notes" ? (
        <div
          class="factory-detail__text-trigger factory-detail__text-trigger--notes"
          ref={(element) => {
            trigger = element;
          }}
          role="button"
          tabindex={triggerDisabled() ? -1 : 0}
          aria-label={t("factory.noteAdd")}
          aria-description={fieldLabel()}
          aria-disabled={triggerDisabled() ? "true" : undefined}
          onClick={(event: MouseEvent) => {
            const selection = host.ownerDocument.getSelection();
            const target = event.currentTarget;
            if (
              triggerDisabled() ||
              (selection &&
                !selection.isCollapsed &&
                target instanceof Node &&
                [selection.anchorNode, selection.focusNode].some(
                  (node) => node && target.contains(node),
                ))
            ) {
              return;
            }
            openEditor();
          }}
          onKeyDown={(event: KeyboardEvent) => {
            if (triggerDisabled() || (event.key !== "Enter" && event.key !== " ")) {
              return;
            }
            event.preventDefault();
            openEditor();
          }}
        >
          <TriggerContent />
        </div>
      ) : (
        <button
          type="button"
          ref={(element) => {
            trigger = element;
          }}
          class={[
            "factory-detail__text-trigger",
            `factory-detail__text-trigger--${props.field}`,
          ]}
          aria-description={fieldLabel()}
          aria-haspopup={props.field === "labels" ? "dialog" : undefined}
          aria-controls={props.field === "labels" ? labelsPopoverId() : undefined}
          aria-expanded={props.field === "labels" ? (isEditing() ? "true" : "false") : undefined}
          disabled={triggerDisabled()}
          onClick={openEditor}
        >
          <TriggerContent />
        </button>
      )}
    </>
  );
  const input: JSX.InputEventHandler<HTMLInputElement | HTMLTextAreaElement, InputEvent> = (
    event,
  ) => {
    value = event.currentTarget.value;
    publish();
  };
  const Editor = () => {
    const bindValue = liveInputValue(draftValue);
    const Input = dynamic(() => (props.field === "notes" ? "textarea" : "input"));
    return (
      <span
        class={["factory-detail__text-editor", `factory-detail__text-editor--${props.field}`]}
        onKeyDown={(event: KeyboardEvent) => {
          if (event.isComposing) {
            if (props.field === "labels") {
              event.stopPropagation();
            }
            return;
          }
          if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            if (!busy) {
              finish();
            }
          } else if (
            event.key === "Enter" &&
            (event.target instanceof HTMLInputElement ||
              event.target instanceof HTMLTextAreaElement) &&
            (props.field !== "notes" || event.metaKey || event.ctrlKey)
          ) {
            event.preventDefault();
            event.stopPropagation();
            void save();
          }
        }}
      >
        <Input
          class="settings-input"
          aria-label={fieldLabel()}
          placeholder={props.field === "notes" ? t("factory.notePlaceholder") : undefined}
          rows={props.field === "notes" ? 8 : undefined}
          ref={(element: HTMLInputElement | HTMLTextAreaElement) => {
            bindValue(element);
            editorInput = element;
          }}
          disabled={saving() || (disabled() && !props.readOnly)}
          readonly={props.readOnly}
          onInput={input}
        />
        <span class="factory-detail__text-actions">
          <button
            type="button"
            class="btn"
            disabled={
              saving() ||
              disabled() ||
              ((props.field === "title" || props.field === "notes") && !draftValue().trim())
            }
            onClick={() => void save()}
          >
            {t("common.save")}
          </button>
          <button type="button" class="btn" disabled={saving()} onClick={() => finish()}>
            {t("common.cancel")}
          </button>
        </span>
      </span>
    );
  };
  return (
    <factory-inline-text
      ref={(element: HTMLElement) => {
        host = element;
      }}
    >
      {props.readOnly && !isEditing() && !changed() ? (
        props.field === "labels" ? (
          <div class="factory-detail__labels">
            <For each={props.card.labels} keyed={(label) => label}>
              {(label) => <span>{label()}</span>}
            </For>
          </div>
        ) : props.field === "title" ? (
          props.card.title
        ) : currentNotes() ? (
          <p class="factory-detail__description">{currentNotes()}</p>
        ) : (
          <p class="factory-detail__empty">{t("factory.noteEmpty")}</p>
        )
      ) : props.field === "labels" ? (
        <>
          <Trigger />
          <div
            id={labelsPopoverId()}
            class="factory-detail__labels-popover"
            popover="auto"
            role="dialog"
            aria-label={fieldLabel()}
            ref={[
              factoryPopoverRef(),
              (element) => {
                popover = element;
              },
            ]}
            onToggle={(event) => {
              if (!event.currentTarget.matches(":popover-open")) {
                editing = false;
                publish();
              }
            }}
          >
            {isEditing() ? <Editor /> : null}
          </div>
        </>
      ) : isEditing() ? (
        <>
          <Show when={props.field === "notes" && currentNotes()}>
            <p class="factory-detail__description">{currentNotes()}</p>
          </Show>
          <Editor />
        </>
      ) : (
        <Trigger />
      )}
    </factory-inline-text>
  );
}
