// @vitest-environment node
import "../../test/host.setup.ts";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { normalizeCascadePlan } from "./cascade.ts";
import {
  applyEpicAssignmentPlan,
  isCascadePlanIncomplete,
  updateFactoryCardProperties,
} from "./mutations.ts";
import { getFactoryState } from "./runtime.ts";
import { createFactoryCard, createFactoryTestClient } from "./test/index-helpers.ts";

const caps = {
  maxDepth: 4,
  maxDescendants: 100,
  depthReached: false,
  countReached: false,
  unreadable: [],
  invalidRows: 0,
};

function epicCard(overrides = {}) {
  return createFactoryCard({
    id: "ep-1",
    title: "Epic",
    metadata: {
      tickets: {
        status: "open",
        type: "epic",
        dependencyCount: 0,
        dependentCount: 0,
        commentCount: 0,
      },
    },
    ...overrides,
  });
}

function planPayload(counts = { found: 2, assign: 2, reassign: 0, same: 0, conflict: 0, blocked: 0 }) {
  return {
    plan: {
      epic: { id: "ep-1", title: "Epic", issueType: "epic", status: "open", assignee: "" },
      assignee: "programador",
      reassignExisting: false,
      entries: [
        {
          id: "a",
          title: "Ticket a",
          issueType: "task",
          status: "open",
          assignee: "",
          disposition: "assign",
        },
        {
          id: "c",
          title: "Ticket c",
          issueType: "task",
          status: "open",
          assignee: counts.conflict ? "other" : "",
          disposition: counts.conflict ? "conflict" : "assign",
        },
      ],
      counts,
      caps,
    },
  };
}

function outcomePayload(overrides: Record<string, unknown> = {}) {
  return {
    card: epicCard({ agentId: "programador", updatedAt: 5 }),
    cascade: {
      epicId: "ep-1",
      assignee: "programador",
      assigned: ["a", "c"],
      reassigned: [],
      skippedSame: [],
      conflicts: [],
      blocked: [],
      failed: [],
      caps,
      ...overrides,
    },
  };
}

function setup(handlers: Record<string, (params: unknown) => unknown>) {
  const host = {};
  const client = createFactoryTestClient((method, params) => {
    const handler = handlers[method];
    if (!handler) throw new Error(`unexpected request ${method}`);
    return handler(params);
  });
  const state = getFactoryState(host);
  const card = epicCard();
  state.cards = [card];
  state.loaded = true;
  return { ctx: { host, client }, state, card };
}

const listPayload = () => ({ cards: [], statuses: ["open"] });
const planFrom = (payload: unknown) => {
  const plan = normalizeCascadePlan(payload);
  if (!plan) throw new Error("expected plan");
  return plan;
};

beforeEach(() => {
  vi.clearAllMocks();
});

