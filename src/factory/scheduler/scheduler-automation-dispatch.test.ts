import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import {
  AUTOMATION_TOKEN,
  cardsFromSnapshot,
  readDispatcherState,
  runAutomationDispatch,
} from "./scheduler-automation-dispatch.ts";

function workspace() {
  return mkdtempSync(join(tmpdir(), "factory-automation-"));
}

function snapshot(rows: readonly Record<string, unknown>[], readyIds?: readonly string[]) {
  return {
    boards: [{ key: "board-a", columns: [{ issues: rows }] }],
    unfiled: [],
    ...(readyIds ? { readyIds } : {}),
  };
}

function status(state: string, pending: number) {
  return {
    scheduler: {
      state,
      pending,
      capacity: 2,
      workspaceId: "openclaw-factory",
      boardFilter: "__all__",
    },
  };
}

function dispatcher(params: {
  readonly status: unknown;
  readonly cards: readonly Record<string, unknown>[];
  readonly launched?: boolean;
  readonly worktree?: "auto" | "required";
}) {
  const calls: string[] = [];
  const creates: unknown[] = [];
  const request = async (method: string, requestParams?: unknown) => {
    calls.push(method);
    if (method === "factory.scheduler.status") return params.status;
    if (method === "factory.viewer.workspaces.list") {
      return {
        workspaces: [],
        ...(params.worktree
          ? { sessions: { worktree: { mode: params.worktree, baseRef: "main", name: "ticket" } } }
          : {}),
      };
    }
    if (method === "factory.viewer.snapshot.read") return snapshot(params.cards, params.cards.map((row) => String(row.id)));
    if (method === "sessions.list") return { sessions: [], hasMore: false };
    if (method === "factory.viewer.worktrees.source") return { cwd: "/srv/project" };
    if (method === "sessions.create") {
      creates.push(requestParams);
      return { sessionKey: "agent:main:dashboard:fixture" };
    }
    if (method === "factory.write.ticket.phaseDispatch") {
      creates.push(requestParams);
      return { state: "accepted", sessionKey: "agent:main:dashboard:fixture" };
    }
    if (method === "sessions.get") return { messages: [] };
    return { ok: true };
  };
  return { calls, creates, request };
}

function linkedSession(sessionKey: string, run: { active?: boolean; status?: string } = {}) {
  return {
    key: sessionKey,
    sessionId: "session-fixture",
    archived: false,
    ...(run.active !== undefined ? { hasActiveRun: run.active } : {}),
    ...(run.status ? { status: run.status } : {}),
    pluginExtensions: [{
      pluginId: "factory",
      namespace: "ticket",
      value: {
        schemaVersion: 1,
        workspaceId: "openclaw-factory",
        ticketId: "ob-fixture",
        launchSource: "scheduler",
        schedulerToken: AUTOMATION_TOKEN,
        startedAt: "2026-11-20T00:00:00.000Z",
      },
    }],
  };
}

function deferredAutomationFixture(options: {
  readonly run?: { active?: boolean; status?: string };
  readonly title?: string;
  readonly status?: string;
}) {
  const sessionKey = "agent:main:factory:fixture";
  const prompt = "old scheduler prompt";
  const promptHash = createHash("sha256").update(prompt, "utf8").digest("hex");
  const stateFile = join(workspace(), "state.json");
  writeFileSync(stateFile, JSON.stringify({
    version: 1,
    token: AUTOMATION_TOKEN,
    tracked: [{ id: "ob-fixture", token: AUTOMATION_TOKEN, status: "in_progress", sessionKey }],
    reservations: [],
    pendingLaunches: [{
      id: `openclaw-factory:ob-fixture:${sessionKey}`,
      workspaceId: "openclaw-factory",
      ticketId: "ob-fixture",
      title: "Old title",
      sessionKey,
      agentId: "main",
      schedulerToken: AUTOMATION_TOKEN,
      promptHash,
      message: prompt,
    }],
    updatedAt: "2026-11-20T00:00:00.000Z",
  }));
  const sends: unknown[] = [];
  const request = async (method: string, params?: Record<string, unknown>) => {
    if (method === "factory.scheduler.status") return status("playing", 0);
    if (method === "factory.viewer.snapshot.read") return snapshot([{
      id: "ob-fixture",
      title: options.title ?? "Fixture",
      status: options.status ?? "in_progress",
      assignee: "main",
      createdAt: "2026-11-20T00:00:00.000Z",
      schedulerToken: AUTOMATION_TOKEN,
      repository: "/srv/project",
      worktreeMode: "managed",
    }], ["ob-fixture"]);
    if (method === "factory.viewer.workspaces.list") return {};
    if (method === "sessions.list") return { sessions: [linkedSession(sessionKey, options.run)], hasMore: false };
    if (method === "sessions.get") return { messages: [] };
    if (method === "chat.send") sends.push(params);
    return { ok: true };
  };
  return { stateFile, request, sends, sessionKey };
}

