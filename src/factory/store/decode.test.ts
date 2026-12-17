import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { decodeListPayload, decodeShowPayload, parseBoardMarker } from "./decode.ts";

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), "..", "fixtures", "bd-1.3.4");

function fixture(name: string): unknown {
  return JSON.parse(readFileSync(join(FIXTURES, name), "utf8")) as unknown;
}

describe("list decoder", () => {
  it("decodes rows, edges and the board marker", () => {
    const { issues, diagnostics } = decodeListPayload(fixture("list.json"));

    expect(diagnostics).toEqual([]);
    expect(issues.map((issue) => issue.id)).toEqual(["fx-b1", "fx-b1.1", "fx-b1.2"]);

    const board = issues[0]!;
    expect(board.board).toEqual({
      key: "example-board",
      icon: "kanban",
      schemaVersion: 1,
      namespace: "openclawFactory",
    });
    expect(board).not.toHaveProperty("parentId");

    const child = issues[1]!;
    expect(child.parentId).toBe("fx-b1");
    expect(child.dependencies).toEqual([
      { issueId: "fx-b1.1", dependsOnId: "fx-b1", type: "parent-child" },
    ]);

    const blocked = issues[2]!;
    expect(blocked.dependencies).toEqual([
      { issueId: "fx-b1.2", dependsOnId: "fx-b1.1", type: "blocks" },
      { issueId: "fx-b1.2", dependsOnId: "fx-b1", type: "parent-child" },
    ]);
    expect(blocked.dependencyCount).toBe(1);
  });

  it("keeps closed rows with their closed-only fields", () => {
    const { issues } = decodeListPayload(fixture("closed-p4.json"));
    expect(issues[0]).toMatchObject({
      status: "closed",
      priority: 4,
      parentId: "fx-b1",
      assignee: "fixture-agent",
      closedAt: "2026-01-01T00:00:00Z",
    });
  });

  it("carries the recorded delivery summary on list rows", () => {
    // The board snapshot feeds the scheduler, so a row without its delivery
    // summary makes the integration guard compare against a missing target
    // branch and stall every ready_to_integrate ticket.
    const row = {
      id: "fx-delivery",
      title: "Ready to integrate",
      issue_type: "task",
      status: "ready_to_integrate",
      priority: 1,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
      labels: [],
      metadata: {
        openclawDelivery: {
          schemaVersion: 1,
          repository: { id: "github.com/inercia/openclaw-factory" },
          target: { branch: "main" },
          primarySession: {
            session: { sessionKey: "agent:programador:factory:one" },
            linkedAt: "2026-01-01T00:00:00Z",
            verifiedWorktree: "/worktrees/fx-delivery",
          },
          roleSessions: [],
        },
      },
    };
    const { issues, diagnostics } = decodeListPayload([row]);
    expect(diagnostics).toEqual([]);
    expect(issues[0]?.delivery).toMatchObject({
      status: "valid",
      targetBranch: "main",
      worktreePath: "/worktrees/fx-delivery",
    });
  });

  it("drops a malformed close time without losing the row", () => {
    const row = {
      id: "fx-open",
      title: "Open",
      issue_type: "task",
      status: "open",
      priority: 2,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
      closed_at: "not-a-date",
      labels: [],
    };
    const decoded = decodeListPayload([row]).issues[0];
    expect(decoded?.id).toBe("fx-open");
    expect(decoded).not.toHaveProperty("closedAt");
  });

  it("carries defer_until on list and detail rows when present", () => {
    const row = {
      id: "fx-defer",
      title: "Dated defer",
      issue_type: "task",
      status: "deferred",
      priority: 2,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
      defer_until: "2026-12-01T09:30:00Z",
      labels: [],
    };
    expect(decodeListPayload([row]).issues[0]?.deferUntil).toBe(row.defer_until);
    expect(decodeShowPayload([row]).issues[0]?.deferUntil).toBe(row.defer_until);
    const undated = { ...row, defer_until: undefined };
    expect(decodeListPayload([undated]).issues[0]?.deferUntil).toBeUndefined();
  });

  it("filters coordination issue types with a diagnostic", () => {
    const payload = [
      {
        id: "fx-msg",
        title: "Agent message",
        issue_type: "message",
        status: "open",
        priority: 1,
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
        labels: [],
      },
    ];
    const { issues, diagnostics } = decodeListPayload(payload);
    expect(issues).toEqual([]);
    expect(diagnostics[0]).toMatchObject({ code: "filtered_type", issueId: "fx-msg" });
  });

  it("rejects malformed rows and tolerates additive types", () => {
    const payload = [
      {
        id: "fx-bad",
        title: "Bad priority",
        issue_type: "task",
        status: "open",
        priority: 9,
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
        labels: [],
      },
      {
        id: "fx-new",
        title: "Additive type",
        issue_type: "convoy",
        status: "open",
        priority: 2,
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
        labels: [],
      },
    ];
    const { issues, diagnostics } = decodeListPayload(payload);
    expect(issues.map((issue) => issue.id)).toEqual(["fx-new"]);
    expect(diagnostics.map((diagnostic) => diagnostic.code)).toEqual([
      "invalid_row",
      "unsupported_issue_type",
    ]);
  });

  it("rejects a payload that is not an array", () => {
    const { issues, diagnostics } = decodeListPayload({ error: "nope" });
    expect(issues).toEqual([]);
    expect(diagnostics[0]!.code).toBe("invalid_row");
  });
});

