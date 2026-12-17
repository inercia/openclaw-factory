import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import {
  FACTORY_CONTRACT_SCHEMA_VERSION,
  FACTORY_STATUSES,
  FACTORY_WORK_ISSUE_TYPES,
} from "../../shared/contracts.ts";

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), "..", "fixtures", "bd-1.3.4");

const readJson = (name: string): unknown =>
  JSON.parse(readFileSync(join(FIXTURES, name), "utf8")) as unknown;

const asRecords = (name: string): Record<string, unknown>[] =>
  readJson(name) as Record<string, unknown>[];

const asObject = (name: string): Record<string, unknown> =>
  readJson(name) as Record<string, unknown>;

describe("pinned bd read fixtures", () => {
  it("ships every documented payload", () => {
    expect(readdirSync(FIXTURES).sort()).toEqual([
      "README.md",
      "blocked.json",
      "closed-p4.json",
      "context.json",
      "error-not-found.json",
      "hierarchy-list.json",
      "list.json",
      "move-after-list.json",
      "ready.json",
      "show-child.json",
      "show-epic.json",
      "version.txt",
      "where.json",
    ]);
  });

  it("keeps list records with parent and blocks edges", () => {
    const rows = asRecords("list.json");
    expect(rows.map((row) => row.id)).toEqual(["fx-b1", "fx-b1.1", "fx-b1.2"]);

    const child = rows[1]!;
    expect(child.parent).toBe("fx-b1");
    const edges = child.dependencies as Record<string, unknown>[];
    expect(edges[0]).toMatchObject({ issue_id: "fx-b1.1", depends_on_id: "fx-b1", type: "parent-child" });
    expect(edges[0]!.metadata).toBe("{}");

    const blocked = rows[2]!;
    const types = (blocked.dependencies as Record<string, unknown>[]).map((edge) => edge.type);
    expect(types).toEqual(["blocks", "parent-child"]);
    expect(blocked.dependency_count).toBe(1);
  });

  it("distinguishes enriched show dependencies from list edges", () => {
    const [child] = asRecords("show-child.json");
    const [parent] = (child!.dependencies as Record<string, unknown>[]);
    expect(parent).toMatchObject({ id: "fx-b1", dependency_type: "parent-child" });
    expect(parent).toHaveProperty("title");
    expect(child).toMatchObject({
      id: "fx-b1.1",
      parent: "fx-b1",
      status: "in_progress",
      assignee: "fixture-agent",
      notes: "Sanitized fixture notes.",
    });
    expect(child).toHaveProperty("revision");
  });

  it("decodes the board marker only from object metadata", () => {
    const [epic] = asRecords("show-epic.json");
    const marker = epic!.metadata as Record<string, Record<string, unknown>>;
    expect(marker.openclawFactory).toMatchObject({
      kind: "board",
      board: { key: "example-board", icon: "kanban" },
      schemaVersion: 1,
    });
  });

  it("exposes ready rows without parent or dependencies", () => {
    const [row] = asRecords("ready.json");
    expect(row).toMatchObject({ id: "fx-b1.1", metadata: expect.any(Object) });
    expect(row).not.toHaveProperty("parent");
    expect(row).not.toHaveProperty("dependencies");
  });

  it("exposes blocked rows through blocked_by ids", () => {
    const [row] = asRecords("blocked.json");
    expect(row.blocked_by).toEqual(["fx-b1.1"]);
    expect(row.blocked_by_count).toBe(1);
    expect(row).not.toHaveProperty("dependencies");
  });

  it("keeps captured closed-only fields on closed rows", () => {
    const [row] = asRecords("closed-p4.json");
    expect(row).toMatchObject({
      status: "closed",
      priority: 4,
      closed_at: "2026-01-01T00:00:00Z",
      close_reason: expect.any(String),
      assignee: "fixture-agent",
      parent: "fx-b1",
    });
    expect(row).toHaveProperty("dependencies");
  });

  it("omits closed-only fields on open rows", () => {
    const [row] = asRecords("list.json");
    expect(row).not.toHaveProperty("closed_at");
    expect(row).not.toHaveProperty("close_reason");
  });

  it("carries a grandchild and the stale-label move case", () => {
    const before = asRecords("hierarchy-list.json");
    expect(before.map((row) => row.id)).toEqual(["fx-b1", "fx-b1.1", "fx-b1.1.1", "fx-b2"]);
    expect(before.some((row) => row.parent === "fx-b1.1")).toBe(true);

    const after = asRecords("move-after-list.json");
    const moved = after.find((row) => row.id === "fx-b1.1")!;
    expect(moved.parent).toBe("fx-b2");
    expect(moved.labels).toEqual(["example:label"]);
  });

  it("parses provenance envelopes as versioned JSON", () => {
    expect(readFileSync(join(FIXTURES, "version.txt"), "utf8")).toMatch(/^bd version \d+\.\d+\.\d+ \(/);

    const where = asObject("where.json");
    expect(where.schema_version).toBe(1);
    expect(typeof where.path).toBe("string");

    const context = asObject("context.json");
    expect(context).toMatchObject({ bd_version: "1.3.4", dolt_mode: "server", is_redirected: false });

    const error = asObject("error-not-found.json");
    expect(error.schema_version).toBe(1);
    expect(typeof error.error).toBe("string");
  });

  it("matches the status and type vocabulary used by the DTOs", () => {
    const [epic] = asRecords("show-epic.json");
    expect(FACTORY_STATUSES).toContain("in_progress");
    expect(FACTORY_STATUSES).toContain("in_review");
    expect(FACTORY_STATUSES).toContain("ready_to_integrate");
    expect(FACTORY_STATUSES).toHaveLength(9);
    expect(FACTORY_WORK_ISSUE_TYPES).toContain(epic!.issue_type);
    expect(FACTORY_WORK_ISSUE_TYPES).not.toContain("message");
    expect(FACTORY_CONTRACT_SCHEMA_VERSION).toBe(1);
  });

  it("stores no original identifiers, paths or board keys", () => {
    const markers = ["openclaw-factory", "inercia", "/home/", "openclaw:board", "followup-", "ob-3i5"];
    for (const name of readdirSync(FIXTURES)) {
      const text = readFileSync(join(FIXTURES, name), "utf8");
      for (const marker of markers) {
        expect(text, `${name} leaks ${marker}`).not.toContain(marker);
      }
    }
  });
});