describe("automation snapshot projection", () => {
  it("preserves the authoritative store identity and counts", () => {
    const decoded = cardsFromSnapshot({
      workspaceId: "openclaw-factory",
      projectId: "project-1",
      storeSchemaVersion: 1,
      doltMode: "server",
      generation: 7,
      capturedAt: "2026-12-14T12:00:00.000Z",
      refreshedAt: "2026-12-14T12:00:01.000Z",
      source: "live",
      health: "ok",
      counts: { open: 2, inProgress: 1 },
      boards: [],
      unfiled: [],
    });
    expect(decoded.snapshot).toEqual({
      workspaceId: "openclaw-factory",
      projectId: "project-1",
      schemaVersion: 1,
      doltMode: "server",
      generation: 7,
      capturedAt: "2026-12-14T12:00:00.000Z",
      refreshedAt: "2026-12-14T12:00:01.000Z",
      source: "live",
      health: "ok",
      counts: { open: 2, inProgress: 1 },
    });
  });
});

describe("runAutomationDispatch", () => {
  it.each([
    ["running", { active: true }],
    ["queued", { active: false, status: "queued" }],
    ["unobservable", {}],
  ] as const)("does not queue or send a deferred prompt while session state is %s", async (_name, run) => {
    const fixture = deferredAutomationFixture({ run });
    const first = await runAutomationDispatch({
      request: fixture.request,
      workspaceId: "openclaw-factory",
      stateFile: fixture.stateFile,
      deliverPrompts: true,
    });
    const second = await runAutomationDispatch({
      request: fixture.request,
      workspaceId: "openclaw-factory",
      stateFile: fixture.stateFile,
      deliverPrompts: true,
    });
    expect(first.prompts).toBeUndefined();
    expect(second.prompts).toBeUndefined();
    expect(fixture.sends).toEqual([]);
    expect(JSON.parse(readFileSync(fixture.stateFile, "utf8")).pendingLaunches).toBeUndefined();
  });

  it("does not replay a retained prompt when an active session becomes idle", async () => {
    const fixture = deferredAutomationFixture({ run: { active: true } });
    await runAutomationDispatch({
      request: fixture.request,
      workspaceId: "openclaw-factory",
      stateFile: fixture.stateFile,
      deliverPrompts: true,
    });
    const activeState = JSON.parse(readFileSync(fixture.stateFile, "utf8"));
    expect(activeState.pendingLaunches).toBeUndefined();

    const sends: unknown[] = [];
    const idle = await runAutomationDispatch({
      request: async (method, params) => {
        if (method === "sessions.list") {
          return { sessions: [linkedSession(fixture.sessionKey, { active: false })], hasMore: false };
        }
        if (method === "chat.send") sends.push(params);
        return fixture.request(method, params);
      },
      workspaceId: "openclaw-factory",
      stateFile: fixture.stateFile,
      deliverPrompts: true,
    });
    expect(idle.state).toBe("ok");
    expect(sends).toHaveLength(0);
  });

  it("discards stale deferred text instead of rebuilding a scheduler-side prompt", async () => {
    const fixture = deferredAutomationFixture({ run: { active: false }, title: "Renamed ticket" });
    await runAutomationDispatch({
      request: fixture.request,
      workspaceId: "openclaw-factory",
      stateFile: fixture.stateFile,
      deliverPrompts: true,
    });
    expect(fixture.sends).toHaveLength(0);
  });

  it("discards a deferred prompt when the ticket has left the launch episode", async () => {
    const fixture = deferredAutomationFixture({ run: { active: false }, status: "closed" });
    await runAutomationDispatch({
      request: fixture.request,
      workspaceId: "openclaw-factory",
      stateFile: fixture.stateFile,
      deliverPrompts: true,
    });
    expect(fixture.sends).toEqual([]);
    expect(JSON.parse(readFileSync(fixture.stateFile, "utf8")).pendingLaunches).toBeUndefined();
  });

  it.each(["claim", "dispatch", "confirmation"])(
    "isolates a first-ticket %s failure without losing the second ticket",
    async (phase) => {
      const stateFile = join(workspace(), "state.json");
      const rows = ["first", "second"].map((id) => ({
        id, title: id, assignee: "main", status: "open", repository: "/srv/project", worktreeMode: "managed",
      }));
      const sessions = new Map<string, string>();
      const history = new Map<string, string>();
      const receipts = new Set<string>();
      const sends = new Map<string, number>();
      const request = async (method: string, params: Record<string, unknown> = {}) => {
        const key = String(params.key ?? params.sessionKey ?? "");
        const first = key.endsWith(":first");
        const fail = () => { throw new Error(`fixture rejected the first ticket at ${phase}`); };
        if (method === "factory.scheduler.status") return status("playing", 2);
        if (method === "factory.viewer.snapshot.read") return snapshot(rows, ["first", "second"]);
        if (method === "factory.viewer.workspaces.list") return {};
        if (method === "sessions.list") return { sessions: [], hasMore: false };
        if (method === "factory.write.issue.scheduler" && phase === "claim" && params.issueId === "first" && params.token) fail();
        if (method === "factory.viewer.worktrees.source") return { cwd: "/srv/project" };
        if (method === "factory.viewer.worktrees.preflight") {
          if (phase === "prepare" && JSON.stringify(params).includes("first")) fail();
          return { ok: true };
        }
        if (method === "factory.write.ticket.phaseDispatch") {
          const id = String(params.ticketId);
          const sessionKey = sessions.get(id) ?? `agent:main:${id}`;
          sessions.set(id, sessionKey);
          if (id === "first" && phase === "dispatch") fail();
          return { state: "accepted", sessionKey };
        }
        if (method === "sessions.get") {
          if (first && phase === "history") fail();
          return { messages: history.has(key) ? [{ content: history.get(key) }] : [] };
        }
        if (method === "chat.send") {
          sends.set(key, (sends.get(key) ?? 0) + 1);
          history.set(key, String(params.message));
          if (first && phase === "send") fail();
        }
        if (method === "factory.scheduler.launch.confirm") {
          receipts.add(String(params.ticketId));
          if (first && phase === "confirmation") fail();
        }
        return { ok: true };
      };
      const input = { request, stateFile, workspaceId: "openclaw-factory", deliverPrompts: true };
      const firstPass = await runAutomationDispatch(input);
      expect(firstPass.state).toBe("ok");
      expect(firstPass.launched).toContain("second");
      expect(receipts.has("second")).toBe(true);
      const diagnostic = [...(firstPass.failed ?? []), ...(firstPass.promptErrors ?? [])];
      expect(diagnostic).toContainEqual(expect.objectContaining({ reason: expect.stringContaining(phase) }));
      for (let pass = 0; pass < 3; pass += 1) {
        expect((await runAutomationDispatch(input)).state).toBe("ok");
      }
      expect(sends.get("agent:main:second") ?? 0).toBe(0);
      expect(sends.get("agent:main:first") ?? 0).toBe(0);
    },
  );

  it("reports an isolation skip and launches the other eligible ticket", async () => {
    const cards = [
      { id: "shared", title: "Shared", assignee: "main", status: "open", repository: "/srv/project" },
      { id: "isolated", title: "Isolated", assignee: "main", status: "open", repository: "/srv/project", worktreeMode: "managed" },
    ];
    const fake = dispatcher({ status: status("playing", 2), cards });
    const result = await runAutomationDispatch({
      request: fake.request,
      workspaceId: "openclaw-factory",
      stateFile: join(workspace(), "state.json"),
      deliverPrompts: true,
    });
    expect(result).toMatchObject({
      state: "ok",
      launched: ["isolated"],
      skipped: [{ id: "shared", reason: expect.stringMatching(/eligibility:.*isolated checkout/) }],
    });
  });

  it.each([undefined, 1])("dispatches with the captured dashboard capacity (%s)", async (override) => {
    const fake = dispatcher({
      status: status("playing", 2),
      cards: [{ id: "shared", title: "Shared", assignee: "main", status: "open", repository: "/srv/project" }],
    });
    const result = await runAutomationDispatch({
      request: (method, params) => method === "factory.viewer.workspaces.list"
        ? Promise.resolve({
            scheduler: { capacity: 2 },
            workspaces: [
              { id: "other", dashboard: { schedulerCapacity: 1 } },
              { id: "openclaw-factory", dashboard: { schedulerCapacity: override } },
            ],
          })
        : fake.request(method, params),
      workspaceId: "openclaw-factory",
      stateFile: join(workspace(), "state.json"),
      deliverPrompts: true,
    });
    expect(result.launched).toEqual([]);
    expect(fake.creates).toHaveLength(0);
  });

  it("reports unavailable readiness as a shared pass error", async () => {
    const fake = dispatcher({ status: status("playing", 1), cards: [] });
    const result = await runAutomationDispatch({
      request: (method, params) => method === "factory.viewer.snapshot.read"
        ? Promise.resolve({ readyError: "store disconnected" })
        : fake.request(method, params),
      workspaceId: "openclaw-factory",
      stateFile: join(workspace(), "state.json"),
      deliverPrompts: true,
    });
    expect(result).toMatchObject({ state: "error", reason: "readiness unavailable: store disconnected" });
    expect(fake.creates).toHaveLength(0);
  });

  it("does nothing while the operator has the scheduler paused", async () => {
    const fake = dispatcher({ status: status("paused", 0), cards: [] });
    const dir = workspace();
    const result = await runAutomationDispatch({
      request: fake.request,
      workspaceId: "openclaw-factory",
      stateFile: join(dir, "state.json"),
    });
    expect(result).toMatchObject({ state: "skipped" });
    expect(fake.calls).toEqual(["factory.scheduler.status"]);
  });

  it.each([undefined, false])("honors the dashboard archive switch while paused (%s)", async (enabled) => {
    const dir = workspace();
    const stateFile = join(dir, "state.json");
    writeFileSync(stateFile, JSON.stringify({
      version: 1,
      token: AUTOMATION_TOKEN,
      tracked: [],
      reservations: [],
      pendingArchives: [{
        ticketId: "ob-gone",
        token: AUTOMATION_TOKEN,
        sessionKey: "agent:main:missing",
        since: 1,
        because: "reopened",
      }],
      updatedAt: "2026-11-20T00:00:00.000Z",
    }));
    const calls: string[] = [];
    const request = async (method: string) => {
      calls.push(method);
      if (method === "factory.viewer.workspaces.list") {
        return { workspaces: [{ id: "openclaw-factory", dashboard: {
          sessions: { archiveOnDeparture: enabled },
          sources: { "sessions.archiveOnDeparture": enabled === undefined ? "default" : "store" },
        } }] };
      }
      if (method === "factory.scheduler.status") return status("paused", 0);
      if (method === "factory.viewer.snapshot.read") return snapshot([]);
      if (method === "sessions.list") return { sessions: [], hasMore: false };
      if (method === "factory.viewer.issues.read") return { issue: { status: "closed" } };
      if (method === "sessions.describe") return { session: null };
      return { ok: true };
    };

    const result = await runAutomationDispatch({
      request,
      workspaceId: "openclaw-factory",
      stateFile,
      now: () => 1_000_000,
    });

    expect(result).toMatchObject({ state: "ok", launched: [] });
    expect(result.prompts).toBeUndefined();
    expect(calls.includes("sessions.describe")).toBe(enabled !== false);
    expect(JSON.parse(readFileSync(stateFile, "utf8")).pendingArchives).toBeUndefined();
  });

  it("does nothing when admission is open but no ticket is eligible", async () => {
    const fake = dispatcher({ status: status("waiting", 0), cards: [] });
    const result = await runAutomationDispatch({
      request: fake.request,
      workspaceId: "openclaw-factory",
      stateFile: join(workspace(), "state.json"),
    });
    expect(result).toMatchObject({ state: "skipped" });
    expect(fake.calls).toEqual(["factory.scheduler.status"]);
  });

  it("launches an eligible ticket exactly once and persists ownership", async () => {
    const dir = workspace();
    const stateFile = join(dir, "state.json");
    const cards = [{
      id: "ob-fixture",
      title: "Fixture",
      status: "open",
      priority: 1,
      createdAt: "2026-11-20T00:00:00.000Z",
      assignee: "main",
      repository: "/srv/project",
      worktreeMode: "managed",
    }];
    const first = dispatcher({ status: status("blocked", 1), cards });
    const result = await runAutomationDispatch({
      request: first.request,
      workspaceId: "openclaw-factory",
      stateFile,
      now: () => 1_000_000,
    });
    expect(result.state).toBe("ok");
    expect(result.launched).toEqual(["ob-fixture"]);
    expect(first.calls).toContain("factory.write.ticket.phaseDispatch");
    expect(first.calls).not.toContain("sessions.create");
    expect(first.calls).not.toContain("sessions.pluginPatch");
    expect(first.calls).not.toContain("chat.send");
    expect(result.prompts).toBeUndefined();
    const saved = JSON.parse(readFileSync(stateFile, "utf8"));
    expect(saved.token).toBe(AUTOMATION_TOKEN);
    expect(saved.tracked.map((ticket: { id: string }) => ticket.id)).toEqual(["ob-fixture"]);

    // A second run re-reads the same ownership and does not launch again.
    const second = dispatcher({ status: status("blocked", 1), cards });
    const again = await runAutomationDispatch({
      request: second.request,
      workspaceId: "openclaw-factory",
      stateFile,
      now: () => 1_000_100,
    });
    expect(again.launched).toEqual([]);
    expect(second.calls.filter((method) => method === "factory.write.ticket.phaseDispatch")).toHaveLength(0);
    expect(again.prompts).toBeUndefined();
  });

  it("publishes exactly one receipt after host dispatch acceptance", async () => {
    const dir = workspace();
    const stateFile = join(dir, "state.json");
    const cards = [{
      id: "ob-fixture",
      title: "Fixture",
      status: "open",
      priority: 1,
      createdAt: "2026-11-20T00:00:00.000Z",
      assignee: "main",
      repository: "/srv/project",
      worktreeMode: "managed",
    }];
    const receipts: unknown[] = [];
    const fake = dispatcher({ status: status("blocked", 1), cards });
    const request = async (method: string, params?: unknown) => {
      if (method === "factory.scheduler.launch.confirm") receipts.push(params);
      return fake.request(method, params);
    };
    const dispatched = await runAutomationDispatch({
      request,
      workspaceId: "openclaw-factory",
      stateFile,
      deliverPrompts: true,
      now: () => 1_000_000,
    });
    expect(dispatched.launched).toEqual(["ob-fixture"]);
    const again = await runAutomationDispatch({
      request,
      workspaceId: "openclaw-factory",
      stateFile,
      deliverPrompts: true,
      now: () => 1_000_100,
    });
    expect(again.launched).toEqual([]);
    expect(receipts).toEqual([expect.objectContaining({
      workspaceId: "openclaw-factory",
      ticketId: "ob-fixture",
      sessionKey: "agent:main:dashboard:fixture",
      reason: "P1; leaf at depth 0",
      schedulerToken: AUTOMATION_TOKEN,
    })]);
  });

  it("delegates managed workspace resolution to the host phase dispatcher", async () => {
    const cards = [{
      id: "ob-fixture",
      title: "Fixture",
      status: "open",
      priority: 1,
      createdAt: "2026-11-20T00:00:00.000Z",
      assignee: "main",
      repository: "/srv/project",
      workdir: "/srv/plain",
    }];
    const fake = dispatcher({ status: status("blocked", 1), cards, worktree: "required" });
    const result = await runAutomationDispatch({
      request: fake.request,
      workspaceId: "openclaw-factory",
      stateFile: join(workspace(), "state.json"),
      now: () => 1_000_000,
    });

    expect(result.launched).toEqual(["ob-fixture"]);
    expect(fake.creates[0]).toMatchObject({
      workspaceId: "openclaw-factory",
      ticketId: "ob-fixture",
      phase: "implementation",
      initiator: "scheduler",
    });
    expect(result.prompts).toBeUndefined();
  });

  it("stops offering the prompt once the session already has a message", async () => {
    const dir = workspace();
    const stateFile = join(dir, "state.json");
    const cards = [{ id: "ob-fixture", title: "Fixture", status: "open", assignee: "main", createdAt: "2026-11-20T00:00:00.000Z", repository: "/srv/project", worktreeMode: "managed" }];
    const first = dispatcher({ status: status("blocked", 1), cards });
    const launched = await runAutomationDispatch({
      request: first.request,
      workspaceId: "openclaw-factory",
      stateFile,
      now: () => 1_000_000,
    });
    expect(launched.prompts).toBeUndefined();

    const request = async (method: string) => {
      if (method === "factory.scheduler.status") return status("blocked", 1);
      if (method === "factory.viewer.snapshot.read") {
        return snapshot([{ ...cards[0], status: "in_progress" }], ["ob-fixture"]);
      }
      if (method === "sessions.list") return { sessions: [], hasMore: false };
      if (method === "sessions.get") return { messages: [{ role: "user", content: "Work on ticket" }] };
      return { ok: true };
    };
    const again = await runAutomationDispatch({
      request,
      workspaceId: "openclaw-factory",
      stateFile,
      now: () => 1_000_100,
    });
    expect(again.prompts).toBeUndefined();
  });

  it("reports a failed launch without claiming a session", async () => {
    const dir = workspace();
    const request = async (method: string) => {
      if (method === "factory.scheduler.status") return status("blocked", 1);
      if (method === "factory.viewer.snapshot.read") {
        return snapshot([{ id: "ob-fixture", title: "Fixture", status: "open", assignee: "main", createdAt: "2026-11-20T00:00:00.000Z", repository: "/srv/project", worktreeMode: "managed" }], ["ob-fixture"]);
      }
      if (method === "sessions.list") return { sessions: [], hasMore: false };
      if (method === "factory.write.ticket.phaseDispatch") throw new Error("label already in use");
      return { ok: true };
    };
    const result = await runAutomationDispatch({
      request,
      workspaceId: "openclaw-factory",
      stateFile: join(dir, "state.json"),
    });
    expect(result.failed?.map((entry) => entry.id)).toEqual(["ob-fixture"]);
    const saved = JSON.parse(readFileSync(join(dir, "state.json"), "utf8"));
    expect(saved.tracked).toEqual([]);
  });
});