describe("show decoder", () => {
  it("decodes detail fields and enriched dependencies", () => {
    const { issues, diagnostics } = decodeShowPayload(fixture("show-child.json"));

    expect(diagnostics).toEqual([]);
    const detail = issues[0]!;
    expect(detail).toMatchObject({
      id: "fx-b1.1",
      status: "in_progress",
      assignee: "fixture-agent",
      parentId: "fx-b1",
      revision: "-9000000000000000000",
      description: "Sanitized fixture text.",
      notes: "Sanitized fixture notes.",
    });
    expect(detail.related).toEqual([
      { id: "fx-b1", title: "Example board epic", dependencyType: "parent-child" },
    ]);
  });

  it("carries the dependency type and leaves a missing kind absent", () => {
    const payload = structuredClone(fixture("show-child.json")) as Array<{
      dependencies: Array<Record<string, unknown>>;
    }>;
    payload[0]!.dependencies.push(
      { id: "fx-b2", title: "Blocking task", dependency_type: "blocks" },
      { id: "fx-b3", title: "Legacy enrichment" },
      { id: "fx-b4", title: "Blank kind", dependency_type: "  " },
    );

    const { issues, diagnostics } = decodeShowPayload(payload);

    expect(diagnostics).toEqual([]);
    expect(issues[0]!.related).toEqual([
      { id: "fx-b1", title: "Example board epic", dependencyType: "parent-child" },
      { id: "fx-b2", title: "Blocking task", dependencyType: "blocks" },
      { id: "fx-b3", title: "Legacy enrichment" },
      { id: "fx-b4", title: "Blank kind" },
    ]);
  });
});

describe("board marker validation", () => {
  it("ignores absent metadata", () => {
    expect(parseBoardMarker(undefined)).toEqual({});
    expect(parseBoardMarker({ unrelated: true })).toEqual({});
  });

  it("accepts the Factory marker and appearance fields", () => {
    expect(parseBoardMarker({
      openclawFactory: {
        kind: "board",
        schemaVersion: 1,
        board: { key: "ops", icon: "rocket", color: "blue" },
      },
    }).marker).toEqual({
      key: "ops",
      icon: "rocket",
      color: "blue",
      schemaVersion: 1,
      namespace: "openclawFactory",
    });
  });

  it("rejects malformed and unsupported markers", () => {
    expect(parseBoardMarker("{}").problem).toMatch(/not an object/);
    expect(parseBoardMarker({ openclawFactory: {} }).problem).toMatch(/kind/);
    expect(
      parseBoardMarker({ openclawFactory: { kind: "board", schemaVersion: 2, board: { key: "k" } } })
        .problem,
    ).toMatch(/schemaVersion/);
    expect(
      parseBoardMarker({ openclawFactory: { kind: "board", schemaVersion: 1, board: {} } }).problem,
    ).toMatch(/key/);
  });

  it("records an invalid marker as a row error", () => {
    const payload = [
      {
        id: "fx-b9",
        title: "Bad board",
        issue_type: "epic",
        status: "open",
        priority: 0,
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
        labels: [],
        metadata: { openclawFactory: { kind: "board", schemaVersion: 2, board: { key: "x" } } },
      },
    ];
    const { issues, diagnostics } = decodeListPayload(payload);
    expect(issues[0]!.board).toBeUndefined();
    expect(issues[0]!.boardError).toMatch(/schemaVersion/);
    expect(diagnostics[0]!.code).toBe("invalid_board_marker");
  });
});

