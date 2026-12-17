import { describe, expect, it } from "vitest";

import {
  CASCADE_LIMITS,
  CascadeError,
  buildCascadePlan,
  cascadeAssign,
  decodeCascadeChildren,
  type CascadeAssignWrite,
  type CascadeDeps,
  type CascadeWriteResult,
} from "./cascade.ts";
import { FactoryReadError, type FactoryReadResult } from "./runner.ts";

type Row = Record<string, unknown>;

function row(id: string, overrides: Row = {}): Row {
  return {
    id,
    title: `Ticket ${id}`,
    issue_type: "task",
    status: "open",
    priority: 2,
    labels: [],
    dependency_count: 0,
    dependent_count: 0,
    comment_count: 0,
    created_at: "2026-11-20T10:00:00Z",
    updated_at: "2026-11-20T10:00:00Z",
    ...overrides,
  };
}

function epic(id: string, overrides: Row = {}): Row {
  return row(id, { issue_type: "epic", ...overrides });
}

function ok<T>(value: T): FactoryReadResult<T> {
  return { ok: true, value, durationMs: 1 };
}

function fail(code: string): FactoryReadResult<unknown> {
  return { ok: false, error: new FactoryReadError(code as never, "read refused"), durationMs: 1 };
}

interface Harness {
  readonly deps: CascadeDeps;
  readonly reads: Array<{ command: string; id: string }>;
  readonly writes: CascadeAssignWrite[];
  failWrites: Map<string, CascadeWriteResult>;
  failChildren: Set<string>;
}

function harness(
  show: Row,
  tree: Record<string, Row[]>,
  options: { writeFailures?: Record<string, CascadeWriteResult> } = {},
): Harness {
  const reads: Array<{ command: string; id: string }> = [];
  const writes: CascadeAssignWrite[] = [];
  const failWrites = new Map(Object.entries(options.writeFailures ?? {}));
  const failChildren = new Set<string>();
  const deps: CascadeDeps = {
    read: async (_workspaceId, request) => {
      reads.push({ command: request.command, id: request.id });
      if (request.command === "show") return ok([show]);
      if (failChildren.has(request.id)) return fail("command_failed");
      return ok(tree[request.id] ?? []);
    },
    write: async (_workspaceId, request) => {
      writes.push(request);
      return failWrites.get(request.id) ?? { ok: true };
    },
  };
  return { deps, reads, writes, failWrites, failChildren };
}

const conflict = (): CascadeWriteResult => ({
  ok: false,
  error: { code: "conflict", message: "assignee mismatch" },
});