describe("cardsFromSnapshot", () => {
  it("keeps the fields the shared pass needs and ignores malformed rows", () => {
    const { cards, readyIds, snapshot } = cardsFromSnapshot({
      workspaceId: "alpha",
      generation: 7,
      capturedAt: "2026-11-20T00:00:00.000Z",
      refreshedAt: "2026-11-20T00:00:01.000Z",
      source: "live",
      boards: [{ key: "b1", columns: [{ issues: [{ id: "ob-1", title: "One", status: "open", priority: 0, assignee: "main", manualOnly: true, createdAt: "2026-11-20T00:00:00.000Z" }, null] }] }],
      unfiled: [{ id: "ob-2", title: "Two", status: "in_progress", manualOnly: "true", createdAt: "2026-11-20T00:00:00.000Z" }],
      readyIds: ["ob-1"],
    });
    expect(cards.map((card) => card.id)).toEqual(["ob-1", "ob-2"]);
    expect(cards[0]).toMatchObject({
      boardId: "b1",
      priorityValue: 0,
      agentId: "main",
      manualOnly: true,
    });
    expect(cards[1]?.manualOnly).toBeUndefined();
    expect(readyIds).toEqual(["ob-1"]);
    expect(snapshot).toEqual({
      workspaceId: "alpha",
      generation: 7,
      capturedAt: "2026-11-20T00:00:00.000Z",
      refreshedAt: "2026-11-20T00:00:01.000Z",
      source: "live",
    });
  });

  it("keeps the ticket repository so a managed checkout can be created", () => {
    const { cards } = cardsFromSnapshot({
      unfiled: [
        { id: "ob-3", title: "Three", status: "open", repository: "/srv/project", worktreeMode: "managed", createdAt: "2026-11-20T00:00:00.000Z" },
        { id: "ob-4", title: "Four", status: "open", createdAt: "2026-11-20T00:00:00.000Z" },
      ],
    });
    expect(cards[0]).toMatchObject({ repository: "/srv/project", worktreeMode: "managed" });
    expect(cards[1]?.repository).toBeUndefined();
  });

  it("decodes no-checkout diagnostics conservatively", () => {
    const { cards } = cardsFromSnapshot({
      unfiled: [{
        id: "spike",
        title: "Spike",
        status: "open",
        integrationOverride: "invalid",
        delivery: "unreadable",
        createdAt: "2026-11-20T00:00:00.000Z",
      }],
    });
    expect(cards[0]).toMatchObject({
      integrationChoiceError: "invalid integration override",
      hasCodeEvidence: true,
    });
    expect(cards[0]?.integrationOverride).toBeUndefined();
  });
});