describe("comments decoding", () => {
  it("keeps valid comments newest first and drops junk", async () => {
    const { decodeCommentsPayload } = await import("./decode.ts");
    const comments = decodeCommentsPayload([
      { id: "a", text: "older", created_at: "2026-01-01T00:00:00Z" },
      { id: "b", text: "newer", created_at: "2026-02-01T00:00:00Z", author: "ana" },
      { id: "c", text: "", created_at: "2026-03-01T00:00:00Z" },
      { id: "d", created_at: "2026-03-01T00:00:00Z" },
      "nope",
    ]);
    expect(comments.map((comment) => comment.id)).toEqual(["b", "a"]);
    expect(comments[0]).toMatchObject({ author: "ana", text: "newer" });
  });

  it("bounds the list and the text length", async () => {
    const { decodeCommentsPayload, MAX_COMMENTS, MAX_COMMENT_CHARS } = await import("./decode.ts");
    const many = Array.from({ length: MAX_COMMENTS + 20 }, (_, index) => ({
      id: `c${index}`,
      text: "x".repeat(MAX_COMMENT_CHARS + 50),
      created_at: `2026-01-01T00:00:${String(index % 60).padStart(2, "0")}Z`,
    }));
    const comments = decodeCommentsPayload(many);
    expect(comments).toHaveLength(MAX_COMMENTS);
    expect(comments[0]!.text.length).toBeLessThanOrEqual(MAX_COMMENT_CHARS + 1);
  });
});

describe("children decoding", () => {
  it("keeps rows with identity and state and drops the rest", async () => {
    const { decodeChildrenPayload } = await import("./decode.ts");
    const children = decodeChildrenPayload([
      { id: "fx-1", title: "One", status: "in_progress", priority: 1, issue_type: "bug" },
      { id: "fx-2", title: "Two", status: "blocked", priority: 2 },
      { id: "fx-3", title: "No state", priority: 2 },
      { id: "fx-4", status: "open", priority: 2 },
      "nope",
    ]);
    expect(children).toEqual([
      { id: "fx-1", title: "One", status: "in_progress", priority: 1, issueType: "bug" },
      // A row without a type still reads as work, but never guesses the state.
      { id: "fx-2", title: "Two", status: "blocked", priority: 2, issueType: "task" },
    ]);
  });

  it("bounds the list", async () => {
    const { decodeChildrenPayload, MAX_CHILDREN } = await import("./decode.ts");
    const many = Array.from({ length: MAX_CHILDREN + 25 }, (_, index) => ({
      id: `fx-${index}`,
      title: `Child ${index}`,
      status: "open",
      priority: 2,
      issue_type: "task",
    }));
    expect(decodeChildrenPayload(many)).toHaveLength(MAX_CHILDREN);
    expect(decodeChildrenPayload({ nope: true })).toEqual([]);
  });
});

describe("ticket working directory", () => {
  it("reads an absolute path from metadata and rejects anything else", async () => {
    const { parseWorkdir } = await import("./decode.ts");
    expect(parseWorkdir("/srv/example/work")).toEqual({ path: "/srv/example/work" });
    expect(parseWorkdir(undefined)).toEqual({});
    expect(parseWorkdir("")).toEqual({});
    expect(parseWorkdir("relative/path").path).toBeUndefined();
    expect(parseWorkdir("relative/path").problem).toContain("not absolute");
    expect(parseWorkdir("/home/../etc").problem).toContain("traversal");
    expect(parseWorkdir("/" + "x".repeat(2000)).problem).toContain("too long");
    expect(parseWorkdir(42).problem).toContain("not a string");
  });

  it("carries the path on the row and reports an unusable one", async () => {
    const { decodeListPayload } = await import("./decode.ts");
    const { issues, diagnostics } = decodeListPayload([
      { id: "fx-1", title: "One", status: "open", priority: 1, issue_type: "task",
        created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z",
        labels: [], metadata: { "factory.workdir": "/srv/one" } },
      { id: "fx-2", title: "Two", status: "open", priority: 1, issue_type: "task",
        created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z",
        labels: [], metadata: { "factory.workdir": "../escape" } },
    ]);
    expect(issues[0]!.workdir).toBe("/srv/one");
    expect(issues[1]!.workdir).toBeUndefined();
    expect(diagnostics.map((d) => d.code)).toContain("invalid_workdir");
  });
});

