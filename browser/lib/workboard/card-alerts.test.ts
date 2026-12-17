import { expect, it } from "vitest";
import {
  getCardAlerts,
  getCardSchedulingBlock,
  selectCardAlert,
  visibleCardAlerts,
  type CardAlert,
} from "./card-alerts.ts";
import { getCardSessionState } from "./session-state.ts";
import { createGatewaySession, createFactoryCard } from "./test/index-helpers.ts";
import type { FactoryCard, FactoryLifecycle } from "./types.ts";

function diagnosticAlerts(
  metadata: FactoryCard["metadata"],
  lifecycle: FactoryLifecycle,
  severity: "critical" | "warning" = "warning",
  now = 100,
) {
  const card = createFactoryCard({
    status: "blocked",
    metadata: {
      ...metadata,
      diagnostics: [
        {
          kind: "missing_proof",
          severity,
          title: "Release verification missing",
          detail: "Attach verification evidence",
          firstSeenAt: 1,
          lastSeenAt: 1,
          count: 1,
          actions: [],
        },
      ],
    },
  });
  return getCardAlerts(card, lifecycle, { parents: [], blockedParents: [] }, now);
}

it("classifies scheduler exclusions without inferring from dependency counts", () => {
  const card = createFactoryCard({
    id: "ob-2",
    agentId: "writer",
    status: "open",
    metadata: {
      tickets: {
        status: "open",
        type: "task",
        repository: "/srv/project",
        dependencyCount: 9,
        dependentCount: 0,
        commentCount: 0,
      },
    },
  });
  expect(getCardSchedulingBlock(card, {
    readyIds: ["ob-2"],
    readyExplanations: [],
  })).toBeUndefined();
  expect(getCardSchedulingBlock(card, {
    readyIds: [],
    readyExplanations: [{
      issueId: "ob-2",
      code: "blocked",
      detail: "blocked by ob-1",
      blockers: [{ id: "ob-1", title: "Prepare release" }],
    }],
  })).toEqual({
    code: "blocked",
    severity: "warning",
    title: "blocked by active dependencies",
    detail: "ob-1 — Prepare release",
    count: 1,
  });
  expect(getCardSchedulingBlock(card, {
    readyIds: [],
    readyExplanations: [{ issueId: "ob-2", code: "deferred", detail: "deferred until 2030" }],
  })).toMatchObject({ code: "deferred", detail: "deferred until 2030" });
});

it("does not turn unknown readiness or native blocked status into a scheduler blocker", () => {
  const card = createFactoryCard({ id: "ob-unknown", status: "open", agentId: "writer" });
  expect(getCardSchedulingBlock(card)).toBeUndefined();
  expect(getCardSchedulingBlock({ ...card, status: "blocked" }, {
    readyIds: [],
    readyExplanations: [{ issueId: card.id, code: "blocked", detail: "blocked by x" }],
  })).toBeUndefined();
});

it("uses scheduler policy reasons when readiness is readable", () => {
  const card = createFactoryCard({
    id: "ob-manual",
    agentId: "writer",
    status: "open",
    metadata: {
      tickets: {
        status: "open",
        type: "task",
        repository: "/srv/project",
        manualOnly: true,
        dependencyCount: 0,
        dependentCount: 0,
        commentCount: 0,
      },
    },
  });
  expect(getCardSchedulingBlock(card, { readyIds: [card.id] })).toMatchObject({
    code: "policy",
    severity: "info",
    title: "marked manual-only",
  });
});

it("uses the native session terminal outcome", () => {
  const session = createGatewaySession({ status: "timeout", updatedAt: 100 });
  expect(getCardSessionState({ state: "failed", session })).toBe("timed_out");
});

it.each([undefined, "running"] as const)("keeps alerts with a nonmatching %s badge", (state) => {
  const alert: CardAlert = {
    kind: "session",
    title: "failed",
    severity: "warning",
    timestamp: 100,
    repeatsSessionState: "failed",
  };
  expect(visibleCardAlerts([alert], state)).toEqual([alert]);
});

it("preserves a real failure reason even when its text equals the state label", () => {
  const alerts = diagnosticAlerts(
    { workerProtocol: { state: "violated", detail: "failed", updatedAt: 100 } },
    { state: "failed", session: null },
    "critical",
  );
  const visible = visibleCardAlerts(alerts, "failed");
  expect(visible.map((alert) => alert.title)).toEqual(["Release verification missing", "failed"]);
  expect(selectCardAlert(visible)?.severity).toBe("critical");
});