describe("readDispatcherState", () => {
  it("drops malformed tracked rows and keeps a valid token", () => {
    const state = readDispatcherState({
      version: 1,
      token: AUTOMATION_TOKEN,
      updatedAt: "2026-11-20T00:00:00.000Z",
      tracked: [{ id: "ob-1", token: AUTOMATION_TOKEN, status: "in_progress" }, { id: "" }],
      reservations: [{ id: "ob-2", token: AUTOMATION_TOKEN, expiresAt: 5 }, { id: "ob-3" }],
    });
    expect(state.tracked.map((ticket) => ticket.id)).toEqual(["ob-1"]);
    expect(state.reservations.map((entry) => entry.id)).toEqual(["ob-2"]);
  });

  it("retains no-checkout mode for tracked entries and reservations", () => {
    const state = readDispatcherState({
      version: 1,
      token: AUTOMATION_TOKEN,
      updatedAt: "2026-11-20T00:00:00.000Z",
      tracked: [{ id: "ob-1", token: AUTOMATION_TOKEN, status: "in_progress", noCheckout: true }],
      reservations: [{ id: "ob-2", token: AUTOMATION_TOKEN, expiresAt: 5, noCheckout: true }],
    });
    expect(state.tracked[0]).toMatchObject({ noCheckout: true });
    expect(state.reservations[0]).toMatchObject({ noCheckout: true });
  });
});