describe("ticket worktree metadata", () => {
  it("reads the path and branch, and reports unusable values", async () => {
    const { parseWorktreePath, parseWorktreeBranch } = await import("./decode.ts");
    expect(parseWorktreePath("/srv/wt")).toEqual({ path: "/srv/wt" });
    expect(parseWorktreePath("relative/wt").problem).toContain("not absolute");
    expect(parseWorktreePath("/srv/../etc").problem).toContain("traversal");
    expect(parseWorktreePath(42).problem).toContain("not a string");
    expect(parseWorktreeBranch("ticket/ob-1")).toEqual({ branch: "ticket/ob-1" });
    expect(parseWorktreeBranch("two words").problem).toContain("whitespace");
    expect(parseWorktreeBranch("x".repeat(300)).problem).toContain("too long");
  });

  it("carries both keys on list rows and keeps the branch with a valid path", async () => {
    const { decodeListPayload } = await import("./decode.ts");
    const { issues, diagnostics } = decodeListPayload([
      { id: "fx-1", title: "One", status: "open", priority: 1, issue_type: "task",
        created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z",
        labels: [], metadata: { worktree: "/srv/wt", worktreeBranch: "ticket/fx-1" } },
      { id: "fx-2", title: "Two", status: "open", priority: 1, issue_type: "task",
        created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z",
        labels: [], metadata: { worktree: "relative/wt", worktreeBranch: "ticket/fx-2" } },
    ]);
    expect(issues[0]).toMatchObject({ worktree: "/srv/wt", worktreeBranch: "ticket/fx-1" });
    expect(issues[1]!.worktree).toBeUndefined();
    // A branch without a usable checkout names nothing; it is not carried.
    expect(issues[1]!.worktreeBranch).toBeUndefined();
    expect(diagnostics.map((d) => d.code)).toContain("invalid_worktree");
  });

  it("carries the worktree on detail rows too", async () => {
    const { decodeShowPayload } = await import("./decode.ts");
    const { issues } = decodeShowPayload([
      { id: "fx-1", title: "One", status: "open", priority: 1, issue_type: "task",
        created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z",
        labels: [], dependencies: [], metadata: { worktree: "/srv/wt" } },
    ]);
    expect(issues[0]!.worktree).toBe("/srv/wt");
  });
});

describe("ticket managed worktree intent", () => {
  const row = (id: string, metadata: Record<string, unknown>) => ({
    id, title: "One", status: "open", priority: 1, issue_type: "task",
    created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z",
    labels: [], metadata,
  });

  it("parses only the documented intent and validates its helpers", async () => {
    const { parseWorktreeMode, parseWorktreeBaseRef, parseWorktreeName } = await import("./decode.ts");
    expect(parseWorktreeMode("managed")).toEqual({ mode: "managed" });
    expect(parseWorktreeMode("  managed ")).toEqual({ mode: "managed" });
    expect(parseWorktreeMode("none")).toEqual({ mode: "none" });
    expect(parseWorktreeMode("auto").problem).toContain('must be "managed"');
    expect(parseWorktreeMode(1).problem).toContain("not a string");
    expect(parseWorktreeBaseRef("release/2026")).toEqual({ baseRef: "release/2026" });
    expect(parseWorktreeBaseRef("two words").problem).toContain("whitespace");
    expect(parseWorktreeBaseRef("../main").problem).toContain("usable");
    expect(parseWorktreeBaseRef("main..next").problem).toContain("unsafe");
    expect(parseWorktreeBaseRef("-b").problem).toContain("usable");
    expect(parseWorktreeName("ticket")).toEqual({ name: "ticket" });
    expect(parseWorktreeName("Not Valid").problem).toContain("lowercase");
  });

  it("carries the intent on list rows and leaves it absent when unset", async () => {
    const { decodeListPayload } = await import("./decode.ts");
    const { issues, diagnostics } = decodeListPayload([
      row("fx-1", { "factory.repo": "/srv/project", worktreeMode: "managed", worktreeBaseRef: "main", worktreeName: "ticket", "factory.manualOnly": true, "factory.integration": "none" }),
      row("fx-2", {}),
      row("fx-3", { "factory.manualOnly": "true" }),
    ]);
    expect(issues[0]).toMatchObject({
      worktreeMode: "managed",
      repository: "/srv/project",
      worktreeBaseRef: "main",
      worktreeName: "ticket",
      manualOnly: true,
      integrationOverride: "none",
    });
    expect(issues[1]!.worktreeMode).toBeUndefined();
    expect(issues[1]!.worktreeBaseRef).toBeUndefined();
    expect(issues[1]!.worktreeName).toBeUndefined();
    expect(issues[1]!.manualOnly).toBeUndefined();
    expect(issues[2]!.manualOnly).toBeUndefined();
    expect(diagnostics).toEqual([]);
  });

  it("drops an unknown mode and an unusable ref with their own diagnostic", async () => {
    const { decodeListPayload } = await import("./decode.ts");
    const { issues, diagnostics } = decodeListPayload([
      row("fx-1", { worktreeMode: "always", worktreeBaseRef: "bad ref" }),
    ]);
    expect(issues[0]!.worktreeMode).toBeUndefined();
    expect(issues[0]!.worktreeBaseRef).toBeUndefined();
    expect(diagnostics.map((entry) => entry.code)).toContain("invalid_worktree_intent");
    // The recorded-path diagnostic stays distinct from the intent one.
    expect(diagnostics.map((entry) => entry.code)).not.toContain("invalid_worktree");
  });

  it("carries the intent on detail rows too", async () => {
    const { decodeShowPayload } = await import("./decode.ts");
    const { issues } = decodeShowPayload([
      { ...row("fx-1", { worktreeMode: "managed", "factory.manualOnly": true }), dependencies: [] },
    ]);
    expect(issues[0]!.worktreeMode).toBe("managed");
    expect(issues[0]!.manualOnly).toBe(true);
  });
});
