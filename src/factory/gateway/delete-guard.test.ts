import { describe, expect, it } from "vitest";

import {
  findOpenAncestor,
  openAncestorMessage,
  type DeleteAncestryRow,
} from "./delete-guard.ts";

/**
 * ticket: a closed child of an open epic left the store with `bd delete` and
 * truncated the epic. The guard proves the whole chain before any delete.
 */
function reader(rows: readonly DeleteAncestryRow[]) {
  const byId = new Map(rows.map((row) => [row.id, row]));
  return async (id: string) => byId.get(id) ?? null;
}

describe("delete ancestry guard", () => {
  it("allows a child whose whole chain is closed", async () => {
    const read = reader([
      { id: "grandparent", status: "closed" },
      { id: "parent", status: "closed", parentId: "grandparent" },
    ]);
    expect(await findOpenAncestor("parent", read)).toBeNull();
  });

  it("allows a ticket with no parent", async () => {
    expect(await findOpenAncestor(undefined, reader([]))).toBeNull();
  });

  it("blocks a child of an open epic and names it", async () => {
    const read = reader([{ id: "epic", status: "open" }]);
    expect(await findOpenAncestor("epic", read)).toEqual({ id: "epic", status: "open" });
    expect(openAncestorMessage("child", { id: "epic", status: "open" })).toBe(
      "Skipped child: parent epic is still open",
    );
  });

  it("walks past closed ancestors to the open one", async () => {
    const read = reader([
      { id: "top", status: "in_progress" },
      { id: "middle", status: "closed", parentId: "top" },
      { id: "parent", status: "closed", parentId: "middle" },
    ]);
    expect(await findOpenAncestor("parent", read)).toEqual({
      id: "top",
      status: "in_progress",
    });
  });

  it("blocks when an ancestor cannot be read", async () => {
    const read = reader([{ id: "parent", status: "closed", parentId: "missing" }]);
    expect(await findOpenAncestor("parent", read)).toEqual({ id: "missing", status: null });
    expect(openAncestorMessage("child", { id: "missing", status: null })).toBe(
      "Skipped child: parent missing is still unknown",
    );
  });

  it("blocks a cyclic chain instead of looping", async () => {
    const read = reader([
      { id: "a", status: "closed", parentId: "b" },
      { id: "b", status: "closed", parentId: "a" },
    ]);
    expect(await findOpenAncestor("a", read)).toEqual({ id: "a", status: null });
  });
});
