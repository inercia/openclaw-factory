/** @jsxImportSource @solidjs/web */
import { createEffect, createSignal, onSettled, Show } from "solid-js";
import { t } from "../i18n/index.ts";
import {
  EPHEMERAL_TOAST_RETENTION_MS,
  isToastExpired,
  toastEventAt,
  type ToastRetention,
} from "../lib/toast-retention.ts";
import { icons } from "./icons.tsx";

type ToastTone = "info" | "error";

type FactoryToastProps = {
  message: string;
  hidden?: boolean;
  key?: unknown;
  tone?: ToastTone;
  retention?: ToastRetention;
  eventAt?: number | string;
  owner?: object;
  outcomeSource?: boolean;
};

type ToastOutcome = {
  message: string;
  key: unknown;
  dismissed: boolean;
  eventAt: number;
  retention: ToastRetention;
};

const outcomes = new WeakMap<object, Partial<Record<ToastTone, ToastOutcome>>>();

function updateFactoryToastOutcome(owner: object, props: FactoryToastProps) {
  const { message, key, tone = "info" } = props;
  const ownerOutcomes = outcomes.get(owner) ?? {};
  // Recovery starts a new error lifetime without resurrecting an older result.
  if (tone === "info") {
    delete ownerOutcomes.error;
  }
  const previous = ownerOutcomes[tone];
  if (!previous || previous.message !== message || !Object.is(previous.key, key)) {
    const retention = props.retention ?? (tone === "error" ? "until_seen" : "ephemeral");
    ownerOutcomes[tone] = {
      message,
      key,
      dismissed: false,
      eventAt: toastEventAt(props.eventAt) ?? Date.now(),
      retention,
    };
  }
  outcomes.set(owner, ownerOutcomes);
}

export function FactoryToast(props: FactoryToastProps) {
  const localOwner = {};
  const [visible, setVisible] = createSignal(false);
  let host: HTMLElement | undefined;
  let lastMessage = "";
  let lastKey: unknown;
  let lastTone: ToastTone = "info";
  let lastOwner = localOwner;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let expiryTimer: ReturnType<typeof setTimeout> | undefined;
  let remaining = 0;
  let deadline = 0;
  let hovered = false;
  let focused = false;
  let shown = false;
  let hidden = false;

  function pause() {
    if (timer === undefined) {
      return;
    }
    clearTimeout(timer);
    timer = undefined;
    remaining = Math.max(0, deadline - performance.now());
  }

  function clearExpiry() {
    if (expiryTimer === undefined) return;
    clearTimeout(expiryTimer);
    expiryTimer = undefined;
  }

  function resume() {
    if (!host?.isConnected || !shown || hidden || hovered || focused || timer !== undefined) {
      return;
    }
    deadline = performance.now() + remaining;
    timer = setTimeout(dismiss, remaining);
  }

  function dismiss() {
    pause();
    clearExpiry();
    const outcome = outcomes.get(lastOwner)?.[lastTone];
    if (outcome?.message === lastMessage && Object.is(outcome.key, lastKey)) {
      outcome.dismissed = true;
    }
    shown = false;
    setVisible(false);
    hovered = false;
    focused = false;
  }

  createEffect(
    () => ({
      message: props.message,
      key: props.key,
      tone: props.tone ?? "info",
      owner: props.owner ?? localOwner,
      hidden: props.hidden,
      outcomeSource: props.outcomeSource,
      retention: props.retention,
      eventAt: props.eventAt,
    }),
    (next) => {
      hidden = Boolean(next.hidden);
      if (
        next.message !== lastMessage ||
        !Object.is(next.key, lastKey) ||
        next.tone !== lastTone ||
        next.owner !== lastOwner
      ) {
        pause();
        clearExpiry();
        lastMessage = next.message;
        lastKey = next.key;
        lastTone = next.tone;
        lastOwner = next.owner;
        remaining = next.tone === "error" ? 10_000 : 6_000;
      }
      // Only the producer advances shared outcomes. An empty dialog is not recovery.
      if (next.owner === localOwner || next.outcomeSource) {
        updateFactoryToastOutcome(next.owner, next);
      }
      const outcome = outcomes.get(next.owner)?.[next.tone];
      const expired = outcome ? isToastExpired(outcome.retention, outcome.eventAt) : false;
      if (expired && outcome) outcome.dismissed = true;
      shown =
        Boolean(next.message) &&
        !expired &&
        !(
          outcome?.message === next.message &&
          Object.is(outcome.key, next.key) &&
          outcome.dismissed
        );
      setVisible(shown);
      clearExpiry();
      if (
        outcome &&
        Boolean(next.message) &&
        !outcome.dismissed &&
        outcome.retention === "ephemeral"
      ) {
        expiryTimer = setTimeout(
          dismiss,
          Math.max(0, outcome.eventAt + EPHEMERAL_TOAST_RETENTION_MS - Date.now()),
        );
      }
      if (!shown || hidden) {
        hovered = false;
        focused = false;
        pause();
      } else {
        resume();
      }
    },
  );
  onSettled(() => {
    resume();
    return () => {
      pause();
      clearExpiry();
    };
  });

  return (
    <openclaw-factory-toast
      ref={(element) => {
        host = element;
      }}
      hidden={props.hidden}
    >
      <Show when={visible()}>
        <div
          class={props.tone === "error" ? "toast toast--error" : "toast"}
          onMouseEnter={() => {
            hovered = true;
            pause();
          }}
          onMouseLeave={() => {
            hovered = false;
            resume();
          }}
          onFocusIn={() => {
            focused = true;
            pause();
          }}
          onFocusOut={(event: FocusEvent) => {
            focused =
              event.relatedTarget instanceof Node && Boolean(host?.contains(event.relatedTarget));
            resume();
          }}
        >
          <span
            class="message"
            role={props.tone === "error" ? "alert" : "status"}
            aria-atomic="true"
          >
            {props.message}
          </span>
          <button type="button" aria-label={t("common.close")} onClick={dismiss}>
            {icons.x}
          </button>
        </div>
      </Show>
    </openclaw-factory-toast>
  );
}

export function FactoryErrorToast(props: {
  owner: object;
  error: string | null | undefined;
  hidden?: boolean;
}) {
  return (
    <FactoryToast
      owner={props.owner}
      message={props.error ?? ""}
      key={props.error}
      tone="error"
      retention="until_seen"
      hidden={props.hidden}
    />
  );
}
