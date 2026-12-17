import { describe, expect, it } from "vitest";
import { createSchedulerNotifications } from "./scheduler-notifications.ts";

describe("scheduler launch notifications", () => {
  it("identifies a confirmed launch and retains its navigation key", () => {
    const consume = createSchedulerNotifications(() => 123);
    expect(consume([{
      id: "a",
      token: "run",
      reason: "P1; leaf at depth 2",
      sessionKey: "agent:writer:one",
    }], new Map([["a", "Implement feature"]])))
      .toEqual([{
        id: "a",
        key: "launch:a:agent:writer:one",
        title: "Implement feature",
        reason: "P1; leaf at depth 2",
        sessionKey: "agent:writer:one",
        eventAt: 123,
        retention: "ephemeral",
      }]);
  });
  it("does not notify failed, cancelled, or unconfirmed starts", () => {
    const consume = createSchedulerNotifications();
    expect(consume([], new Map())).toEqual([]);
    expect(consume([{ id: "a", token: "run" }], new Map())).toEqual([]);
  });
  it("deduplicates repeated results but permits separate launches of a ticket", () => {
    const consume = createSchedulerNotifications();
    const launch = { id: "a", token: "run", sessionKey: "agent:writer:one" };
    expect(consume([launch, launch], new Map())).toHaveLength(1);
    expect(consume([launch], new Map())).toEqual([]);
    expect(consume([{ ...launch, sessionKey: "agent:writer:two" }], new Map())).toHaveLength(1);
  });
});
