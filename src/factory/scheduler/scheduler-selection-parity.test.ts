import { describe, expect, it } from "vitest";

import { runTicketDrivenPass, type PassCard } from "../../shared/scheduler-pass.ts";
import { planSchedulerSelection } from "./scheduler-selection.ts";

const cards: PassCard[] = [
  {
    id: "spike-a", title: "Spike A", status: "open", agentId: "writer",
    priorityValue: 2, createdAt: 1_000, integrationOverride: "none", hasCodeEvidence: false,
  },
  {
    id: "spike-b", title: "Spike B", status: "open", agentId: "writer",
    priorityValue: 2, createdAt: 2_000, integrationOverride: "none", hasCodeEvidence: false,
  },
  {
    id: "managed", title: "Managed", status: "open", agentId: "writer",
    priorityValue: 2, createdAt: 3_000, repository: "/repo", worktreeMode: "managed",
    hasCodeEvidence: false,
  },
];

const readyIds = cards.map((card) => card.id);

describe("scheduler selection parity", () => {
  it("returns the same browser-pass and backend-selection choices", async () => {
    const backend = planSchedulerSelection({
      workspaceId: "alpha",
      token: "backend",
      scope: { boardFilter: "__all__", allBoards: true },
      cards,
      links: new Map(),
      readiness: { readyIds },
      tracked: new Map(),
      reservations: new Map(),
      parked: new Map(),
      capacity: 3,
      noCheckoutMaxConcurrent: 1,
      knownAgentIds: ["writer"],
      worktreeMode: "off",
      now: 10_000,
    });
    const browserPass = await runTicketDrivenPass({
      client: {
        request: async (method) => method === "factory.write.ticket.phaseDispatch"
          ? { state: "accepted", sessionKey: `agent:${method}` }
          : { ok: true },
      },
      workspaceId: "alpha",
      capacity: 3,
      noCheckoutMaxConcurrent: 1,
      boardFilter: "__all__",
      cards,
      tracked: new Map(),
      reservations: new Map(),
      token: "browser",
      now: 10_000,
      readyIds,
      knownAgentIds: ["writer"],
      archive: { policy: { enabled: false, idleMs: 0 } },
    });

    expect(backend.pending).toEqual(["spike-a", "managed"]);
    expect(browserPass.launched.map((entry) => entry.id)).toEqual(backend.pending);
  });

  it("keeps a quiet retained primary in both selection projections", async () => {
    const retained = "agent:writer:factory:managed";
    const links = new Map([["alpha\u0000managed", {
      key: retained,
      sessionId: "sid-managed",
      status: "done",
      hasActiveRun: false,
      link: {
        schemaVersion: 1 as const,
        workspaceId: "alpha",
        ticketId: "managed",
        launchSource: "manual" as const,
        startedAt: new Date(1_000).toISOString(),
      },
    }]]);
    const backend = planSchedulerSelection({
      workspaceId: "alpha",
      token: "backend",
      scope: { boardFilter: "__all__", allBoards: true },
      cards: [cards[2]!],
      links,
      readiness: { readyIds: ["managed"] },
      tracked: new Map(),
      reservations: new Map(),
      parked: new Map(),
      capacity: 1,
      knownAgentIds: ["writer"],
      worktreeMode: "off",
      now: 10_000,
    });
    const browserPass = await runTicketDrivenPass({
      client: { request: async () => ({ ok: true }) },
      workspaceId: "alpha",
      capacity: 1,
      boardFilter: "__all__",
      cards: [cards[2]!],
      tracked: new Map(),
      reservations: new Map(),
      token: "browser",
      now: 10_000,
      readyIds: ["managed"],
      knownAgentIds: ["writer"],
      links,
      dispatchPhase: async () => ({
        state: "accepted",
        sessionKey: retained,
        resolution: "resumed",
      }),
      archive: { policy: { enabled: false, idleMs: 0 } },
    });

    expect(backend.pending).toEqual(["managed"]);
    expect(browserPass.launched).toEqual([expect.objectContaining({ id: "managed", resolution: "resumed" })]);
  });
});