describe("epic assignment scope", () => {
  it("opens a scope decision from the frozen plan without writing", async () => {
    const { ctx, state } = setup({
      "factory.cards.assignCascadePlan": () => planPayload(),
    });
    const handled = await updateFactoryCardProperties({
      ...ctx,
      card: state.cards[0]!,
      patch: { agentId: "programador" },
    });
    expect(handled).toBe(true);
    expect(state.scopeDialog).toMatchObject({
      action: "assign",
      agentId: "programador",
      stage: "confirm",
    });
    expect(ctx.client.request).toHaveBeenCalledTimes(1);
    expect(ctx.client.request).toHaveBeenCalledWith(
      "factory.cards.assignCascadePlan",
      expect.any(Object),
    );
  });

  it("leaves a readable-only decision when the plan request fails", async () => {
    const { ctx, state } = setup({
      "factory.cards.assignCascadePlan": () => {
        throw new Error("store unavailable");
      },
    });
    await updateFactoryCardProperties({
      ...ctx,
      card: state.cards[0]!,
      patch: { agentId: "programador" },
    });
    expect(state.scopeDialog).toMatchObject({ action: "assign", stage: "confirm" });
    expect(state.scopeDialog?.action === "assign" && state.scopeDialog.plan).toBeUndefined();
    expect(state.scopeDialog?.action === "assign" && state.scopeDialog.planError).toContain(
      "Only this epic can be assigned",
    );
    expect(ctx.client.request).toHaveBeenCalledTimes(1);
  });

  it("marks capped and malformed plans incomplete", () => {
    const capped = planFrom(planPayload());
    expect(
      isCascadePlanIncomplete({
        ...capped,
        caps: { ...capped.caps, countReached: true },
      }),
    ).toBe(true);
    const malformed = planFrom(planPayload());
    expect(
      isCascadePlanIncomplete({ ...malformed, entries: malformed.entries.slice(0, 1) }),
    ).toBe(true);
  });

  it("applies the guarded cascade and records its outcome", async () => {
    const { ctx, state } = setup({
      "factory.cards.assignCascade": () => outcomePayload(),
      "factory.cards.list": listPayload,
    });
    const applied = await applyEpicAssignmentPlan({
      ...ctx,
      card: state.cards[0]!,
      agentId: "programador",
      plan: planFrom(planPayload()),
    });
    expect(applied).toBe(true);
    const write = ctx.client.request.mock.calls.find(
      ([method]) => method === "factory.cards.assignCascade",
    )?.[1] as Record<string, unknown>;
    expect(write).toMatchObject({
      id: "ep-1",
      agentId: "programador",
      expectedAssignee: "",
      reassignExisting: false,
    });
    expect(state.cascadeResult?.assigned).toEqual(["a", "c"]);
    expect(state.error).toBeNull();
  });

  it("requires explicit opt-in before reassigning descendants", async () => {
    const confirm = vi.fn(() => false);
    const { ctx, state } = setup({
      "factory.cards.assignCascade": () =>
        outcomePayload({ assigned: ["a"], conflicts: [{ id: "c", title: "Ticket c", assignee: "other" }] }),
      "factory.cards.list": listPayload,
    });
    const plan = planFrom(
      planPayload({ found: 2, assign: 1, reassign: 0, same: 0, conflict: 1, blocked: 0 }),
    );
    await applyEpicAssignmentPlan({
      ...ctx,
      card: state.cards[0]!,
      agentId: "programador",
      plan,
      confirm,
    });
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(confirm.mock.calls[0]?.[0]).toContain("c — other");
    const write = ctx.client.request.mock.calls.find(
      ([method]) => method === "factory.cards.assignCascade",
    )?.[1] as Record<string, unknown>;
    expect(write.reassignExisting).toBe(false);
  });

  it("surfaces a partial failure instead of reporting success", async () => {
    const { ctx, state } = setup({
      "factory.cards.assignCascade": () =>
        outcomePayload({
          assigned: ["a"],
          failed: [{ id: "c", code: "command_failed", message: "bd exited 1" }],
        }),
      "factory.cards.list": listPayload,
    });
    await applyEpicAssignmentPlan({
      ...ctx,
      card: state.cards[0]!,
      agentId: "programador",
      plan: planFrom(planPayload()),
    });
    expect(state.cascadeResult?.failed[0]?.id).toBe("c");
    expect(state.error).toContain("1 failed");
    expect(state.error).toContain("Failed: c.");
  });

  it("keeps the per-ticket write for a non-epic card", async () => {
    const host = {};
    const card = createFactoryCard({ id: "ob-1", title: "Task" });
    const client = createFactoryTestClient((method) => {
      if (method === "factory.cards.update") {
        return { card: { ...card, agentId: "programador", updatedAt: 2 } };
      }
      throw new Error(`unexpected request ${method}`);
    });
    const state = getFactoryState(host);
    state.cards = [card];
    const applied = await updateFactoryCardProperties({
      host,
      client,
      card,
      patch: { agentId: "programador" },
    });
    expect(applied).toBe(true);
    expect(client.request).toHaveBeenCalledWith("factory.cards.update", expect.any(Object));
  });

  it("keeps explicit bulk assignment on the single-write path", async () => {
    const { ctx, state } = setup({
      "factory.cards.update": () => ({ card: epicCard({ agentId: "programador", updatedAt: 2 }) }),
    });
    const applied = await updateFactoryCardProperties({
      ...ctx,
      card: state.cards[0]!,
      patch: { agentId: "programador" },
      cascade: false,
    });
    expect(applied).toBe(true);
    expect(ctx.client.request).toHaveBeenCalledTimes(1);
    expect(ctx.client.request).toHaveBeenCalledWith("factory.cards.update", expect.any(Object));
  });
});
