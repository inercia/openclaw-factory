import "../../test/dom.setup.ts";
import { createComponent, render } from "@solidjs/web";
import { createRoot, flush } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { SchedulerNotifications } from "./view-scheduler-notifications.tsx";
import { createSchedulerNotificationFeed } from "./scheduler-notification-feed.ts";
import type { SchedulerNotification } from "../../lib/factory/scheduler-notifications.ts";

beforeEach(() => {
  vi.useFakeTimers();
  sessionStorage.clear();
});
afterEach(() => vi.useRealTimers());

const launch = (id: string, sessionKey = `agent:writer:${id}`): SchedulerNotification => ({
  id,
  title: `Ticket ${id}`,
  sessionKey,
  eventAt: Date.now(),
  retention: "ephemeral",
});

function mount() {
  const onOpenSession = vi.fn();
  const container = document.createElement("div");
  document.body.append(container);
  let feed!: ReturnType<typeof createSchedulerNotificationFeed>;
  const dispose = createRoot((disposeRoot) => {
    // The page creates the feed inside its component, so it is owned there too.
    feed = createSchedulerNotificationFeed(undefined, false);
    render(() => createComponent(SchedulerNotifications, { feed, onOpenSession }), container);
    return disposeRoot;
  });
  onTestFinished(() => {
    dispose();
    container.remove();
  });
  return { feed, onOpenSession, container };
}

const cards = (container: HTMLElement) => [...container.querySelectorAll(".toast")];

describe("scheduler launch notifications", () => {
  it("announces a confirmed launch accessibly, outside the board content", () => {
    const { feed, container } = mount();
    feed.push([{ ...launch("a1"), reason: "P1; leaf at depth 2; unblocks 1" }]);
    flush();
    const layer = container.querySelector(".factory-scheduler-notifications")!;
    expect(layer.getAttribute("role")).toBe("status");
    expect(layer.getAttribute("aria-live")).toBe("polite");
    expect(cards(container)).toHaveLength(1);
    expect(cards(container)[0].textContent).toContain("Scheduler started a1 · Ticket a1");
    expect(cards(container)[0].querySelector(".factory-scheduler-notification__reason")?.textContent)
      .toBe("P1; leaf at depth 2; unblocks 1");
    expect(cards(container)[0].querySelector(".toast__action")?.textContent).toBe("Open session");
    expect(cards(container)[0].querySelector("button[aria-label]")?.getAttribute("aria-label")).toBe(
      "Dismiss notification",
    );
  });

  it("announces an integration separately from its ticket launch", () => {
    const { feed, container } = mount();
    feed.push([
      { ...launch("a1"), key: "launch:a1", sessionKey: "agent:writer:a1" },
      {
        id: "a1",
        key: "integration:a1",
        kind: "integration",
        title: "Ticket a1",
        sessionKey: "agent:writer:a1",
        eventAt: Date.now(),
        retention: "ephemeral",
      },
    ]);
    flush();
    expect(cards(container)).toHaveLength(2);
    expect(cards(container)[0].textContent).toContain("Scheduler started a1 · Ticket a1");
    expect(cards(container)[1].textContent).toContain("Starting integration for Ticket a1");
  });

  it("opens the launched session", () => {
    const { feed, onOpenSession, container } = mount();
    feed.push([launch("a1"), launch("a2")]);
    flush();
    (cards(container)[1].querySelector(".toast__action") as HTMLButtonElement).click();
    expect(onOpenSession).toHaveBeenCalledWith("agent:writer:a2");
    expect(cards(container)).toHaveLength(2);
  });

  it("dismisses one launch and never shows it again", () => {
    const { feed, container } = mount();
    feed.push([launch("a1"), launch("a2")]);
    flush();
    (cards(container)[0].querySelector("button[aria-label]") as HTMLButtonElement).click();
    flush();
    expect(cards(container).map((card) => card.textContent)).toEqual([
      expect.stringContaining("a2"),
    ]);
    // Another pass reporting the same confirmed launches is not a new event.
    feed.push([launch("a1"), launch("a2")]);
    flush();
    expect(cards(container)).toHaveLength(1);
    expect(cards(container)[0].textContent).toContain("a2");
  });

  it("keeps at most three cards so a burst cannot cover the board", () => {
    const { feed, container } = mount();
    feed.push([launch("a1"), launch("a2")]);
    feed.push([launch("a3"), launch("a4")]);
    flush();
    expect(cards(container).map((card) => card.textContent)).toEqual([
      expect.stringContaining("a2"),
      expect.stringContaining("a3"),
      expect.stringContaining("a4"),
    ]);
  });

  it("dismisses itself after its lifetime", () => {
    const { feed, container } = mount();
    feed.push([launch("a1")]);
    flush();
    expect(cards(container)).toHaveLength(1);
    vi.advanceTimersByTime(9_999);
    flush();
    expect(cards(container)).toHaveLength(1);
    vi.advanceTimersByTime(1);
    flush();
    expect(cards(container)).toHaveLength(0);
  });

  it("pauses its lifetime while the operator reads or focuses it", () => {
    const { feed, container } = mount();
    feed.push([launch("a1")]);
    flush();
    const layer = container.querySelector(".factory-scheduler-notifications")!;
    vi.advanceTimersByTime(8_000);
    layer.dispatchEvent(new MouseEvent("mouseenter"));
    vi.advanceTimersByTime(60_000);
    flush();
    expect(cards(container)).toHaveLength(1);
    layer.dispatchEvent(new MouseEvent("mouseleave"));
    vi.advanceTimersByTime(1_900);
    flush();
    expect(cards(container)).toHaveLength(1);
    vi.advanceTimersByTime(100);
    flush();
    expect(cards(container)).toHaveLength(0);
  });

  it("does not let hover or focus override absolute ephemeral expiration", () => {
    const { feed, container } = mount();
    feed.push([launch("a1")]);
    flush();
    const layer = container.querySelector(".factory-scheduler-notifications")!;
    layer.dispatchEvent(new MouseEvent("mouseenter"));
    vi.advanceTimersByTime(15 * 60_000);
    flush();
    expect(cards(container)).toHaveLength(0);
  });

  it("keeps until-seen notifications despite old event age", () => {
    const { feed, container } = mount();
    feed.push([{
      ...launch("a1"),
      retention: "until_seen",
      eventAt: Date.now() - 24 * 60 * 60_000,
    }]);
    flush();
    expect(cards(container)).toHaveLength(1);
  });

  it("does not consume until-seen persistence before the board is presented", () => {
    const onOpenSession = vi.fn();
    const container = document.createElement("div");
    document.body.append(container);
    let feed!: ReturnType<typeof createSchedulerNotificationFeed>;
    const dispose = createRoot((disposeRoot) => {
      feed = createSchedulerNotificationFeed();
      feed.push([{
        ...launch("a1"),
        retention: "until_seen",
        eventAt: Date.now() - 24 * 60 * 60_000,
      }]);
      render(() => createComponent(SchedulerNotifications, {
        feed,
        onOpenSession,
        presented: false,
      }), container);
      return disposeRoot;
    });
    onTestFinished(() => {
      dispose();
      container.remove();
    });
    flush();
    expect(cards(container)).toHaveLength(0);
    expect(sessionStorage.getItem("factory:scheduler:notification-items")).not.toBeNull();
  });
});