describe("cascade plan", () => {
  it("refuses a plain ticket: only an epic cascades", async () => {
    const { deps } = harness(row("task-1"), {});
    await expect(buildCascadePlan(deps, "alpha", "task-1", "programador")).rejects.toMatchObject({
      code: "not_epic",
    });
  });

  it("requires a non-empty agent id", async () => {
    const { deps } = harness(epic("ep-1"), {});
    await expect(buildCascadePlan(deps, "alpha", "ep-1", "")).rejects.toBeInstanceOf(CascadeError);
  });

  it("classifies unassigned, same, different and archived descendants", async () => {
    const { deps } = harness(epic("ep-1"), {
      "ep-1": [
        row("a", { assignee: "" }),
        row("b", { assignee: "programador" }),
        row("c", { assignee: "other-agent" }),
        row("d", { status: "deferred" }),
      ],
    });
    const plan = await buildCascadePlan(deps, "alpha", "ep-1", "programador");
    expect(plan.counts).toEqual({ found: 4, assign: 1, reassign: 0, same: 1, conflict: 1, blocked: 1 });
    expect(plan.entries.map((entry) => [entry.id, entry.disposition])).toEqual([
      ["a", "assign"],
      ["b", "same"],
      ["c", "conflict"],
      ["d", "blocked"],
    ]);
    expect(plan.epic.id).toBe("ep-1");
  });

  it("classifies a different assignee as reassign only when asked", async () => {
    const { deps } = harness(epic("ep-1"), {
      "ep-1": [row("a", { assignee: "other-agent" })],
    });
    const kept = await buildCascadePlan(deps, "alpha", "ep-1", "programador");
    expect(kept.counts.conflict).toBe(1);
    expect(kept.entries[0]?.reason).toBe("another agent");
    const reassigned = await buildCascadePlan(deps, "alpha", "ep-1", "programador", {
      reassignExisting: true,
    });
    expect(reassigned.counts).toMatchObject({ reassign: 1, conflict: 0 });
    expect(reassigned.entries[0]?.disposition).toBe("reassign");
  });

  it("walks descendants of nested epics", async () => {
    const { deps, reads } = harness(epic("ep-1"), {
      "ep-1": [epic("ep-2"), row("leaf-1")],
      "ep-2": [row("leaf-2"), epic("ep-3")],
      "ep-3": [row("leaf-3")],
    });
    const plan = await buildCascadePlan(deps, "alpha", "ep-1", "programador");
    expect(plan.entries.map((entry) => entry.id)).toEqual([
      "ep-2",
      "leaf-1",
      "leaf-2",
      "ep-3",
      "leaf-3",
    ]);
    expect(reads.filter((read) => read.command === "children").map((read) => read.id)).toEqual([
      "ep-1",
      "ep-2",
      "ep-3",
    ]);
  });

  it("stops at the depth bound and reports it", async () => {
    const { deps, reads } = harness(epic("ep-1"), {
      "ep-1": [epic("ep-2")],
      "ep-2": [epic("ep-3")],
      "ep-3": [row("deep")],
    });
    const plan = await buildCascadePlan(deps, "alpha", "ep-1", "programador", {
      limits: { maxDepth: 2 },
    });
    expect(plan.entries.map((entry) => entry.id)).toEqual(["ep-2", "ep-3"]);
    expect(plan.caps.depthReached).toBe(true);
    expect(reads.some((read) => read.id === "ep-3" && read.command === "children")).toBe(false);
  });

  it("stops at the descendant bound and reports it", async () => {
    const { deps } = harness(epic("ep-1"), {
      "ep-1": [row("a"), row("b"), row("c")],
    });
    const plan = await buildCascadePlan(deps, "alpha", "ep-1", "programador", {
      limits: { maxDescendants: 2 },
    });
    expect(plan.entries.map((entry) => entry.id)).toEqual(["a", "b"]);
    expect(plan.caps.countReached).toBe(true);
  });

  it("never widens the hard bounds", async () => {
    const { deps } = harness(epic("ep-1"), { "ep-1": [] });
    const plan = await buildCascadePlan(deps, "alpha", "ep-1", "programador", {
      limits: { maxDepth: 99, maxDescendants: 99_999 },
    });
    expect(plan.caps.maxDepth).toBe(CASCADE_LIMITS.maxDepth);
    expect(plan.caps.maxDescendants).toBe(CASCADE_LIMITS.maxDescendants);
  });

  it("reports an unreadable subtree instead of treating it as empty", async () => {
    const { deps, failChildren } = harness(epic("ep-1"), {
      "ep-1": [epic("ep-2"), row("a")],
    });
    failChildren.add("ep-2");
    const plan = await buildCascadePlan(deps, "alpha", "ep-1", "programador");
    expect(plan.entries.map((entry) => entry.id)).toEqual(["ep-2", "a"]);
    expect(plan.caps.unreadable).toEqual(["ep-2"]);
  });

  it("counts malformed child rows", () => {
    expect(decodeCascadeChildren([{ id: "x" }, row("ok")])).toEqual({
      factory: [
        {
          id: "ok",
          title: "Ticket ok",
          issueType: "task",
          status: "open",
          assignee: "",
        },
      ],
      invalidRows: 1,
    });
    expect(decodeCascadeChildren("not a list")).toEqual({ factory: [], invalidRows: 0 });
  });

  it("fails when the epic cannot be read", async () => {
    const { deps } = harness(epic("ep-1"), {});
    const depsWithBadRead: CascadeDeps = {
      ...deps,
      read: async () => fail("not_found"),
    };
    await expect(buildCascadePlan(depsWithBadRead, "alpha", "ep-1", "programador")).rejects.toMatchObject({
      code: "not_found",
    });
  });
});

