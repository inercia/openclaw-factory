import { describe, expect, it } from "vitest";

import type { FactoryDependencyEdge } from "../../shared/contracts.ts";
import { computeReadyWork, readReadySourceConfig, type ReadyWorkIssue } from "./ready.ts";

const NOW = Date.parse("2026-06-01T00:00:00Z");

function edge(issueId: string, dependsOnId: string, type: string): FactoryDependencyEdge {
  return { issueId, dependsOnId, type };
}

function row(
  id: string,
  overrides: Partial<ReadyWorkIssue> = {},
): ReadyWorkIssue {
  return { id, status: "open", issueType: "task", ...overrides };
}

function readyIdsOf(rows: ReadyWorkIssue): string[] {
  return [...computeReadyWork(rows, { now: NOW }).readyIds].sort();
}

describe("computeReadyWork", () => {
  it("returns open rows with no blockers", () => {
    const rows = [row("a"), row("b", { dependencies: [] })];
    expect(readyIdsOf(rows)).toEqual(["a", "b"]);
  });

  it("excludes every non-open lifecycle status", () => {
    const rows = ["in_progress", "blocked", "deferred", "hooked", "closed", "pinned", "in_review"].map(
      (status, index) => row(`s${index}`, { status }),
    );
    rows.push(row("open"));
    expect(readyIdsOf(rows)).toEqual(["open"]);
  });

  it("excludes pinned and ephemeral markers even when the status is open", () => {
    const rows = [
      row("pinned", { pinned: true }),
      row("ephemeral", { ephemeral: true }),
      row("both", { pinned: true, ephemeral: true }),
      row("plain"),
    ];
    const computation = computeReadyWork(rows, { now: NOW });
    expect([...computation.readyIds]).toEqual(["plain"]);
    expect(computation.explanations.get("pinned")?.code).toBe("pinned");
    expect(computation.explanations.get("ephemeral")?.code).toBe("ephemeral");
  });

  it("excludes infra and system issue types like bd ready does", () => {
    const rows = [
      row("mr", { issueType: "merge-request" }),
      row("gate", { issueType: "gate" }),
      row("molecule", { issueType: "molecule" }),
      row("rig", { issueType: "rig" }),
      row("agent", { issueType: "agent" }),
      row("role", { issueType: "role" }),
      row("message", { issueType: "message" }),
      row("task"),
    ];
    expect(readyIdsOf(rows)).toEqual(["task"]);
  });

  it("keeps additive work types selectable", () => {
    const rows = [row("bug", { issueType: "bug" }), row("custom", { issueType: "review-request" })];
    expect(readyIdsOf(rows)).toEqual(["bug", "custom"]);
  });

  it("blocks on blocks and conditional-blocks while the target is open", () => {
    const rows = [
      row("a", { dependencies: [edge("a", "b", "blocks")] }),
      row("b", { dependencies: [edge("b", "c", "conditional-blocks")] }),
      row("c"),
    ];
    const computation = computeReadyWork(rows, { now: NOW });
    expect([...computation.readyIds]).toEqual(["c"]);
    expect(computation.explanations.get("a")?.code).toBe("blocked");
    expect(computation.explanations.get("a")?.blockers).toEqual(["b"]);
  });

  it("does not block on a closed target", () => {
    const rows = [
      row("a", { dependencies: [edge("a", "b", "blocks")] }),
      row("b", { status: "closed" }),
    ];
    expect(readyIdsOf(rows)).toEqual(["a"]);
  });

  it("does not block on a pinned target, which is also not ready itself", () => {
    const rows = [
      row("a", { dependencies: [edge("a", "b", "blocks")] }),
      row("b", { status: "pinned" }),
    ];
    expect(readyIdsOf(rows)).toEqual(["a"]);
  });

  it("blocks on a deferred target until it closes", () => {
    const rows = [
      row("a", { dependencies: [edge("a", "b", "blocks")] }),
      row("b", { status: "deferred" }),
    ];
    expect(readyIdsOf(rows)).toEqual([]);
  });

  it("does not treat related edges as blockers", () => {
    const rows = [
      row("a", { dependencies: [edge("a", "b", "related"), edge("a", "c", "relates-to")] }),
      row("b"),
      row("c"),
    ];
    expect(readyIdsOf(rows)).toEqual(["a", "b", "c"]);
  });

  it("propagates a blocked parent down parent-child edges", () => {
    const rows = [
      row("child", { dependencies: [edge("child", "parent", "parent-child")] }),
      row("parent", { dependencies: [edge("parent", "blocker", "blocks")] }),
      row("blocker"),
    ];
    const computation = computeReadyWork(rows, { now: NOW });
    expect([...computation.readyIds]).toEqual(["blocker"]);
    expect(computation.explanations.get("parent")?.code).toBe("blocked");
    expect(computation.explanations.get("child")?.code).toBe("blocked");
    expect(computation.explanations.get("child")?.blockers).toEqual(["parent"]);
  });

  it("keeps a pure parent-child cycle ready, like bd's monotone fixpoint", () => {
    const rows = [
      row("a", { dependencies: [edge("a", "b", "parent-child")] }),
      row("b", { dependencies: [edge("b", "a", "parent-child")] }),
    ];
    expect(readyIdsOf(rows)).toEqual(["a", "b"]);
  });

  it("breaks a cycle that an external blocker reaches", () => {
    const rows = [
      row("a", { dependencies: [edge("a", "b", "parent-child")] }),
      row("b", { dependencies: [edge("b", "a", "parent-child"), edge("b", "x", "blocks")] }),
      row("x"),
    ];
    const computation = computeReadyWork(rows, { now: NOW });
    expect([...computation.readyIds]).toEqual(["x"]);
    expect(computation.explanations.get("a")?.code).toBe("blocked");
    expect(computation.explanations.get("b")?.code).toBe("blocked");
  });

  it("treats an opaque waits-for gate as blocking and reports it", () => {
    const rows = [
      row("waiter", { dependencies: [edge("waiter", "spawner", "waits-for")] }),
      row("spawner"),
    ];
    const computation = computeReadyWork(rows, { now: NOW });
    expect([...computation.readyIds]).toEqual(["spawner"]);
    expect(computation.explanations.get("waiter")?.code).toBe("waits_for");
    expect(computation.explanations.get("waiter")?.blockers).toEqual(["spawner"]);
    expect(computation.diagnostics.map((entry) => entry.code)).toContain("opaque_gate");
  });

  it("ignores a dependency target absent from the row set, like an inner join", () => {
    const rows = [row("a", { dependencies: [edge("a", "missing", "blocks")] })];
    const computation = computeReadyWork(rows, { now: NOW });
    expect([...computation.readyIds]).toEqual(["a"]);
    expect(computation.diagnostics.map((entry) => entry.code)).toContain(
      "missing_dependency_target",
    );
  });

  it("excludes future-deferred rows and keeps past deferrals ready", () => {
    const rows = [
      row("future", { deferUntil: "2026-06-02T00:00:00Z" }),
      row("past", { deferUntil: "2026-05-01T00:00:00Z" }),
      row("invalid", { deferUntil: "not-a-date" }),
    ];
    const computation = computeReadyWork(rows, { now: NOW });
    expect([...computation.readyIds]).toEqual(["past"]);
    expect(computation.explanations.get("future")?.code).toBe("deferred");
    expect(computation.diagnostics.map((entry) => entry.code)).toContain("invalid_defer_until");
  });

  it("excludes direct children of a future-deferred parent only", () => {
    const rows = [
      row("parent", { deferUntil: "2026-06-02T00:00:00Z" }),
      row("child", { parentId: "parent" }),
      row("grandchild", { parentId: "child" }),
      row("other"),
    ];
    const computation = computeReadyWork(rows, { now: NOW });
    expect([...computation.readyIds]).toEqual(["grandchild", "other"]);
    expect(computation.explanations.get("child")?.code).toBe("deferred_parent");
  });

  it("explains every supplied row, ready or not", () => {
    const rows = [row("a"), row("b", { status: "in_progress" })];
    const computation = computeReadyWork(rows, { now: NOW });
    expect(computation.explanations.get("a")).toEqual({
      issueId: "a",
      ready: true,
      detail: "open with no active blockers",
    });
    expect(computation.explanations.get("b")).toMatchObject({ ready: false, code: "status" });
  });

  it("is deterministic for an empty row set", () => {
    const computation = computeReadyWork([], { now: NOW });
    expect(computation.readyIds).toEqual([]);
    expect(computation.diagnostics).toEqual([]);
  });

  it("accepts decoded issue DTOs without an adapter copy", () => {
    const dto = {
      id: "d",
      title: "t",
      issueType: "task",
      status: "open",
      priority: 2,
      labels: [],
      dependencyCount: 0,
      dependentCount: 0,
      commentCount: 0,
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
    } as const;
    // FactoryIssueDto is structurally a ReadyWorkIssue; the compiler is the test.
    const input: readonly ReadyWorkIssue[] = [dto];
    expect(computeReadyWork(input, { now: NOW }).readyIds).toEqual(["d"]);
  });
});

describe("readReadySourceConfig", () => {
  it("accepts computed and bd and rejects anything else", () => {
    expect(readReadySourceConfig(undefined)).toEqual({});
    expect(readReadySourceConfig("computed")).toEqual({ source: "computed" });
    expect(readReadySourceConfig("bd")).toEqual({ source: "bd" });
    expect(readReadySourceConfig("ready").error).toContain('"computed" or "bd"');
    expect(readReadySourceConfig(1).error).toBeDefined();
  });
});
