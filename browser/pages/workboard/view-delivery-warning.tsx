/** @jsxImportSource @solidjs/web */
import { Show, createEffect, onCleanup } from "solid-js";
import type { JSX } from "@solidjs/web";
import { icons } from "../../components/icons.tsx";
import { observeFactoryStatusDismissal } from "./view-popover.ts";

export function deliveryWarningMessages(...groups: readonly (readonly string[] | string | null | undefined)[]) {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const group of groups) {
    const values = typeof group === "string" ? [group] : group ?? [];
    for (const value of values) {
      const message = value.trim().replaceAll("_", " ");
      const key = message.replace(/\s+/g, " ").toLocaleLowerCase();
      if (message && !seen.has(key)) {
        seen.add(key);
        result.push(message);
      }
    }
  }
  return result;
}

export function DeliveryActionWarning(props: {
  id: string;
  action: string;
  messages: readonly string[];
}) {
  return (
    <DeliveryStatusTooltip
      id={props.id}
      label={`${props.action} warning`}
      heading={`${props.action} is unavailable`}
      icon={icons.alertTriangle}
      messages={props.messages}
      show={Boolean(props.messages.length)}
    />
  );
}

export function DeliveryStatusTooltip(props: {
  id: string;
  label: string;
  heading?: string;
  icon: JSX.Element;
  messages?: readonly string[];
  show: boolean;
}) {
  let host!: HTMLElement;
  let trigger: HTMLButtonElement | undefined;
  let panel: HTMLDivElement | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let open = false;
  let pointerInside = false;
  let stopEnvironment: (() => void) | undefined;

  const clearTimer = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };
  const releaseEnvironment = () => {
    stopEnvironment?.();
    stopEnvironment = undefined;
  };
  const dismiss = () => {
    clearTimer();
    releaseEnvironment();
    pointerInside = false;
    if (open && panel?.isConnected) {
      panel.hidePopover();
    }
    open = false;
    trigger?.setAttribute("aria-expanded", "false");
  };
  const watchEnvironment = () => {
    stopEnvironment ??= observeFactoryStatusDismissal(host.ownerDocument, {
      outside: (event) => {
        if (!event.composedPath().includes(host)) dismiss();
      },
      scroll: (event) => {
        if (!(event.target instanceof Node && panel?.contains(event.target))) dismiss();
      },
      escape: (event) => {
        if (event.key === "Escape" && open) {
          event.preventDefault();
          event.stopPropagation();
          dismiss();
        }
      },
    });
  };
  const show = () => {
    clearTimer();
    if (!host.isConnected || !panel || !trigger || !props.show || open) return;
    watchEnvironment();
    panel.showPopover();
    open = true;
    trigger.setAttribute("aria-expanded", "true");
    const anchor = trigger.getBoundingClientRect();
    const bounds = panel.getBoundingClientRect();
    const viewport = host.ownerDocument.documentElement;
    panel.style.left = `${Math.max(8, Math.min(anchor.left, viewport.clientWidth - bounds.width - 8))}px`;
    panel.style.top = `${Math.max(8, anchor.bottom + bounds.height + 8 < viewport.clientHeight ? anchor.bottom + 6 : anchor.top - bounds.height - 6)}px`;
  };
  const enter = () => {
    pointerInside = true;
    clearTimer();
    if (!open) timer = setTimeout(show, 250);
  };
  const leave = () => {
    pointerInside = false;
    clearTimer();
    timer = setTimeout(() => {
      timer = undefined;
      if (!pointerInside && !host.contains(host.ownerDocument.activeElement)) dismiss();
    }, 150);
  };

  createEffect(
    () => `${props.id}\0${props.label}\0${props.messages?.join("\n") ?? ""}`,
    () => dismiss(),
  );
  onCleanup(dismiss);

  return (
    <Show when={props.show}>
      <span
        class="factory-delivery-warning"
        ref={(element) => { host = element; }}
      >
        <button
          ref={(element) => { trigger = element; }}
          class="factory-delivery-warning__trigger"
          type="button"
          aria-label={props.label}
          aria-describedby={props.id}
          aria-expanded="false"
          onPointerEnter={enter}
          onPointerLeave={leave}
          onFocus={show}
          onBlur={leave}
          onClick={(event) => {
            event.stopPropagation();
            show();
          }}
          onKeyDown={(event) => event.stopPropagation()}
        >
          <span aria-hidden="true">{props.icon}</span>
        </button>
        <div
          ref={(element) => { panel = element; }}
          id={props.id}
          class="factory-delivery-warning__popover"
          popover="manual"
          role="tooltip"
          onPointerEnter={enter}
          onPointerLeave={leave}
          onClick={(event) => event.stopPropagation()}
        >
          <strong>{props.heading ?? props.label}</strong>
          <Show when={props.messages?.length}>
            <ul>{props.messages?.map((message) => <li>{message}</li>)}</ul>
          </Show>
        </div>
      </span>
    </Show>
  );
}