describe("cascade assignment", () => {
  it("assigns the epic first and every unassigned descendant with its own guard", async () => {
    const { deps, writes } = harness(epic("ep-1"), {
      "ep-1": [row("a"), row("b", { assignee: "programador" }), row("c", { assignee: "other" })],
    });
    const { outcome } = await cascadeAssign(deps, "alpha", {
      rootId: "ep-1",
      assignee: "programador",
      expectedAssignee: "",
    });
    expect(writes).toEqual([
      { kind: "assign", id: "ep-1", assignee: "programador", expectedAssignee: "" },
      { kind: "assign", id: "a", assignee: "programador", expectedAssignee: "" },
    ]);
    expect(outcome.assigned).toEqual(["a"]);
    expect(outcome.skippedSame).toEqual(["b"]);
    expect(outcome.conflicts).toEqual([{ id: "c", title: "Ticket c", assignee: "other" }]);
    expect(outcome.failed).toEqual([]);
  });

  it("reassigns descendants only when the caller opted in, guarded by the observed value", async () => {
    const { deps, writes } = harness(epic("ep-1", { assignee: "programador" }), {
      "ep-1": [row("c", { assignee: "other" })],
    });
    const { outcome } = await cascadeAssign(deps, "alpha", {
      rootId: "ep-1",
      assignee: "programador",
      expectedAssignee: "programador",
      reassignExisting: true,
    });
    expect(writes.at(-1)).toEqual({
      kind: "assign",
      id: "c",
      assignee: "programador",
      expectedAssignee: "other",
    });
    expect(outcome.assigned).toEqual(["c"]);
    expect(outcome.reassigned).toEqual(["c"]);
    expect(outcome.conflicts).toEqual([]);
  });

  it("reports a guarded conflict and keeps writing the rest", async () => {
    const { deps } = harness(
      epic("ep-1"),
      { "ep-1": [row("a"), row("b")] },
      { writeFailures: { a: conflict() } },
    );
    const { outcome } = await cascadeAssign(deps, "alpha", {
      rootId: "ep-1",
      assignee: "programador",
      expectedAssignee: "",
    });
    expect(outcome.conflicts).toEqual([{ id: "a", title: "Ticket a", assignee: "" }]);
    expect(outcome.assigned).toEqual(["b"]);
  });

  it("reports a partial failure and leaves the successful tickets assigned", async () => {
    const { deps } = harness(
      epic("ep-1"),
      { "ep-1": [row("a"), row("b")] },
      {
        writeFailures: {
          a: { ok: false, error: { code: "command_failed", message: "bd exited 1" } },
        },
      },
    );
    const { outcome } = await cascadeAssign(deps, "alpha", {
      rootId: "ep-1",
      assignee: "programador",
      expectedAssignee: "",
    });
    expect(outcome.failed).toEqual([{ id: "a", code: "command_failed", message: "bd exited 1" }]);
    expect(outcome.assigned).toEqual(["b"]);
  });

  it("does not write archived descendants and lists them as blocked", async () => {
    const { deps, writes } = harness(epic("ep-1"), {
      "ep-1": [row("archived", { status: "deferred" })],
    });
    const { outcome } = await cascadeAssign(deps, "alpha", {
      rootId: "ep-1",
      assignee: "programador",
      expectedAssignee: "",
    });
    expect(writes.map((write) => write.id)).toEqual(["ep-1"]);
    expect(outcome.blocked).toEqual([{ id: "archived", title: "Ticket archived", reason: "archived" }]);
  });

  it("stops before any descendant when the epic write is refused", async () => {
    const { deps, writes } = harness(
      epic("ep-1"),
      { "ep-1": [row("a")] },
      { writeFailures: { "ep-1": conflict() } },
    );
    await expect(
      cascadeAssign(deps, "alpha", {
        rootId: "ep-1",
        assignee: "programador",
        expectedAssignee: "someone",
      }),
    ).rejects.toMatchObject({ code: "conflict" });
    expect(writes.map((write) => write.id)).toEqual(["ep-1"]);
  });

  it("reports the cascade bounds in its outcome", async () => {
    const { deps } = harness(epic("ep-1"), {
      "ep-1": [epic("ep-2")],
      "ep-2": [row("deep")],
    });
    const { outcome } = await cascadeAssign(deps, "alpha", {
      rootId: "ep-1",
      assignee: "programador",
      expectedAssignee: "",
      limits: { maxDepth: 1 },
    });
    expect(outcome.caps.depthReached).toBe(true);
    expect(outcome.assigned).toEqual(["ep-2"]);
  });
});
