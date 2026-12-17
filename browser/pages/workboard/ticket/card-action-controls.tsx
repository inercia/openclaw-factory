/** @jsxImportSource @solidjs/web */
import type { BoardGetParams } from "@openclaw/gateway-protocol";
import type { JSX } from "@solidjs/web";
import { createMemo, For, Show } from "solid-js";
import { icons } from "../../../components/icons.tsx";
import { t } from "../../../i18n/index.ts";
import { isActiveFactoryCard } from "../../../lib/workboard/card-state.ts";
import { stopFactoryCard } from "../../../lib/workboard/execution.ts";
import { archiveFactoryCard } from "../../../lib/workboard/mutations.ts";
import { deliveryTransitionBlockReason } from "../../../lib/workboard/delivery-lifecycle.ts";
import type { FactoryCard } from "../../../lib/workboard/types.ts";
import { openEditModal } from "../view-card-modal.tsx";
import {
  formatStatusLabel,
  factoryMutationContext,
  factoryViewState,
  SessionRunSpinner,
  type FactoryProps,
} from "../view-helpers.tsx";
import {
  getCardActionState,
  moveCardToStatus,
  requestDeleteCard,
} from "./card-actions-controller.ts";

export function CardMoveControl(input: {
  factory: FactoryProps;
  card: FactoryCard;
  busy: boolean;
  options?: {
    wide?: boolean;
  };
}) {
  const state = factoryViewState(() => input.factory);
  const statuses = createMemo(() =>
    state().statuses.includes(input.card.status)
      ? state().statuses
      : [input.card.status, ...state().statuses],
  );
  const StatusSelect = () => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") {
        return;
      }
      if (
        state().busyCardIds.has(input.card.id) ||
        state().dispatching ||
        !input.factory.connected ||
        !input.factory.client
      ) {
        event.preventDefault();
        return;
      }
      const offset = event.key === "ArrowRight" ? 1 : -1;
      const status = statuses()[statuses().indexOf(input.card.status) + offset];
      if (!status) {
        return;
      }
      event.preventDefault();
      void moveCardToStatus(input.factory, input.card, status);
    };
    return (
      <select
        class="factory-card__move-select"
        aria-keyshortcuts="ArrowLeft ArrowRight"
        aria-label={`${t("factory.fieldStatus")}: ${input.card.title}`}
        value={input.card.status}
        disabled={input.busy || !input.factory.connected || !input.factory.client}
        onChange={(event) => {
          const target = event.currentTarget;
          const status = statuses().find((candidate) => candidate === target.value);
          if (status) {
            void moveCardToStatus(input.factory, input.card, status);
          }
        }}
        onKeyDown={handleKeyDown}
      >
        <For each={statuses()} keyed={(status) => status}>
          {(status) => (
            <option
              value={status()}
              selected={status() === input.card.status}
              disabled={Boolean(
                status() !== input.card.status &&
                  deliveryTransitionBlockReason(
                    input.card,
                    status(),
                    state().deliveryPolicy,
                    input.factory.deliveryCapabilities,
                  ),
              )}
            >
              {formatStatusLabel(status())}
            </option>
          )}
        </For>
      </select>
    );
  };
  return (
    <>
      {!isActiveFactoryCard(input.card) || statuses().length < 2 ? null : (
        <label
          class={["factory-card__move", input.options?.wide ? "factory-card__move--wide" : ""]}
          title={t("factory.fieldStatus")}
        >
          <StatusSelect />
          <span class="factory-card__move-chevron" aria-hidden="true">
            {icons.chevronDown}
          </span>
        </label>
      )}
    </>
  );
}