it("moves the repeated stale age to session presentation without hiding independent diagnostics", () => {
  const alerts = diagnosticAlerts(
    {
      stale: { detectedAt: 5_700_000, lastSessionUpdatedAt: 0, reason: "No recent activity" },
    },
    { state: "stale", session: createGatewaySession({ updatedAt: 0 }) },
    "warning",
    5_760_000,
  );
  expect(alerts.find((alert) => alert.kind === "stale")).toMatchObject({
    ageMs: 5_760_000,
    repeatsSessionState: "stale",
  });
  expect(visibleCardAlerts(alerts, "stale").map((alert) => alert.title)).toEqual([
    "Release verification missing",
  ]);
});

it("classifies permanent scheduler configuration problems", () => {
  const card = createFactoryCard({
    agentId: "writer",
    metadata: {
      tickets: {
        status: "open",
        type: "task",
        worktreeMode: "managed",
        dependencyCount: 0,
        dependentCount: 0,
        commentCount: 0,
      },
    },
  });
  expect(getCardSchedulingBlock(card, { knownAgentIds: ["writer"] })).toMatchObject({
    severity: "warning",
    title: "repository missing",
  });

  const direct = {
    ...card,
    metadata: { tickets: { ...card.metadata?.tickets!, worktreeMode: "none" as const } },
  };
  expect(getCardSchedulingBlock(direct)).toMatchObject({
    severity: "warning",
    title: "repository missing",
  });
});

it("allows valid no-checkout cards regardless of managed worktree policy", () => {
  const noCheckout = createFactoryCard({
    agentId: "writer",
    metadata: {
      tickets: {
        status: "open",
        type: "task",
        integrationChoice: "none",
        workdir: "/srv/operations",
        dependencyCount: 0,
        dependentCount: 0,
        commentCount: 0,
      },
      delivery: { status: "absent" },
    },
  });
  expect(getCardSchedulingBlock(noCheckout, {
    knownAgentIds: ["writer"],
    worktreePolicy: "required",
    readyIds: [noCheckout.id],
  })).toBeUndefined();
});

it("shows precise invalid no-checkout rejection reasons", () => {
  const base = createFactoryCard({
    agentId: "writer",
    metadata: {
      tickets: {
        status: "open",
        type: "task",
        integrationChoice: "none",
        dependencyCount: 0,
        dependentCount: 0,
        commentCount: 0,
      },
    },
  });
  const legacy = {
    ...base,
    metadata: {
      ...base.metadata,
      tickets: { ...base.metadata?.tickets!, worktree: "/srv/stale" },
    },
  };
  expect(getCardSchedulingBlock(legacy)).toMatchObject({
    title: "legacy checkout metadata",
  });
});

it("shows assignment failures as warnings and manual-only as information", () => {
  const base = createFactoryCard({
    metadata: {
      tickets: {
        status: "open",
        type: "task",
        repository: "/srv/project",
        dependencyCount: 0,
        dependentCount: 0,
        commentCount: 0,
      },
    },
  });
  const alerts = (card: FactoryCard) => getCardSchedulingBlock(card, {
    knownAgentIds: ["writer"],
  });

  expect(alerts(base)).toMatchObject({ severity: "warning", title: "unassigned" });
  expect(alerts({ ...base, agentId: "run-actor" })).toMatchObject({
    severity: "warning", title: "assignee is not a Gateway agent",
  });
  expect(alerts({
    ...base,
    agentId: "writer",
    metadata: { tickets: { ...base.metadata?.tickets!, manualOnly: true } },
  })).toMatchObject({ severity: "info", title: "marked manual-only" });
});

it("shows a parked missing-owner reservation with inventory and repair guidance", () => {
  const card = createFactoryCard({
    id: "ob-parked",
    agentId: "writer",
    metadata: {
      tickets: {
        status: "open",
        type: "task",
        repository: "/srv/project",
        dependencyCount: 0,
        dependentCount: 0,
        commentCount: 0,
      },
    },
  });
  const command = "openclaw worktrees retire-snapshot snapshot-id --expected-ref ref";
  const block = getCardSchedulingBlock(card, {
    knownAgentIds: ["writer"],
    parked: [{
        ticketId: "ob-parked",
        worktreeName: "ob-parked",
        ownerKind: "session",
        ownerId: "agent:gone:session",
        reason: "stale reservation",
        parkedAt: "2026-11-25T00:00:00.000Z",
        repair: { redundant: true, reason: "safe", command },
    }],
  });
  expect(block).toMatchObject({
    severity: "warning",
    title: "managed worktree reservation is parked",
    detail: expect.stringContaining("openclaw worktrees list --json"),
  });
  expect(block?.detail).toContain(command);
});

it.each(["closed", "in_progress", "in_review", "ready_to_integrate"])(
  "does not warn for %s cards",
  (status) => {
    const card = createFactoryCard({
      status: status as FactoryCard["status"],
      metadata: {
        tickets: {
          status,
          type: "task",
          worktreeMode: "managed",
          dependencyCount: 0,
          dependentCount: 0,
          commentCount: 0,
        },
      },
    });
    expect(getCardSchedulingBlock(card)).toBeUndefined();
  },
);
