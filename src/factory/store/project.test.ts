import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import type { FactoryIssueDto } from "../../shared/contracts.ts";
import { decodeListPayload } from "./decode.ts";
import { projectBoards } from "./project.ts";

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), "..", "fixtures", "bd-1.3.4");

function rows(name: string): unknown {
  return JSON.parse(readFileSync(join(FIXTURES, name), "utf8")) as unknown;
}

function decode(name: string): FactoryIssueDto[] {
  const { issues, diagnostics } = decodeListPayload(rows(name));
  expect(diagnostics).toEqual([]);
  return [...issues];
}

function issue(overrides: Partial<FactoryIssueDto> & { id: string }): FactoryIssueDto {
  return {
    title: overrides.id,
    issueType: "task",
    status: "open",
    priority: 1,
    labels: [],
    dependencyCount: 0,
    dependentCount: 0,
    commentCount: 0,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    ...overrides,
  };
}

function board(id: string, key: string, overrides: Partial<FactoryIssueDto> = {}): FactoryIssueDto {
  return issue({
    id,
    issueType: "epic",
    priority: 0,
    board: { key, schemaVersion: 1 },
    ...overrides,
  });
}

describe("board projection", () => {
  it("places children on their board and keeps the container out of the cards", () => {
    const projection = projectBoards(decode("list.json"));

    expect(projection.diagnostics).toEqual([]);
    expect(projection.unfiled).toEqual([]);
    expect(projection.quarantined).toEqual([]);
    expect(projection.boards).toHaveLength(1);

    const [only] = projection.boards;
    expect(only).toMatchObject({ key: "example-board", epicId: "fx-b1" });
    expect(only!.issues.map((entry) => entry.id)).toEqual(["fx-b1.1", "fx-b1.2"]);
    expect(only!.columns.map((column) => [column.status, column.issues.length])).toEqual([
      ["open", 2],
      ["in_progress", 0],
      ["in_review", 0],
      ["ready_to_integrate", 0],
      ["blocked", 0],
      ["deferred", 0],
      ["closed", 0],
      ["pinned", 0],
      ["hooked", 0],
    ]);
  });

  it("assigns grandchildren to the nearest board ancestor", () => {
    const projection = projectBoards(decode("hierarchy-list.json"));

    expect(projection.diagnostics).toEqual([]);
    expect(projection.boards.map((entry) => entry.key)).toEqual(["example-board", "example-board-b"]);
    expect(projection.boards[0]!.issues.map((entry) => entry.id)).toEqual([
      "fx-b1.1",
      "fx-b1.1.1",
    ]);
    expect(projection.boards[1]!.issues).toEqual([]);
  });

  it("moves a subtree when its epic is reparented, ignoring stale labels", () => {
    const projection = projectBoards(decode("move-after-list.json"));

    expect(projection.diagnostics).toEqual([]);
    const moved = projection.boards.find((entry) => entry.key === "example-board-b")!;
    expect(moved.issues.map((entry) => entry.id)).toEqual(["fx-b1.1", "fx-b1.1.1"]);
    expect(projection.boards.find((entry) => entry.key === "example-board")!.issues).toEqual([]);
  });

  it("preserves closed status and the lowest priority", () => {
    const merged = [...(rows("list.json") as unknown[]), ...(rows("closed-p4.json") as unknown[])];
    const { issues } = decodeListPayload(merged);
    const projection = projectBoards(issues);

    const closed = projection.boards[0]!.columns.find((column) => column.status === "closed")!;
    expect(closed.issues.map((entry) => entry.id)).toEqual(["fx-b1.3"]);
    expect(closed.issues[0]!.priority).toBe(4);
  });

  it("quarantines a conflicting parent instead of guessing", () => {
    const issues = [
      board("fx-b1", "board-a"),
      board("fx-b2", "board-b"),
      issue({
        id: "fx-task",
        parentId: "fx-b1",
        dependencies: [{ type: "parent-child", issueId: "fx-task", dependsOnId: "fx-b2" }],
      }),
    ];
    const projection = projectBoards(issues);

    expect(projection.unfiled).toEqual([]);
    expect(projection.quarantined.map((entry) => entry.id)).toEqual(["fx-task"]);
    expect(projection.diagnostics.map((entry) => entry.code)).toContain("conflicting_parent");
    expect(projection.diagnostics.map((entry) => entry.code)).toContain("ambiguous_ancestor");
  });

  it("quarantines a missing parent instead of filing it as Unfiled", () => {
    const issues = [board("fx-b1", "board-a"), issue({ id: "fx-orphan", parentId: "fx-ghost" })];
    const projection = projectBoards(issues);

    expect(projection.unfiled).toEqual([]);
    expect(projection.quarantined.map((entry) => entry.id)).toEqual(["fx-orphan"]);
    expect(projection.diagnostics[0]).toMatchObject({ code: "missing_parent", issueId: "fx-orphan" });
  });

  it("detects a parent cycle", () => {
    const issues = [
      board("fx-b1", "board-a"),
      issue({ id: "fx-a", parentId: "fx-b" }),
      issue({ id: "fx-b", parentId: "fx-a" }),
    ];
    const projection = projectBoards(issues);

    expect(projection.quarantined.map((entry) => entry.id)).toEqual(["fx-a", "fx-b"]);
    expect(projection.diagnostics.some((entry) => entry.code === "cycle")).toBe(true);
  });

  it("fails safely on a duplicate board key", () => {
    const issues = [
      board("fx-b0", "same-key"),
      board("fx-b1", "same-key"),
      issue({ id: "fx-child", parentId: "fx-b1" }),
    ];
    const projection = projectBoards(issues);

    expect(projection.boards.map((entry) => entry.epicId)).toEqual(["fx-b0"]);
    expect(projection.quarantined.map((entry) => entry.id)).toEqual(["fx-b1", "fx-child"]);
    const codes = projection.diagnostics.map((entry) => entry.code);
    expect(codes).toContain("duplicate_board_key");
    expect(codes).toContain("ambiguous_ancestor");
  });

  it("rejects a nested board container", () => {
    const issues = [
      board("fx-b1", "outer"),
      board("fx-b1.9", "inner", { parentId: "fx-b1" }),
      issue({ id: "fx-b1.9.1", parentId: "fx-b1.9" }),
    ];
    const projection = projectBoards(issues);

    expect(projection.boards.map((entry) => entry.key)).toEqual(["outer"]);
    expect(projection.quarantined.map((entry) => entry.id)).toEqual(["fx-b1.9", "fx-b1.9.1"]);
    expect(projection.diagnostics.some((entry) => entry.code === "nested_board")).toBe(true);
  });

  it("rejects an invalid marker without creating a board", () => {
    const issues = [
      issue({ id: "fx-bad", issueType: "epic", boardError: "unsupported marker schemaVersion" }),
      issue({ id: "fx-task", parentId: "fx-bad" }),
    ];
    const projection = projectBoards(issues);

    expect(projection.boards).toEqual([]);
    expect(projection.quarantined.map((entry) => entry.id)).toEqual(["fx-bad", "fx-task"]);
    expect(projection.diagnostics.map((entry) => entry.code)).toContain("invalid_board_marker");
  });

  it("sorts deterministically by status, priority and ID", () => {
    const issues = [
      board("fx-b1", "board-a"),
      issue({ id: "fx-z", parentId: "fx-b1", priority: 2 }),
      issue({ id: "fx-a", parentId: "fx-b1", priority: 0 }),
      issue({ id: "fx-m", parentId: "fx-b1", priority: 1, status: "in_progress" }),
    ];
    const first = projectBoards(issues);
    const shuffled = projectBoards([...issues].reverse());

    expect(first.boards[0]!.issues.map((entry) => entry.id)).toEqual(["fx-a", "fx-z", "fx-m"]);
    expect(shuffled.boards[0]!.issues.map((entry) => entry.id)).toEqual(["fx-a", "fx-z", "fx-m"]);
  });
});
