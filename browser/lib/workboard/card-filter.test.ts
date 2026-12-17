import { describe, expect, it } from "vitest";
import { filterFactoryCards } from "./card-filter.ts";
import { FACTORY_RECENT_DONE_WINDOW_MS } from "./card-filter.ts";
import { createFactoryCard, createGatewaySession } from "./test/index-helpers.ts";
import type { FactoryCard } from "./types.ts";

const now = Date.UTC(2026, 11, 16);

function card(id: string, overrides: Partial<FactoryCard> = {}): FactoryCard {
  return createFactoryCard({
    id,
    title: id,
    updatedAt: now,
    ...overrides,
    metadata: {
      ...overrides.metadata,
      tickets: {
        status: overrides.metadata?.tickets?.status ?? overrides.status ?? "open",
        type: overrides.metadata?.tickets?.type ?? "task",
        boardId: "board-a",
        dependencyCount: 0,
        dependentCount: 0,
        commentCount: 0,
        ...overrides.metadata?.tickets,
      },
    },
  });
}

function filter(cards: readonly FactoryCard[], patch: Record<string, unknown> = {}) {
  return filterFactoryCards({
    cards,
    boardFilter: "board-a",
    defaultAgentId: "default-agent",
    scopeAgentId: null,
    agentFilter: "all",
    showAgentFilter: true,
    showArchived: false,
    query: "",
    statusFilter: new Set(),
    priorityFilter: new Set(),
    attentionFilter: new Set(),
    donePeriod: "all",
    sessions: [createGatewaySession()],
    knownAgentIds: ["default-agent", "other-agent"],
    now,
    ...patch,
  });
}

describe("canonical Factory card filtering", () => {
  it("applies board and agent scope before presentation", () => {
    const cards = [
      card("kept", {
        agentId: "other-agent",
        metadata: { tickets: { status: "open", type: "task", boardId: "board-a", dependencyCount: 0, dependentCount: 0, commentCount: 0 } },
      }),
      card("other-board", {
        agentId: "other-agent",
        metadata: { tickets: { status: "open", type: "task", boardId: "board-b", dependencyCount: 0, dependentCount: 0, commentCount: 0 } },
      }),
      card("other-agent", {
        agentId: "default-agent",
        metadata: { tickets: { status: "open", type: "task", boardId: "board-a", dependencyCount: 0, dependentCount: 0, commentCount: 0 } },
      }),
    ];
    expect(filter(cards, { agentFilter: "other-agent" }).map((entry) => entry.id)).toEqual([
      "kept",
    ]);
    expect(filter(cards, { scopeAgentId: "default-agent" }).map((entry) => entry.id)).toEqual([
      "other-agent",
    ]);
  });

  it("applies query, status and priority criteria independently", () => {
    const cards = [
      card("match", { title: "Needle", status: "open", priority: "high" }),
      card("wrong-status", { title: "Needle", status: "blocked", priority: "high" }),
      card("wrong-priority", { title: "Needle", status: "open", priority: "low" }),
      card("wrong-query", { title: "Haystack", status: "open", priority: "high" }),
    ];
    expect(
      filter(cards, {
        query: "needle",
        statusFilter: new Set(["open"]),
        priorityFilter: new Set(["high"]),
      }).map((entry) => entry.id),
    ).toEqual(["match"]);
  });

  it("applies attention, archived state and completion window", () => {
    const cards = [
      card("active", { status: "in_progress" }),
      card("missing-proof", { status: "closed", completedAt: now }),
      card("archived", { metadata: { archivedAt: now } }),
      card("old-complete", {
        status: "closed",
        completedAt: now - FACTORY_RECENT_DONE_WINDOW_MS - 1,
      }),
    ];
    expect(
      filter(cards, {
        attentionFilter: new Set(["missingProof"]),
        donePeriod: "week",
      }).map((entry) => entry.id),
    ).toEqual(["missing-proof"]);
    expect(filter(cards, { showArchived: true }).map((entry) => entry.id)).toEqual([
      "active",
      "missing-proof",
      "archived",
      "old-complete",
    ]);
    expect(filter(cards, { donePeriod: "week" }).map((entry) => entry.id)).toEqual([
      "active",
      "missing-proof",
    ]);
  });
});