describe("scan report", () => {
  const rows = [{ id: "one", title: "one", assignee: "main", status: "open", repository: "/srv/project", worktreeMode: "managed" }];

  it("reports the run to the gateway", async () => {
    const fake = dispatcher({ status: status("playing", 1), cards: rows });
    const reports: Record<string, unknown>[] = [];
    const request = async (method: string, params?: Record<string, unknown>) => {
      if (method === "factory.scheduler.scan.report") { reports.push(params!); return { ok: true }; }
      return fake.request(method, params);
    };
    await runAutomationDispatch({ request, workspaceId: "openclaw-factory", stateFile: join(workspace(), "s.json") });
    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({
      workspaceId: "openclaw-factory",
      failed: [],
      skipped: [],
      pending: 1,
      availableSlots: 1,
      tracked: 1,
    });
    expect(Array.isArray(reports[0]!.launched)).toBe(true);
  });

  it("launches from fresh state despite a stale zero-capacity service projection", async () => {
    const reports: Record<string, unknown>[] = [];
    const fake = dispatcher({
      status: {
        scheduler: {
          state: "playing",
          pending: 0,
          availableSlots: 0,
          capacity: 2,
          workspaceId: "openclaw-factory",
          boardFilter: "__all__",
          tracked: 148,
        },
      },
      cards: rows,
    });
    const result = await runAutomationDispatch({
      request: async (method, params) => {
        if (method === "factory.scheduler.scan.report") {
          reports.push(params!);
          return { ok: true };
        }
        return fake.request(method, params);
      },
      workspaceId: "openclaw-factory",
      stateFile: join(workspace(), "state.json"),
    });
    expect(result).toMatchObject({ state: "ok", launched: ["one"], pending: 1, availableSlots: 1, tracked: 1 });
    expect(reports[0]).toMatchObject({ pending: 1, availableSlots: 1, tracked: 1 });
  });

  it("tolerates a failing report", async () => {
    const fake = dispatcher({ status: status("playing", 1), cards: rows });
    const request = async (method: string, params?: Record<string, unknown>) => {
      if (method === "factory.scheduler.scan.report") throw new Error("unavailable");
      return fake.request(method, params);
    };
    const result = await runAutomationDispatch({ request, workspaceId: "openclaw-factory", stateFile: join(workspace(), "s.json") });
    expect(result.state).toBe("ok");
  });
});

