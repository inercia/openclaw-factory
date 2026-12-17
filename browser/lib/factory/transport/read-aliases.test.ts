import { describe, expect, it, vi } from "vitest";

import { createSnapshotTransport } from "../transport.ts";
import type { ViewerSnapshot } from "../types.ts";

const NOW = Date.parse("2026-11-24T10:00:00.000Z");

function fixture() {
  const calls: { method: string; params: unknown }[] = [];
  const row = {
    id: "a1",
    title: "Ticket a1",
    issueType: "task",
    status: "open",
    priority: 2,
    labels: [],
    assignee: "programador",
    dependencyCount: 0,
    dependentCount: 0,
    commentCount: 0,
    createdAt: "2026-11-20T10:00:00Z",
    updatedAt: "2026-11-24T09:00:00Z",
  };
  const snap: ViewerSnapshot = {
    schemaVersion: 1,
    workspaceId: "alpha",
    generation: 1,
    capturedAt: row.updatedAt,
    refreshedAt: row.updatedAt,
    health: "ok",
    boards: [{ key: "board-a", epicId: "a0", name: "Board A", columns: [{ status: "open", issues: [row] }] }],
    unfiled: [],
    diagnostics: [],
  } as ViewerSnapshot;
  const call = vi.fn(async (method: string, params?: unknown) => {
    calls.push({ method, params });
    if (method === "factory.viewer.workspaces.list") {
      return { workspaces: [{ id: "alpha" }], writes: { enabled: false } };
    }
    if (method === "factory.viewer.snapshot.read") return snap;
    if (method === "factory.viewer.delivery.requirements.bulk") {
      const issueIds = (params as { issueIds: string[] }).issueIds;
      const byIssueId: Record<string, unknown> = {};
      for (const issueId of issueIds) {
        if (issueId === "missing") continue;
        byIssueId[issueId] = {
          issueId,
          policy: "initialized",
          overrides: {},
          board: { id: "a0" },
          requirements: { verification: true, integration: true, review: false, mode: "direct_merge" },
        };
      }
      return { schemaVersion: 1, workspaceId: "alpha", policy: "initialized", byIssueId };
    }
    throw new Error(`unexpected ${method}`);
  });
  return {
    calls,
    transport: createSnapshotTransport({ call, ttlMs: 0, now: () => NOW }),
  };
}

describe("board requirement reads", () => {
  it("maps the board alias to one bulk read and reports the ids it could not answer", async () => {
    const { calls, transport } = fixture();
    const value = (await transport.request("factory.cards.deliveryRequirements.bulk", {
      ids: ["a1", "missing"],
    })) as {
      byIssueId: Record<string, unknown>;
      missing?: string[];
    };
    const bulk = calls.filter(
      (entry) => entry.method === "factory.viewer.delivery.requirements.bulk",
    );
    expect(bulk).toHaveLength(1);
    expect(bulk[0]?.params).toEqual({ workspaceId: "alpha", issueIds: ["a1", "missing"] });
    expect(value.byIssueId).toMatchObject({
      a1: {
        issueId: "a1",
        policy: "initialized",
        board: { id: "a0" },
        requirements: { integration: true },
      },
    });
    expect(value.missing).toEqual(["missing"]);
    expect(calls.some((entry) => entry.method === "factory.viewer.delivery.requirements")).toBe(false);
  });

  it("keeps the single-ticket read on its own alias", async () => {
    const { calls, transport } = fixture();
    await transport
      .request("factory.cards.deliveryRequirements", { id: "a1" })
      .catch(() => undefined);
    expect(
      calls.some((entry) => entry.method === "factory.viewer.delivery.requirements"),
    ).toBe(true);
  });
});
