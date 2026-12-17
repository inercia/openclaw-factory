import { vi } from "vitest";

import type { ViewerRow, ViewerSnapshot } from "../types.ts";

export function row(id: string, overrides: Partial<ViewerRow> = {}): ViewerRow {
  return {
    id,
    title: `Ticket ${id}`,
    issueType: "task",
    status: "open",
    priority: 2,
    labels: [],
    dependencyCount: 0,
    dependentCount: 0,
    commentCount: 0,
    createdAt: "2026-11-16T10:00:00Z",
    updatedAt: "2026-11-17T10:00:00Z",
    ...overrides,
  };
}

export function snapshot(generation = 1): ViewerSnapshot {
  return {
    schemaVersion: 1,
    workspaceId: "alpha",
    generation,
    capturedAt: "2026-11-17T10:00:00Z",
    refreshedAt: "2026-11-17T10:00:00Z",
    health: "ok",
    boards: [
      {
        key: "board-a",
        epicId: "a0",
        name: "Board A",
        columns: [{ status: "open", issues: [row("a1")] }],
      },
    ],
    unfiled: [],
    diagnostics: [],
  };
}

export function harness() {
  let generation = 1;
  const calls: string[] = [];
  const call = vi.fn(async (method: string) => {
    calls.push(method);
    if (method === "factory.viewer.workspaces.list") {
      return { schemaVersion: 1, workspaces: [{ id: "alpha", name: "Alpha store" }] };
    }
    if (method === "factory.viewer.snapshot.read") {
      return snapshot(generation);
    }
    if (method === "factory.viewer.snapshot.refresh") {
      return { schemaVersion: 1, workspaceId: "alpha", generation };
    }
    throw new Error(`unexpected ${method}`);
  });
  return { call, calls, bump: () => (generation += 1) };
}

export function sessionListing(
  key?: string,
  archived = false,
  extra: Record<string, unknown> = {},
) {
  return { sessions: key ? [{ key, archived, sessionId: `id-${key}`, label: "a1 · Ticket a1", ...extra, pluginExtensions: [{ pluginId: "factory", namespace: "ticket",
    value: { schemaVersion: 1, workspaceId: "alpha", ticketId: "a1", launchSource: "manual", startedAt: "" } }] }] : [] };
}
