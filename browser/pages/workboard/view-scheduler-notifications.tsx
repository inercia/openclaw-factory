/** @jsxImportSource @solidjs/web */
import { For, Show, createEffect, createSignal, onCleanup } from "solid-js";
import { icons } from "../../components/icons.tsx";
import { t } from "../../i18n/index.ts";
import { isToastExpired, EPHEMERAL_TOAST_RETENTION_MS } from "../../lib/toast-retention.ts";
import type { SchedulerNotificationFeed } from "./scheduler-notification-feed.ts";

/** How long one launch card stays before dismissing itself. */
const LIFETIME_MS = 10_000;

/**
 * Floating launch notifications (ob-3i5.86).
 *
 * The host exposes no notification member on `ControlUiHost` and the gateway
 * `notifications.*` methods belong to Android nodes, so the plugin presents the
 * launch with its own toast styling. Rendering here — a fixed layer at the page
 * root instead of a toolbar span — keeps the header controls in place and lets
 * several launches stack without pushing anything sideways.
 */
export function SchedulerNotifications(props: {
  feed: SchedulerNotificationFeed;
  onOpenSession?: (sessionKey: string) => void;
  presented?: boolean;
}) {
  const [paused, setPaused] = createSignal(false);
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const expiryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const deadlines = new Map<string, number>();
  const remaining = new Map<string, number>();
  const tracked = new Set<string>();
  const identity = (notification: { readonly key?: string; readonly id: string }) =>
    notification.key ?? notification.id;
  let layer: HTMLElement | undefined;

  function stop(key: string) {
    const timer = timers.get(key);
    if (timer !== undefined) {
      clearTimeout(timer);
      timers.delete(key);
    }
  }

  function start(key: string, ms: number) {
    stop(key);
    deadlines.set(key, performance.now() + ms);
    timers.set(
      key,
      setTimeout(() => {
        timers.delete(key);
        deadlines.delete(key);
        props.feed.dismiss(key);
      }, ms),
    );
  }

  function startExpiry(key: string, eventAt: number) {
    const timer = expiryTimers.get(key);
    if (timer !== undefined) clearTimeout(timer);
    expiryTimers.set(
      key,
      setTimeout(() => {
        expiryTimers.delete(key);
        props.feed.dismiss(key);
      }, Math.max(0, eventAt + EPHEMERAL_TOAST_RETENTION_MS - Date.now())),
    );
  }

  function pause() {
    if (paused()) return;
    setPaused(true);
    const now = performance.now();
    for (const [key, timer] of [...timers]) {
      clearTimeout(timer);
      timers.delete(key);
      remaining.set(key, Math.max(0, (deadlines.get(key) ?? now) - now));
    }
  }

  function resume() {
    if (!paused()) return;
    setPaused(false);
    for (const [key, ms] of [...remaining]) {
      remaining.delete(key);
      start(key, ms);
    }
  }

  createEffect(
    () => ({ items: props.feed.items(), presented: props.presented !== false }),
    (current) => {
      const items = current.items;
      const live = new Set(items.map(identity));
      for (const key of [...tracked]) {
        if (live.has(key)) continue;
        stop(key);
        const expiryTimer = expiryTimers.get(key);
        if (expiryTimer !== undefined) clearTimeout(expiryTimer);
        expiryTimers.delete(key);
        remaining.delete(key);
        deadlines.delete(key);
        tracked.delete(key);
      }
      for (const item of items) {
        const key = identity(item);
        if (tracked.has(key)) continue;
        if (!current.presented) continue;
        tracked.add(key);
        props.feed.present(key, item);
        if (item.retention === "ephemeral") {
          if (isToastExpired(item.retention, item.eventAt)) {
            props.feed.dismiss(key);
            continue;
          }
          startExpiry(key, item.eventAt);
        }
        if (paused()) {
          remaining.set(key, LIFETIME_MS);
        } else {
          start(key, LIFETIME_MS);
        }
      }
    },
  );

  onCleanup(() => {
    for (const key of [...timers.keys()]) stop(key);
    for (const timer of expiryTimers.values()) clearTimeout(timer);
  });

  return (
    <Show when={props.presented !== false && props.feed.items().length > 0}>
      <div
        class="factory-scheduler-notifications"
        role="status"
        aria-live="polite"
        aria-atomic="false"
        aria-relevant="additions text"
        ref={(element) => {
          layer = element;
        }}
        onMouseEnter={pause}
        onMouseLeave={resume}
        onFocusIn={pause}
        onFocusOut={(event: FocusEvent) => {
          // Keep the lifetime paused while focus moves between the cards.
          if (event.relatedTarget instanceof Node && layer?.contains(event.relatedTarget)) return;
          resume();
        }}
      >
        <For each={props.feed.items()} keyed={(notification) => notification.key ?? notification.id}>
          {(notification) => (
            <div class="toast">
              <span class="message">
                {notification().kind === "integration"
                  ? t("factory.schedulerIntegrationStarted", { title: notification().title })
                  : t("factory.schedulerStarted", { id: notification().id, title: notification().title })}
                <Show when={notification().reason}>
                  <span class="factory-scheduler-notification__reason">{notification().reason}</span>
                </Show>
              </span>
              <button
                type="button"
                class="toast__action"
                disabled={!props.onOpenSession}
                onClick={() => props.onOpenSession?.(notification().sessionKey)}
              >
                {t("factory.schedulerOpenSession")}
              </button>
              <button
                type="button"
                aria-label={t("factory.schedulerDismiss")}
                onClick={() => props.feed.dismiss(notification().key ?? notification().id)}
              >
                {icons.x}
              </button>
            </div>
          )}
        </For>
      </div>
    </Show>
  );
}
