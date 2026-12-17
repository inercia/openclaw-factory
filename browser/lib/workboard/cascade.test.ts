// @vitest-environment node
import "../../test/host.setup.ts";
import { describe, expect, it } from "vitest";

import {
  cascadeOutcomeText,
  cascadePlanPrompt,
  cascadeReassignPrompt,
  isEpicCard,
  normalizeCascadeOutcome,
  normalizeCascadePlan,
} from "./cascade.ts";
import { createFactoryCard } from "./test/index-helpers.ts";

function entry(id: string, disposition: string, assignee = "") {
  return {
    id,
    title: `Ticket ${id}`,
    issueType: "task",
    status: "open",
    assignee,
    disposition,
  };
}

const caps = {
  maxDepth: 4,
  maxDescendants: 100,
  depthReached: false,
  countReached: false,
  unreadable: [],
  invalidRows: 0,
};

const planPayload = (overrides: Record<string, unknown> = {}) => ({
  plan: {
    epic: { id: "ep-1", title: "Epic", issueType: "epic", status: "open", assignee: "" },
    assignee: "programador",
    reassignExisting: false,
    entries: [
      entry("a", "assign"),
      entry("b", "same", "programador"),
      entry("c", "conflict", "other"),
      entry("d", "blocked"),
    ],
    counts: { found: 4, assign: 1, reassign: 0, same: 1, conflict: 1, blocked: 1 },
    caps,
    ...overrides,
  },
});

const outcomePayload = () => ({
  result: {
    epicId: "ep-1",
    assignee: "programador",
    assigned: ["a"],
    reassigned: [],
    skippedSame: ["b"],
    conflicts: [{ id: "c", title: "Ticket c", assignee: "other" }],
    blocked: [{ id: "d", title: "Ticket d", reason: "archived" }],
    failed: [{ id: "e", code: "command_failed", message: "bd exited 1" }],
    caps,
  },
});

describe("cascade client shape", () => {
  it("detects an epic by its native issue type", () => {
    const epic = createFactoryCard({
      metadata: {
        tickets: {
          status: "open",
          type: "epic",
          dependencyCount: 0,
          dependentCount: 0,
          commentCount: 0,
        },
      },
    });
    expect(isEpicCard(epic)).toBe(true);
    expect(isEpicCard(createFactoryCard())).toBe(false);
  });

  it("reads a plan and its counts", () => {
    const plan = normalizeCascadePlan(planPayload());
    expect(plan?.counts).toEqual({
      found: 4,
      assign: 1,
      reassign: 0,
      same: 1,
      conflict: 1,
      blocked: 1,
    });
    expect(plan?.entries.map((item) => item.id)).toEqual(["a", "b", "c", "d"]);
    expect(plan?.caps.maxDescendants).toBe(100);
  });

  it("refuses a malformed plan instead of treating it as empty", () => {
    expect(normalizeCascadePlan(undefined)).toBeUndefined();
    expect(normalizeCascadePlan({ plan: { epic: { id: "ep-1" } } })).toBeUndefined();
  });

  it("reads the outcome with failures, conflicts and blocked ids", () => {
    const outcome = normalizeCascadeOutcome(outcomePayload());
    expect(outcome?.assigned).toEqual(["a"]);
    expect(outcome?.conflicts[0]?.id).toBe("c");
    expect(outcome?.blocked[0]?.reason).toBe("archived");
    expect(outcome?.failed[0]?.id).toBe("e");
    expect(normalizeCascadeOutcome({ result: { epicId: "ep-1" } })).toBeUndefined();
  });

  it("accepts the transport envelope with the outcome under cascade", () => {
    const envelope = outcomePayload();
    const outcome = normalizeCascadeOutcome({ card: { id: "ep-1" }, cascade: envelope.result });
    expect(outcome?.assigned).toEqual(["a"]);
    expect(outcome?.epicId).toBe("ep-1");
  });

  it("writes the confirmation with the counts and the caps", () => {
    const plan = normalizeCascadePlan(
      planPayload({ caps: { ...caps, countReached: true, maxDescendants: 2 } }),
    );
    expect(plan).toBeDefined();
    const text = cascadePlanPrompt(plan!);
    expect(text).toContain("this epic");
    expect(text).toContain("programador");
    expect(text).toContain("1 unassigned");
    expect(text).toContain("1 with another agent");
    expect(text).toContain("count 2");
  });

  it("lists the conflicting ids for the explicit reassign choice", () => {
    const plan = normalizeCascadePlan(planPayload())!;
    const text = cascadeReassignPrompt(plan);
    expect(text).toContain("(1)");
    expect(text).toContain("c — other");
  });

  it("reports assigned, skipped and failed ids in the outcome message", () => {
    const text = cascadeOutcomeText(normalizeCascadeOutcome(outcomePayload())!);
    expect(text).toContain("1 assigned");
    expect(text).toContain("1 skipped");
    expect(text).toContain("1 failed");
    expect(text).toContain("Failed: e.");
    expect(text).toContain("Skipped with another agent: c.");
  });
});
