import { createSignal, untrack } from "solid-js";
import type { SchedulerNotification } from "../../lib/factory/scheduler-notifications.ts";
import type { SchedulerLaunchReceipt } from "../../lib/factory/scheduler-service-client.ts";
import { isToastExpired, toastEventAt, type ToastRetention } from "../../lib/toast-retention.ts";

/**
 * The launches awaiting presentation, owned by the page rather than by the
 * scheduler control (ob-3i5.86).
 *
 * The control can be re-created while the page lives, and a launch must still
 * be announced once and only once. The feed also bounds the stack so a burst of
 * launches cannot cover the board.
 */
export interface SchedulerNotificationFeed {
  readonly items: () => readonly SchedulerNotification[];
  /** Appends unseen launches; a session already presented is ignored. */
  push: (notifications: readonly SchedulerNotification[]) => void;
  /** Baselines historical receipts and appends only sequences observed after the page became current. */
  consumeReceipts: (
    workspaceId: string,
    receipts: readonly SchedulerLaunchReceipt[],
    cursor?: number,
  ) => void;
  /** Removes one presentation by its unique key. The launch stays consumed. */
  dismiss: (key: string) => void;
  /** Records that an until-seen item has actually reached the operator. */
  present: (key: string, notification?: SchedulerNotification) => void;
}

/** At most three cards, matching what fits beside the board without covering it. */
export const SCHEDULER_NOTIFICATION_LIMIT = 3;

export function createSchedulerNotificationFeed(
  limit = SCHEDULER_NOTIFICATION_LIMIT,
  persist = true,
): SchedulerNotificationFeed {
  const itemKey = "factory:scheduler:notification-items";
  const readItems = (): readonly SchedulerNotification[] => {
    try {
      const raw = sessionStorage.getItem(itemKey);
      if (!raw) return [];
      const value = JSON.parse(raw) as { items?: unknown };
      if (!Array.isArray(value.items)) return [];
      return value.items.flatMap((entry) => {
        if (!entry || typeof entry !== "object") return [];
        const row = entry as Record<string, unknown>;
        if (typeof row.id !== "string" || typeof row.title !== "string" || typeof row.sessionKey !== "string") return [];
        const eventAt = typeof row.eventAt === "number" || typeof row.eventAt === "string"
          ? toastEventAt(row.eventAt)
          : undefined;
        const retention: ToastRetention | undefined = row.retention === "until_seen"
          ? "until_seen"
          : row.retention === "ephemeral"
            ? "ephemeral"
            : undefined;
        if (eventAt === undefined || !retention || isToastExpired(retention, eventAt)) return [];
        return [{
          id: row.id,
          ...(typeof row.key === "string" ? { key: row.key } : {}),
          title: row.title,
          ...(typeof row.reason === "string" ? { reason: row.reason } : {}),
          ...(row.kind === "integration" ? { kind: "integration" as const } : {}),
          sessionKey: row.sessionKey,
          eventAt,
          retention,
        }];
      }).slice(-limit);
    } catch {
      return [];
    }
  };
  const initial = persist ? readItems() : [];
  const [items, setItems] = createSignal<readonly SchedulerNotification[]>(initial, {
    ownedWrite: true,
  });
  const keyOf = (entry: SchedulerNotification) => entry.key ?? entry.id;
  const seen = new Set(initial.map(keyOf));
  const presented = new Set<string>();
  const writeItems = (next: readonly SchedulerNotification[]) => {
    if (!persist) return;
    try {
      const pending = next.filter((item) => item.retention !== "until_seen" || !presented.has(keyOf(item)));
      if (pending.length) sessionStorage.setItem(itemKey, JSON.stringify({ items: pending }));
      else sessionStorage.removeItem(itemKey);
    } catch {
      // Presentation remains functional in memory if tab storage is denied.
    }
  };
  let receiptWorkspace: string | undefined;
  let receiptCursor: number | undefined;
  const cursorKey = (workspaceId: string) => `factory:scheduler:receipt-cursor:${workspaceId}`;
  const readCursor = (workspaceId: string): number | undefined => {
    if (!persist) return undefined;
    try {
      const raw = sessionStorage.getItem(cursorKey(workspaceId));
      const value = raw === null ? NaN : Number(raw);
      return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
    } catch {
      return undefined;
    }
  };
  const writeCursor = (workspaceId: string, value: number) => {
    if (!persist) return;
    try {
      sessionStorage.setItem(cursorKey(workspaceId), String(value));
    } catch {
      // Storage is only an additional remount fence; in-memory consumption
      // remains bounded and functional when the host denies tab storage.
    }
  };
  const feed: SchedulerNotificationFeed = {
    items,
    push(notifications) {
      const added = notifications.filter((notification) => {
        const key = keyOf(notification);
        if (seen.has(key)) return false;
        seen.add(key);
        return !isToastExpired(notification.retention, notification.eventAt);
      });
      if (added.length) {
        setItems((previous) => {
          const next = [...previous, ...added].slice(-limit);
          writeItems(next);
          return next;
        });
      }
    },
    consumeReceipts(workspaceId, receipts, cursor) {
      if (receiptWorkspace !== workspaceId) {
        receiptWorkspace = workspaceId;
        receiptCursor = readCursor(workspaceId);
      }
      const latest = Math.max(0, cursor ?? 0, ...receipts.map((entry) => entry.sequence));
      if (receiptCursor === undefined) {
        receiptCursor = latest;
        writeCursor(workspaceId, latest);
        return;
      }
      const unseen = receipts.filter(
        (receipt) => receipt.workspaceId === workspaceId && receipt.sequence > receiptCursor!,
      );
      if (unseen.length) {
        feed.push(unseen.flatMap((receipt) => {
          const eventAt = toastEventAt(receipt.acceptedAt);
          if (eventAt === undefined) return [];
          return [{
            id: receipt.ticketId,
            key: receipt.id,
            title: receipt.title,
            ...(receipt.reason ? { reason: receipt.reason } : {}),
            ...(receipt.kind === "integration" ? { kind: "integration" as const } : {}),
            sessionKey: receipt.sessionKey,
            eventAt,
            retention: "ephemeral" as ToastRetention,
          }];
        }));
      }
      receiptCursor = Math.max(receiptCursor, latest);
      writeCursor(workspaceId, receiptCursor);
    },
    dismiss(key) {
      presented.delete(key);
      setItems((previous) => {
        const next = previous.filter((item) => keyOf(item) !== key);
        writeItems(next);
        return next;
      });
    },
    present(key, notification) {
      if (!notification && presented.has(key)) return;
      const current = notification ? undefined : untrack(items);
      const item = notification ?? current?.find((entry) => keyOf(entry) === key);
      if (!item || item.retention !== "until_seen" || presented.has(key)) return;
      presented.add(key);
      if (current) writeItems(current);
      else writeItems(untrack(items));
    },
  };
  return feed;
}