export function CardActionButton(input: {
  params: {
    label: string;
    accessibleLabel?: string;
    icon: JSX.Element;
    className?: string;
    disabled?: boolean;
    ariaHaspopup?: "dialog";
    ariaBusy?: boolean;
    ariaDescribedby?: string;
    ariaDescription?: string;
    title?: string;
    keepDisabledFocusable?: boolean;
    onClick: (event: MouseEvent) => void;
    requestAction?: (action: () => void) => void;
  };
}) {
  return (
    <button
      class={["btn", input.params.className ?? ""]}
      type="button"
      aria-label={input.params.accessibleLabel ?? input.params.label}
      aria-haspopup={input.params.ariaHaspopup}
      aria-busy={input.params.ariaBusy ? "true" : undefined}
      aria-disabled={input.params.disabled ? "true" : undefined}
      aria-describedby={input.params.ariaDescribedby}
      aria-description={input.params.ariaDescription}
      title={input.params.title}
      disabled={input.params.disabled && !input.params.keepDisabledFocusable}
      onClick={(event: MouseEvent) => {
        if (input.params.disabled) return;
        if (input.params.requestAction) {
          input.params.requestAction(() => input.params.onClick(event));
        } else {
          input.params.onClick(event);
        }
      }}
    >
      {input.params.icon}
      <span>{input.params.label}</span>
    </button>
  );
}
export function CardAction(
  input: {
    factory: FactoryProps;
    card: FactoryCard;
    requestAction?: (action: () => void) => void;
  } & (
    | { kind: "edit" }
    | { kind: "archive"; busy: boolean; archived: boolean }
    | { kind: "stop" | "delete"; busy: boolean }
  ),
) {
  const state = factoryViewState(() => input.factory);
  const appearance = createMemo(() => {
    switch (input.kind) {
      case "edit":
        return {
          label: "factory.ticketAction.edit",
          accessibleLabel: "factory.editCard",
          icon: icons.edit,
          disabled: state().dispatching,
        };
      case "archive":
        return {
          label: input.archived ? "factory.ticketAction.restore" : "factory.ticketAction.archive",
          accessibleLabel: input.archived ? "factory.unarchiveCard" : "factory.archiveCard",
          icon: input.archived ? icons.archiveRestore : icons.archive,
          disabled: input.busy,
        };
      case "stop":
        return {
          label: "factory.ticketAction.stop",
          accessibleLabel: "factory.stopSession",
          icon: icons.stop,
          disabled: input.busy || !input.factory.connected,
        };
      case "delete":
        return {
          label: "factory.ticketAction.delete",
          accessibleLabel: "factory.deleteCard",
          icon: icons.trash,
          disabled: input.busy,
        };
    }
    return input satisfies never;
  });
  const perform = () => {
    const context = factoryMutationContext(input.factory);
    switch (input.kind) {
      case "edit":
        openEditModal(state(), input.card);
        input.factory.onRequestUpdate?.();
        break;
      case "archive":
        void archiveFactoryCard({ ...context, cardId: input.card.id, archived: !input.archived });
        break;
      case "stop":
        void stopFactoryCard({
          ...context,
          card: input.card,
          session: getCardActionState(input.factory, input.card).sessionTarget,
        });
        break;
      case "delete":
        void requestDeleteCard(input.factory, input.card);
        break;
    }
  };
  return (
    <CardActionButton
      params={{
        label: t(appearance().label),
        accessibleLabel: t(appearance().accessibleLabel),
        title: t(appearance().accessibleLabel),
        icon: appearance().icon,
        requestAction: input.requestAction,
        ariaHaspopup: input.kind === "edit" ? "dialog" : undefined,
        className: input.kind === "delete" ? "factory-card__delete" : undefined,
        disabled: appearance().disabled,
        onClick: perform,
      }}
    />
  );
}
/**
 * The agent a discussion session runs as: the ticket's assignee when it has one,
 * otherwise the dashboard default. Never a run-scoped actor.
 */

export function OpenSessionCardAction(input: {
  factory: FactoryProps;
  session: BoardGetParams | undefined;
  /** Offered when nothing is linked: creates and opens the ticket's session. */
  onCreate?: () => void | Promise<void>;
  options?: {
    quiet?: boolean;
    busy?: boolean;
    className?: string;
    disabled?: boolean;
    keepUnavailable?: boolean;
    requestAction?: (action: () => void) => void;
    title?: string;
    label?: string;
    description?: string;
  };
}) {
  // The label never changes with the link state; only the icon does.
  const label = () => input.options?.label ?? t("factory.openSession");
  const open = () => {
    const session = input.session;
    if (session && input.factory.onOpenSession) {
      input.factory.onOpenSession(session);
    }
  };
  const create = () => {
    if (input.onCreate) void input.onCreate();
  };
  const activate = () => {
    const run = input.session ? open : create;
    if (input.options?.requestAction) {
      input.options.requestAction(run);
    } else {
      run();
    }
  };
  const icon = () =>
    input.session || !input.onCreate ? icons.messageSquare : icons.messagePlus;
  return (
    <Show when={input.session || input.onCreate || input.options?.keepUnavailable}>
      {input.options?.quiet ? (
        <button
          type="button"
          class="factory-detail__session-link"
          aria-label={label()}
          aria-busy={input.options.busy ? "true" : undefined}
          aria-description={input.options.description}
          disabled={input.options.disabled}
          title={input.options.title}
          onClick={activate}
        >
          <Show when={input.options.busy}>
            <SessionRunSpinner />
          </Show>
          {label()}
        </button>
      ) : (
        <CardActionButton
          params={{
            label: label(),
            icon: input.options?.busy ? <SessionRunSpinner /> : icon(),
            className: input.options?.className,
            disabled: input.options?.disabled,
            ariaBusy: input.options?.busy,
            ariaDescription: input.options?.description,
            title: input.options?.title,
            onClick: activate,
          }}
        />
      )}
    </Show>
  );
}
