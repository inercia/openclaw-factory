import { describe, expect, it } from "vitest";

import { decideOrder, type DispatchDecisionFacts } from "./dispatch-decision.ts";
import type { OrderRecord } from "./order-record.ts";

const episode = "open@abc123";
const sessionKey = "agent:programador:one";

function order(state: OrderRecord["state"], overrides: Partial<OrderRecord> = {}): OrderRecord {
  return {
    id: "8dd7f0a2-0bf0-4b22-9ad3-ae7d3f95f001",
    kind: "start",
    phase: "open",
    episode,
    sessionKey,
    from: "open",
    at: "2026-11-24T10:00:00.000Z",
    state,
    trusted: true,
    ...overrides,
  };
}

function facts(overrides: Partial<DispatchDecisionFacts> = {}): DispatchDecisionFacts {
  return {
    status: "open",
    kind: "start",
    episode,
    linkState: "live",
    sessionKey,
    runState: "quiet",
    orders: [],
    budget: { state: "available", attempts: 0, limit: 2 },
    now: Date.parse("2026-11-24T11:00:00.000Z"),
    ticketId: "a1",
    title: "Ticket a1",
    nudgePrompt: "Continue this exact phase",
    ...overrides,
  };
}

describe("decideOrder", () => {
  it("creates and first-dispatches when the link is absent", () => {
    expect(decideOrder(facts({ linkState: "absent", sessionKey: undefined }))).toMatchObject({
      action: "first",
    });
  });

  it("first-dispatches a quiet linked session without a receipt", () => {
    expect(decideOrder(facts())).toMatchObject({ action: "first" });
  });

  it("refuses a live active or unknown session", () => {
    expect(decideOrder(facts({ runState: "active" }))).toMatchObject({
      action: "refuse",
      code: "SESSION_ACTIVE",
    });
    expect(decideOrder(facts({ runState: "unknown" }))).toMatchObject({
      action: "refuse",
      code: "SESSION_STATE_UNKNOWN",
    });
  });

  it("nudges only after a trusted sent receipt for the same episode and session", () => {
    const decision = decideOrder(facts({ orders: [order("sent")] }));
    expect(decision).toMatchObject({
      action: "nudge",
      messageKind: "nudge",
      reason: "A confirmed order exists for this episode and session",
    });
    if (decision.action !== "nudge") throw new Error("expected nudge");
    expect(decision.message.startsWith("Continue this exact phase\n\n**Bounded parallelization:**")).toBe(true);
  });

  it("still refuses an active session with a sent receipt", () => {
    expect(decideOrder(facts({ runState: "active", orders: [order("sent")] }))).toMatchObject({
      action: "refuse",
      code: "SESSION_ACTIVE",
    });
  });

  it.each([
    ["replaced", facts({ orders: [order("sent", { sessionKey: "agent:programador:old" })] })],
    ["deleted", facts({ linkState: "absent", sessionKey: undefined, orders: [order("sent")] })],
    ["new revision", facts({ episode: "open@new-sha", orders: [order("sent")] })],
  ])("first-dispatches after a %s session/episode", (_name, input) => {
    expect(decideOrder(input)).toMatchObject({ action: "first" });
  });

  it("does not reuse a pre-close receipt after reopen", () => {
    expect(decideOrder(facts({
      episode: "open@reopened:abc123",
      orders: [order("sent", { episode: "closed@abc123", phase: "closed" })],
    }))).toMatchObject({ action: "first" });
  });

  it("reconciles pending and contradictory outcomes without sending", () => {
    expect(decideOrder(facts({ orders: [order("pending", { sessionKey: "other" })] }))).toMatchObject({
      action: "reconcile",
    });
    expect(decideOrder(facts({ orders: [order("unknown")] }))).toMatchObject({ action: "reconcile" });
  });

  it("does not let failed or foreign records suppress a first dispatch", () => {
    expect(decideOrder(facts({ orders: [order("failed"), order("sent", { trusted: false })] }))).toMatchObject({
      action: "first",
    });
  });

  it("escalates an exhausted quiet budget without sending", () => {
    expect(decideOrder(facts({ budget: { state: "exhausted", attempts: 2, limit: 2 } }))).toMatchObject({
      action: "escalate",
    });
  });
});
