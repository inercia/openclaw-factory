import { createRoot, flush } from "solid-js";
import { beforeEach, describe, expect, it } from "vitest";
import { createSchedulerNotificationFeed } from "./scheduler-notification-feed.ts";
import type { SchedulerNotification } from "../../lib/factory/scheduler-notifications.ts";

/** Signals are only live inside an owner; the page creates this feed in a component. */
beforeEach(() => sessionStorage.clear());

const notification = (id: string, sessionKey = id, overrides: Partial<SchedulerNotification> = {}) => ({
  id,
  title: id.toUpperCase(),
  sessionKey,
  eventAt: Date.now(),
  retention: "ephemeral" as const,
  ...overrides,
});

function withFeed<T>(run: (feed: ReturnType<typeof createSchedulerNotificationFeed>) => T): T {
  return createRoot((dispose) => {
    try {
      return run(createSchedulerNotificationFeed(2));
    } finally {
      dispose();
    }
  });
}

describe("scheduler notification feed", () => {
  it("keeps the newest launches within its limit", () => {
    withFeed((feed) => {
      feed.push([
        notification("a", "one"),
        notification("b", "two"),
      ]);
      feed.push([notification("c", "three")]);
      flush();
      expect(feed.items().map((item) => item.sessionKey)).toEqual(["two", "three"]);
    });
  });

  it("retains the automatic receipt cursor in the page feed across control recreation", () => {
    const workspaceId = "workspace";
    const receipt = (sequence: number) => ({
      id: `${workspaceId}:ticket-${sequence}:session-${sequence}`,
      sequence,
      workspaceId,
      ticketId: `ticket-${sequence}`,
      title: `Ticket ${sequence}`,
      reason: "P2; leaf at depth 0",
      sessionKey: `session-${sequence}`,
      schedulerToken: "automation:factory:scheduler",
      acceptedAt: new Date().toISOString(),
    });
    withFeed((feed) => {
      feed.consumeReceipts(workspaceId, [receipt(1)], 1);
      flush();
      expect(feed.items()).toEqual([]);
      // The scheduler control can be recreated, but the page-owned feed keeps
      // the cursor and still presents a later receipt exactly once.
      feed.consumeReceipts(workspaceId, [receipt(1), receipt(2)], 2);
      flush();
      expect(feed.items().map((entry) => entry.sessionKey)).toEqual(["session-2"]);
      feed.consumeReceipts(workspaceId, [receipt(1)], 1);
      flush();
      expect(feed.items()).toHaveLength(1);
    });
  });

  it("presents a launch and an integration for the same session separately", () => {
    const workspaceId = "workspace";
    const receipt = (sequence: number, overrides: Record<string, unknown> = {}) => ({
      id: `${workspaceId}:ticket-${sequence}:session-${sequence}`,
      sequence,
      workspaceId,
      ticketId: `ticket-${sequence}`,
      title: `Ticket ${sequence}`,
      sessionKey: `session-${sequence}`,
      schedulerToken: "automation:factory:scheduler",
      acceptedAt: new Date().toISOString(),
      ...overrides,
    });
    withFeed((feed) => {
      feed.consumeReceipts(workspaceId, [receipt(1)], 1);
      feed.consumeReceipts(workspaceId, [
        receipt(2, { id: "launch:2", ticketId: "same-ticket", sessionKey: "same-session" }),
        receipt(3, {
          id: "integration:3",
          ticketId: "same-ticket",
          sessionKey: "same-session",
          kind: "integration",
        }),
      ], 3);
      flush();
      expect(feed.items()).toHaveLength(2);
      expect(feed.items().map((entry) => entry.kind)).toEqual([undefined, "integration"]);
      expect(feed.items().map((entry) => entry.key)).toEqual(["launch:2", "integration:3"]);
    });
  });

  it("retains the receipt baseline across a page-level remount in the same tab", () => {
    sessionStorage.clear();
    const receipt = {
      id: "workspace:ticket:session",
      sequence: 7,
      workspaceId: "workspace",
      ticketId: "ticket",
      title: "Ticket",
      sessionKey: "session",
      schedulerToken: "automation:factory:scheduler",
      acceptedAt: new Date().toISOString(),
    };
    withFeed((feed) => feed.consumeReceipts("workspace", [receipt], 7));
    withFeed((feed) => {
      feed.consumeReceipts("workspace", [receipt], 7);
      flush();
      expect(feed.items()).toEqual([]);
    });
    withFeed((feed) => {
      feed.consumeReceipts("workspace", [{ ...receipt, sequence: 8, sessionKey: "session-8" }], 8);
      flush();
      expect(feed.items().map((entry) => entry.sessionKey)).toEqual(["session-8"]);
    });
  });

  it("restores an unexpired visible toast after a page-level remount", () => {
    sessionStorage.clear();
    withFeed((feed) => feed.push([notification("a", "one")]));
    withFeed((feed) => {
      flush();
      expect(feed.items().map((entry) => entry.sessionKey)).toEqual(["one"]);
      feed.dismiss("a");
    });
    withFeed((feed) => {
      flush();
      expect(feed.items()).toEqual([]);
    });
  });

  it("does not replay a launch after it was dismissed", () => {
    withFeed((feed) => {
      const item = notification("a", "one");
      feed.push([item]);
      flush();
      expect(feed.items()).toHaveLength(1);
      feed.dismiss("a");
      flush();
      expect(feed.items()).toEqual([]);
      feed.push([item]);
      flush();
      expect(feed.items()).toEqual([]);
    });
  });

  it("consumes stale receipts without presenting or replaying them", () => {
    const workspaceId = "workspace";
    const stale = {
      id: "workspace:ticket:session",
      sequence: 2,
      workspaceId,
      ticketId: "ticket",
      title: "Ticket",
      sessionKey: "session",
      schedulerToken: "automation:factory:scheduler",
      acceptedAt: new Date(Date.now() - 16 * 60_000).toISOString(),
    };
    sessionStorage.setItem(`factory:scheduler:receipt-cursor:${workspaceId}`, "1");
    withFeed((feed) => {
      feed.consumeReceipts(workspaceId, [stale], 2);
      flush();
      expect(feed.items()).toEqual([]);
      expect(sessionStorage.getItem(`factory:scheduler:receipt-cursor:${workspaceId}`)).toBe("2");
    });
    withFeed((feed) => {
      feed.consumeReceipts(workspaceId, [stale], 2);
      flush();
      expect(feed.items()).toEqual([]);
    });
  });

  it("uses per-item event age when restoring persisted notifications", () => {
    withFeed((feed) => feed.push([
      notification("stale", "stale", { eventAt: Date.now() - 16 * 60_000 }),
      notification("fresh", "fresh"),
    ]));
    withFeed((feed) => expect(feed.items().map((item) => item.id)).toEqual(["fresh"]));
  });

  it("retains errors until first presentation, not event age", () => {
    const item = notification("error", "error", {
      eventAt: Date.now() - 24 * 60 * 60_000,
      retention: "until_seen",
    });
    withFeed((feed) => feed.push([item]));
    withFeed((feed) => {
      expect(feed.items()).toHaveLength(1);
      feed.present("error");
    });
    withFeed((feed) => expect(feed.items()).toEqual([]));
  });

  it("creates no presentation without a confirmed launch", () => {
    withFeed((feed) => {
      feed.push([]);
      expect(feed.items()).toEqual([]);
    });
  });
});
