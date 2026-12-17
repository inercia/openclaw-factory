import { describe, expect, it, vi } from "vitest";

import { createSchedulerRuntimeClient } from "./scheduler-runtime-client.ts";

function runtime() {
  const entries = new Map<string, Record<string, unknown>>();
  const runs = vi.fn(async (input: Record<string, unknown>) => {
    const key = String(input.sessionKey);
    if (!entries.has(key)) entries.set(key, { sessionId: "session:1", updatedAt: 1 });
    return { runId: `run:${runs.mock.calls.length}`, sessionKey: key };
  });
  const waitForRun = vi.fn(async () => ({ status: "running" }));
  const create = vi.fn(async (input: Record<string, unknown>) => ({ id: String(input.ownerId), path: "/tmp/checkout", branch: "openclaw/ticket" }));
  const release = vi.fn(async () => undefined);
  const removeIfLossless = vi.fn(async () => true);
  const prepareSessionEntryPatch = vi.fn(async (input: any) => {
    const before = entries.get(input.sessionKey) ?? { sessionId: "session:1", updatedAt: 1 };
    const patch = input.prepare(before);
    const next = patch ? { ...before, ...patch } : before;
    entries.set(input.sessionKey, next);
    return next;
  });
  const createSessionEntry = vi.fn(async () => {
    throw new Error('Plugin "factory" session creation requires exactly one runtime owner.');
  });
  const api = {
    config: { current: () => ({}) },
    agent: { session: {
      listSessionEntries: ({ agentId }: { agentId?: string } = {}) => agentId
        ? [...entries].filter(([key]) => key.startsWith(`agent:${agentId}:`)).map(([sessionKey, entry]) => ({ sessionKey, entry }))
        : [...entries].map(([sessionKey, entry]) => ({ sessionKey, entry })),
      getSessionEntryAsync: async ({ sessionKey }: { sessionKey: string }) => entries.get(sessionKey),
      createSessionEntry,
      prepareSessionEntryPatch,
    } },
    subagent: { run: runs, waitForRun },
    worktrees: { resolveCheckoutRoot: async () => "/repo", create, release, removeIfLossless },
  } as any;
  return { api, entries, runs, waitForRun, create, release, removeIfLossless, createSessionEntry, prepareSessionEntryPatch };
}

function deps() {
  const rt = runtime();
  const repository = {
    body: vi.fn(async () => ({ show: { ok: true as const, value: [{ status: "in_progress" }], durationMs: 0 } })),
    write: vi.fn(async () => ({ ok: true as const, value: {}, durationMs: 0 })),
  };
  return { ...rt, repository, client: createSchedulerRuntimeClient({ runtime: rt.api, repository, workspaceRoot: () => "/repo" }) };
}

describe("scheduler runtime client", () => {
  it("refuses worktree creation for a persisted no-checkout mode", async () => {
    const fixture = deps();
    const client = fixture.client as typeof fixture.client & { launchLinkedSession: (request: any) => Promise<{ sessionKey: string }> };
    await expect(client.launchLinkedSession({
      agentId: "programador",
      label: "ob-1 · Ticket",
      message: "Work",
      link: {
        schemaVersion: 1,
        workspaceId: "factory",
        ticketId: "ob-1",
        launchSource: "scheduler",
        schedulerMode: "no-checkout",
        startedAt: "now",
      },
      workdir: "/repo",
      worktree: { name: "ob-1" },
    })).rejects.toMatchObject({ code: "NO_CHECKOUT_WORKSPACE_INVALID" });
    expect(fixture.runs).not.toHaveBeenCalled();
    expect(fixture.create).not.toHaveBeenCalled();
  });

  it("launches under a deterministic key and patches the ticket link", async () => {
    const fixture = deps();
    const client = fixture.client as typeof fixture.client & { launchLinkedSession: (request: any) => Promise<{ sessionKey: string }> };
    const result = await client.launchLinkedSession({
      agentId: "programador",
      label: "ob-1 · Ticket",
      message: "Work",
      link: { schemaVersion: 1, workspaceId: "factory", ticketId: "ob-1", launchSource: "scheduler", schedulerToken: "token", startedAt: "now" },
      workdir: "/repo",
      worktree: { name: "ob-1" },
      idempotencyKey: "token#ob-1",
    });
    expect(result.sessionKey).toMatch(/^agent:programador:factory:/);
    // The host stores keys in lower case, so the worktree owner must be lower case too.
    expect(result.sessionKey).toBe(result.sessionKey.toLowerCase());
    expect(fixture.create).toHaveBeenCalledWith(expect.objectContaining({
      ownerKind: "session",
      ownerId: result.sessionKey,
    }));
    // The host rejects a plugin-seeded session row, so the session is created by the run.
    expect(fixture.createSessionEntry).not.toHaveBeenCalled();
    expect(fixture.runs).toHaveBeenCalledWith(expect.objectContaining({ sessionKey: result.sessionKey, cwd: "/tmp/checkout", idempotencyKey: "token#ob-1:start" }));
    expect(fixture.entries.get(result.sessionKey)).toMatchObject({
      label: "ob-1 · Ticket",
      spawnedCwd: "/tmp/checkout",
      sessionRoot: "/tmp/checkout",
      worktree: {
        id: result.sessionKey,
        branch: "openclaw/ticket",
        repoRoot: "/repo",
        canonicalWorkspaceDir: "/repo",
      },
      pluginExtensions: { factory: { ticket: { ticketId: "ob-1", schedulerRunId: "run:1" } } },
    });
  });

  it("replays the same session key and does not ask for a second worktree owner", async () => {
    const fixture = deps();
    const client = fixture.client as typeof fixture.client & { launchLinkedSession: (request: any) => Promise<{ sessionKey: string }> };
    const request = {
      agentId: "programador", label: "ob-1 · Ticket", message: "Work",
      link: { schemaVersion: 1, workspaceId: "factory", ticketId: "ob-1", launchSource: "scheduler", schedulerToken: "token", startedAt: "now" },
      worktree: { name: "ob-1" }, idempotencyKey: "token#ob-1",
    };
    const first = await client.launchLinkedSession(request);
    const second = await client.launchLinkedSession(request);
    expect(second.sessionKey).toBe(first.sessionKey);
    expect(fixture.create).toHaveBeenCalledTimes(2);
    expect(fixture.runs).toHaveBeenNthCalledWith(1, expect.objectContaining({ sessionKey: first.sessionKey }));
    expect(fixture.runs).toHaveBeenNthCalledWith(2, expect.objectContaining({ sessionKey: first.sessionKey }));
  });

  it("refuses to repoint a session returned for another ticket", async () => {
    const fixture = deps();
    const other = "agent:programador:factory:other-ticket";
    const otherLink = {
      schemaVersion: 1,
      workspaceId: "factory",
      ticketId: "ob-other",
      launchSource: "scheduler",
      startedAt: "before",
    };
    fixture.entries.set(other, {
      sessionId: "other:1",
      pluginExtensions: { factory: { ticket: otherLink } },
    });
    fixture.runs.mockImplementationOnce(async () => ({ runId: "run:collision", sessionKey: other }));
    const client = fixture.client as typeof fixture.client & { launchLinkedSession: (request: any) => Promise<{ sessionKey: string }> };

    await expect(client.launchLinkedSession({
      agentId: "programador",
      label: "ob-1 · Ticket",
      message: "Work",
      link: {
        schemaVersion: 1,
        workspaceId: "factory",
        ticketId: "ob-1",
        launchSource: "scheduler",
        startedAt: "now",
      },
      idempotencyKey: "factory-phase:scoped:ob-1",
    })).rejects.toMatchObject({
      stage: "link",
      code: "SESSION_KEY_COLLISION",
      expectedSessionKey: expect.stringContaining("agent:programador:factory:"),
      sessionKey: other,
    });
    expect(fixture.entries.get(other)).toMatchObject({
      pluginExtensions: { factory: { ticket: otherLink } },
    });
  });

  it("uses distinct deterministic keys for same-agent primary, reviewer and integrator roles", async () => {
    const fixture = deps();
    const client = fixture.client as typeof fixture.client & { launchLinkedSession: (request: any) => Promise<{ sessionKey: string }> };
    const base = {
      agentId: "programador",
      label: "ob-1 · Ticket",
      message: "Work",
      workdir: "/repo",
      idempotencyKey: "token#ob-1",
    };
    const launched = await Promise.all(([
      ["primary", "ob-1 · Ticket"],
      ["reviewer", "ob-1 · Ticket · review"],
      ["integrator", "ob-1 · Ticket · integrate"],
    ] as const).map(([role, label]) => client.launchLinkedSession({
      ...base,
      label,
      link: {
        schemaVersion: 1,
        workspaceId: "factory",
        ticketId: "ob-1",
        launchSource: "scheduler",
        schedulerToken: "token",
        startedAt: "now",
        role,
      },
    })));
    expect(new Set(launched.map((entry) => entry.sessionKey)).size).toBe(3);
    expect(launched[0]?.sessionKey).not.toMatch(/:(?:reviewer|integrator)$/);
    expect(launched[1]?.sessionKey).toMatch(/:reviewer$/);
    expect(launched[2]?.sessionKey).toMatch(/:integrator$/);
  });

  it("refuses a returned foreign key before patching or claiming its newly created checkout", async () => {
    const fixture = deps();
    const foreign = "agent:programador:factory:foreign-owner";
    const foreignRow = {
      sessionId: "foreign:1",
      pluginExtensions: { factory: { ticket: {
        schemaVersion: 1, workspaceId: "factory", ticketId: "ob-foreign", startedAt: "before",
      } } },
    };
    fixture.entries.set(foreign, foreignRow);
    fixture.runs.mockImplementationOnce(async () => ({ runId: "run:collision", sessionKey: foreign }));
    const client = fixture.client as typeof fixture.client & { launchLinkedSession: (request: any) => Promise<{ sessionKey: string }> };

    await expect(client.launchLinkedSession(launchRequest)).rejects.toMatchObject({
      stage: "link",
      code: "SESSION_KEY_COLLISION",
      sessionKey: foreign,
    });
    expect(fixture.entries.get(foreign)).toEqual(foreignRow);
    expect(fixture.release).toHaveBeenCalledWith({ path: "/tmp/checkout" });
    expect(fixture.removeIfLossless).toHaveBeenCalledWith(expect.objectContaining({ ownerKind: "session" }));
  });

  it("rejects a live registry owner mismatch before starting the requested session", async () => {
    const fixture = deps();
    const requestedKey = (await fixture.client.launchLinkedSession({
      ...launchRequest,
      worktree: undefined,
      workdir: "/repo",
    })).sessionKey;
    fixture.runs.mockClear();
    const client = createSchedulerRuntimeClient({
      runtime: fixture.api,
      repository: fixture.repository,
      workspaceRoot: () => "/repo",
      readWorktreeInventory: async () => [{
        id: "wt-ob-1", path: "/tmp/checkout", ownerKind: "session",
        ownerId: "agent:programador:factory:foreign",
      }],
    });
    fixture.entries.set(requestedKey, {
      ...fixture.entries.get(requestedKey),
      sessionRoot: "/tmp/checkout",
      spawnedCwd: "/tmp/checkout",
      worktree: { repoRoot: "/repo", branch: "openclaw/ob-1" },
    });

    await expect(client.request("sessions.send", { key: requestedKey, message: "Continue" }))
      .rejects.toMatchObject({ code: "SESSION_WORKTREE_OWNER_CHANGED", sessionKey: requestedKey });
    expect(fixture.runs).not.toHaveBeenCalled();
  });

  it("keeps same-agent concurrent tickets isolated by session and worktree owner", async () => {
    const fixture = deps();
    const client = fixture.client as typeof fixture.client & { launchLinkedSession: (request: any) => Promise<{ sessionKey: string }> };
    fixture.create.mockImplementation(async (input: Record<string, unknown>) => ({
      id: String(input.ownerId),
      path: `/tmp/${String(input.name)}`,
      branch: `openclaw/${String(input.name)}`,
    }));
    const launched = await Promise.all(["ob-a", "ob-b"].map((ticketId) => client.launchLinkedSession({
      ...launchRequest,
      label: `${ticketId} · Ticket`,
      link: { ...launchRequest.link, ticketId },
      worktree: { name: ticketId },
      idempotencyKey: `factory-phase:${ticketId}`,
    })));
    expect(new Set(launched.map((entry) => entry.sessionKey)).size).toBe(2);
    expect(fixture.create.mock.calls.map(([input]) => input.ownerId)).toEqual(
      expect.arrayContaining(launched.map((entry) => entry.sessionKey)),
    );
    for (const [index, entry] of launched.entries()) {
      expect(fixture.entries.get(entry.sessionKey)?.pluginExtensions).toMatchObject({
        factory: { ticket: expect.objectContaining({ ticketId: index === 0 ? "ob-a" : "ob-b" }) },
      });
    }
  });

  it.each([
    ["reviewer", "review"],
    ["integrator", "integrate"],
  ] as const)("persists implementation lineage in the same %s session patch", async (role, action) => {
    const fixture = deps();
    const parent = "agent:implementer:primary";
    fixture.entries.set(parent, { sessionId: "parent:1", updatedAt: 1 });
    const client = fixture.client as typeof fixture.client & { launchLinkedSession: (request: any) => Promise<{ sessionKey: string }> };
    const result = await client.launchLinkedSession({
      agentId: role,
      label: `ob-1 · Ticket · ${action}`,
      message: action,
      link: { schemaVersion: 1, workspaceId: "factory", ticketId: "ob-1", role, startedAt: "now" },
      parentSessionKey: parent,
      workdir: "/repo",
    });
    expect(fixture.entries.get(result.sessionKey)).toMatchObject({
      spawnedBy: parent,
      parentSessionKey: parent,
      completionOwnerSessionKey: parent,
      pluginExtensions: { factory: { ticket: { role } } },
    });
  });

  it("does not accept a created reviewer until its parent topology is visible", async () => {
    const fixture = deps();
    const parent = "agent:implementer:primary";
    fixture.entries.set(parent, { sessionId: "parent:1", updatedAt: 1 });
    const original = fixture.prepareSessionEntryPatch.getMockImplementation();
    let parentPatch = 0;
    fixture.prepareSessionEntryPatch.mockImplementation(async (input: any) => {
      const next = await original!(input);
      if (input.sessionKey.endsWith(":reviewer")) {
        parentPatch += 1;
        if (parentPatch === 1) {
          delete (next as Record<string, unknown>).parentSessionKey;
          delete (next as Record<string, unknown>).spawnedBy;
          delete (next as Record<string, unknown>).completionOwnerSessionKey;
        }
      }
      return next;
    });
    const client = fixture.client as typeof fixture.client & { launchLinkedSession: (request: any) => Promise<{ sessionKey: string }> };
    const result = await client.launchLinkedSession({
      agentId: "reviewer",
      label: "ob-1 · Ticket · review",
      message: "Review",
      link: { schemaVersion: 1, workspaceId: "factory", ticketId: "ob-1", role: "reviewer", startedAt: "now" },
      parentSessionKey: parent,
      workdir: "/repo",
    });
    expect(parentPatch).toBeGreaterThan(1);
    expect(fixture.entries.get(result.sessionKey)).toMatchObject({
      parentSessionKey: parent,
      spawnedBy: parent,
      completionOwnerSessionKey: parent,
    });
  });

  it("repairs a retained orphaned role session before reuse", async () => {
    const fixture = deps();
    const parent = "agent:implementer:primary";
    const child = "agent:reviewer:existing";
    fixture.entries.set(child, { sessionId: "reviewer:1", updatedAt: 1 });
    await fixture.client.reconcileParentSession({
      agentId: "reviewer",
      sessionKey: child,
      parentSessionKey: parent,
    });
    expect(fixture.entries.get(child)).toMatchObject({
      parentSessionKey: parent,
      spawnedBy: parent,
      completionOwnerSessionKey: parent,
    });
  });

  it("repairs an exact primary session to its registry-owned ticket checkout", async () => {
    const fixture = runtime();
    const key = "agent:writer:factory:primary";
    fixture.entries.set(key, {
      sessionId: "primary:1",
      spawnedCwd: "/repo/foreign",
      sessionRoot: "/repo/foreign",
      worktree: { id: "foreign", repoRoot: "/repo", branch: "openclaw/foreign" },
      pluginExtensions: { factory: { ticket: {
        schemaVersion: 1,
        workspaceId: "factory",
        ticketId: "ob-1",
        launchSource: "manual",
        role: "primary",
        startedAt: "2026-01-01T00:00:00Z",
      } } },
    });
    const client = createSchedulerRuntimeClient({
      runtime: fixture.api,
      repository: { body: vi.fn(), write: vi.fn() } as any,
      workspaceRoot: () => "/repo",
      readWorktreeInventory: async () => [{
        id: "original",
        path: "/repo/ob-1",
        repoRoot: "/repo",
        branch: "openclaw/ob-1",
        ownerKind: "session",
        ownerId: key,
      }],
    });

    await expect(client.reconcileManagedSession({
      workspaceId: "factory",
      ticketId: "ob-1",
      agentId: "writer",
      sessionKey: key,
      expectedSessionId: "primary:1",
      expectedWorktreePath: "/repo/ob-1",
      expectedWorktreeBranch: "openclaw/ob-1",
    })).resolves.toEqual({ worktreePath: "/repo/ob-1", worktreeBranch: "openclaw/ob-1" });
    expect(fixture.entries.get(key)).toMatchObject({
      sessionId: "primary:1",
      spawnedCwd: "/repo/ob-1",
      sessionRoot: "/repo/ob-1",
      worktree: { id: "original", repoRoot: "/repo", branch: "openclaw/ob-1" },
    });
  });

  it("repoints an invalid foreign legacy binding to its registry-owned ticket checkout", async () => {
    const fixture = runtime();
    const key = "agent:writer:factory:legacy";
    fixture.entries.set(key, {
      sessionId: "legacy:1",
      spawnedCwd: "/repo/foreign",
      worktree: { id: "foreign", repoRoot: "/repo", branch: "openclaw/foreign" },
      pluginExtensions: { factory: { ticket: {
        schemaVersion: 1,
        workspaceId: "factory",
        ticketId: "ob-foreign",
        launchSource: "scheduler",
        role: "primary",
        startedAt: "2026-01-01T00:00:00Z",
      } } },
    });
    const client = createSchedulerRuntimeClient({
      runtime: fixture.api,
      repository: { body: vi.fn(), write: vi.fn() } as any,
      workspaceRoot: () => "/repo",
      readWorktreeInventory: async () => [
        {
          id: "original",
          path: "/repo/ob-1",
          repoRoot: "/repo",
          branch: "openclaw/ob-1",
          ownerKind: "session",
          ownerId: key,
        },
        {
          id: "foreign",
          path: "/repo/foreign",
          repoRoot: "/repo",
          branch: "openclaw/foreign",
          ownerKind: "session",
          ownerId: "agent:writer:factory:foreign-owner",
        },
      ],
    });

    await client.reconcileManagedSession({
      workspaceId: "factory",
      ticketId: "ob-1",
      agentId: "writer",
      sessionKey: key,
      expectedSessionId: "legacy:1",
      expectedCurrentWorkspaceId: "factory",
      expectedCurrentTicketId: "ob-foreign",
      expectedWorktreePath: "/repo/ob-1",
      expectedWorktreeBranch: "openclaw/ob-1",
    });
    expect(fixture.entries.get(key)).toMatchObject({
      spawnedCwd: "/repo/ob-1",
      worktree: { id: "original", repoRoot: "/repo", branch: "openclaw/ob-1" },
      pluginExtensions: { factory: { ticket: {
        workspaceId: "factory",
        ticketId: "ob-1",
        role: "primary",
      } } },
    });
  });

  it("keeps a foreign binding when its session checkout is still registry-owned", async () => {
    const fixture = runtime();
    const key = "agent:writer:factory:legacy-valid-foreign";
    fixture.entries.set(key, {
      sessionId: "legacy:2",
      spawnedCwd: "/repo/foreign",
      worktree: { id: "foreign", repoRoot: "/repo", branch: "openclaw/foreign" },
      pluginExtensions: { factory: { ticket: {
        schemaVersion: 1,
        workspaceId: "factory",
        ticketId: "ob-foreign",
        launchSource: "manual",
        role: "primary",
        startedAt: "2026-01-01T00:00:00Z",
      } } },
    });
    const client = createSchedulerRuntimeClient({
      runtime: fixture.api,
      repository: { body: vi.fn(), write: vi.fn() } as any,
      workspaceRoot: () => "/repo",
      readWorktreeInventory: async () => [
        { id: "original", path: "/repo/ob-1", repoRoot: "/repo", branch: "openclaw/ob-1", ownerKind: "session", ownerId: key },
        { id: "foreign", path: "/repo/foreign", repoRoot: "/repo", branch: "openclaw/foreign", ownerKind: "session", ownerId: key },
      ],
    });

    await expect(client.reconcileManagedSession({
      workspaceId: "factory",
      ticketId: "ob-1",
      agentId: "writer",
      sessionKey: key,
      allowForeignTicketLink: true,
      expectedWorktreePath: "/repo/ob-1",
      expectedWorktreeBranch: "openclaw/ob-1",
    })).rejects.toMatchObject({ code: "SESSION_WORKTREE_UNVERIFIED" });
    expect(fixture.entries.get(key)).toMatchObject({
      spawnedCwd: "/repo/foreign",
      pluginExtensions: { factory: { ticket: { ticketId: "ob-foreign" } } },
    });
  });

  it("refuses a foreign repair when the expected live binding changed", async () => {
    const fixture = runtime();
    const key = "agent:writer:factory:legacy-changed";
    fixture.entries.set(key, {
      sessionId: "legacy:3",
      spawnedCwd: "/repo/missing-foreign",
      worktree: { id: "missing", repoRoot: "/repo", branch: "openclaw/missing-foreign" },
      pluginExtensions: { factory: { ticket: {
        schemaVersion: 1,
        workspaceId: "factory",
        ticketId: "ob-other",
        launchSource: "manual",
        role: "primary",
        startedAt: "2026-01-01T00:00:00Z",
      } } },
    });
    const client = createSchedulerRuntimeClient({
      runtime: fixture.api,
      repository: { body: vi.fn(), write: vi.fn() } as any,
      workspaceRoot: () => "/repo",
      readWorktreeInventory: async () => [{
        id: "original",
        path: "/repo/ob-1",
        repoRoot: "/repo",
        branch: "openclaw/ob-1",
        ownerKind: "session",
        ownerId: key,
      }],
    });

    await expect(client.reconcileManagedSession({
      workspaceId: "factory",
      ticketId: "ob-1",
      agentId: "writer",
      sessionKey: key,
      expectedCurrentWorkspaceId: "factory",
      expectedCurrentTicketId: "ob-foreign",
      expectedWorktreePath: "/repo/ob-1",
      expectedWorktreeBranch: "openclaw/ob-1",
    })).rejects.toMatchObject({ code: "SESSION_WORKTREE_UNVERIFIED" });
    expect(fixture.entries.get(key)).toMatchObject({
      spawnedCwd: "/repo/missing-foreign",
      pluginExtensions: { factory: { ticket: { ticketId: "ob-other" } } },
    });
  });

  it("keeps a newly created integrator top-level when the selected parent disappeared", async () => {
    const fixture = deps();
    const client = fixture.client as typeof fixture.client & { launchLinkedSession: (request: any) => Promise<{ sessionKey: string }> };
    const result = await client.launchLinkedSession({
      agentId: "integrator",
      label: "ob-1 · Ticket · integrate",
      message: "Integrate",
      link: { schemaVersion: 1, workspaceId: "factory", ticketId: "ob-1", role: "integrator", startedAt: "now" },
      parentSessionKey: "agent:implementer:deleted",
      workdir: "/repo",
    });
    expect(fixture.entries.get(result.sessionKey)).not.toHaveProperty("spawnedBy");
    expect(fixture.entries.get(result.sessionKey)).not.toHaveProperty("parentSessionKey");
    expect(fixture.entries.get(result.sessionKey)).not.toHaveProperty("completionOwnerSessionKey");
  });

  it("reports topology patch failure against the exact created session", async () => {
    const fixture = deps();
    fixture.prepareSessionEntryPatch.mockRejectedValueOnce(new Error("store unavailable"));
    const client = fixture.client as typeof fixture.client & { launchLinkedSession: (request: any) => Promise<{ sessionKey: string }> };
    await expect(client.launchLinkedSession({
      agentId: "integrator",
      label: "ob-1 · Ticket · integrate",
      message: "Integrate",
      link: { schemaVersion: 1, workspaceId: "factory", ticketId: "ob-1", role: "integrator", startedAt: "now" },
      parentSessionKey: "agent:implementer:deleted",
      workdir: "/repo",
    })).rejects.toMatchObject({ stage: "link", sessionKey: expect.stringContaining("agent:integrator:") });
  });

  const launchRequest = {
    agentId: "programador", label: "ob-1 · Ticket", message: "Work",
    link: { schemaVersion: 1, workspaceId: "factory", ticketId: "ob-1", launchSource: "scheduler", schedulerToken: "token", startedAt: "now" },
    worktree: { name: "ob-1" }, idempotencyKey: "token#ob-1",
  };

  it("discards the checkout it created when no session could be started", async () => {
    const fixture = deps();
    fixture.runs.mockRejectedValueOnce(new Error("run rejected"));
    const client = fixture.client as typeof fixture.client & { launchLinkedSession: (request: any) => Promise<{ sessionKey: string }> };
    await expect(client.launchLinkedSession(launchRequest)).rejects.toMatchObject({
      stage: "create",
      message: "run rejected",
    });
    expect(fixture.release).toHaveBeenCalledWith({ path: "/tmp/checkout" });
    expect(fixture.removeIfLossless).toHaveBeenCalledWith(expect.objectContaining({ path: "/tmp/checkout", ownerKind: "session" }));
  });

  it("reports a checkout that cannot be removed instead of hiding it", async () => {
    const fixture = deps();
    fixture.runs.mockRejectedValueOnce(new Error("run rejected"));
    fixture.removeIfLossless.mockResolvedValueOnce(false);
    const client = fixture.client as typeof fixture.client & { launchLinkedSession: (request: any) => Promise<{ sessionKey: string }> };
    const failure = await client.launchLinkedSession(launchRequest).catch((error: unknown) => error as Error & { retainedWorktree?: { path: string } });
    expect(failure.message).toContain("could not be removed automatically");
    expect(failure.message).toContain("/tmp/checkout");
    expect(failure.retainedWorktree).toMatchObject({ path: "/tmp/checkout" });
  });

  it("keeps the checkout when a session already exists for the key", async () => {
    const fixture = deps();
    const client = fixture.client as typeof fixture.client & { launchLinkedSession: (request: any) => Promise<{ sessionKey: string }> };
    const key = (await client.launchLinkedSession(launchRequest)).sessionKey;
    fixture.runs.mockRejectedValueOnce(new Error("run rejected"));
    fixture.release.mockClear();
    fixture.removeIfLossless.mockClear();
    await expect(client.launchLinkedSession(launchRequest)).rejects.toMatchObject({ sessionKey: key });
    expect(fixture.release).not.toHaveBeenCalled();
    expect(fixture.removeIfLossless).not.toHaveBeenCalled();
  });

  it("keeps the checkout when the session lookup itself fails", async () => {
    const fixture = deps();
    fixture.runs.mockRejectedValueOnce(new Error("run rejected"));
    (fixture.api.agent.session as any).getSessionEntryAsync = async () => { throw new Error("store unavailable"); };
    const client = createSchedulerRuntimeClient({ runtime: fixture.api, repository: { body: vi.fn(), write: vi.fn() } as any, workspaceRoot: () => "/repo" }) as any;
    await expect(client.launchLinkedSession(launchRequest)).rejects.toMatchObject({ stage: "create" });
    expect(fixture.removeIfLossless).not.toHaveBeenCalled();
  });

  it("still reports a worktree creation failure before any session work", async () => {
    const fixture = deps();
    fixture.create.mockRejectedValueOnce(new Error("name in use"));
    const client = fixture.client as typeof fixture.client & { launchLinkedSession: (request: any) => Promise<{ sessionKey: string }> };
    await expect(client.launchLinkedSession(launchRequest)).rejects.toMatchObject({ stage: "create", message: "name in use" });
    expect(fixture.runs).not.toHaveBeenCalled();
  });

  it("recovers a stale managed worktree reservation like Start", async () => {
    const fixture = deps();
    const gone = "agent:programador:factory:gone";
    const gatewayRequest = vi.fn(async (method: string, params?: unknown) => {
      if (method === "sessions.describe") return { session: null };
      if (method === "worktrees.list") {
        return {
          worktrees: [{
            id: "wt-ob-1",
            name: "ob-1",
            path: "/tmp/stale",
            branch: "openclaw/ob-1",
            baseRef: "main",
            ownerKind: "session",
            ownerId: gone,
          }],
        };
      }
      if (method === "factory.viewer.worktrees.inspect") {
        expect(params).toMatchObject({
          workspaceId: "factory",
          worktree: "/tmp/stale",
          branch: "openclaw/ob-1",
          baseRef: "main",
        });
        return { ok: true, currentBranch: "openclaw/ob-1", dirty: false, ahead: 0 };
      }
      if (method === "worktrees.remove") return { removed: true, snapshotRef: "refs/openclaw/snapshots/clean-v1/wt-ob-1" };
      throw new Error(`unexpected ${method}`);
    });
    fixture.api.gateway = { request: gatewayRequest };
    fixture.create.mockRejectedValueOnce(new Error(
      `worktree name is already in use by session ${gone}: ob-1; choose an unused name, or omit it to generate one.`,
    ));
    const client = fixture.client as typeof fixture.client & { launchLinkedSession: (request: any) => Promise<{ sessionKey: string }> };

    const result = await client.launchLinkedSession(launchRequest);

    expect(fixture.create).toHaveBeenCalledTimes(2);
    expect(gatewayRequest).toHaveBeenCalledWith("worktrees.remove", { id: "wt-ob-1" });
    expect(fixture.runs).toHaveBeenCalledWith(expect.objectContaining({ sessionKey: result.sessionKey, cwd: "/tmp/checkout" }));
    expect(fixture.repository.write).toHaveBeenCalledWith("factory", expect.objectContaining({
      kind: "comment",
      id: "ob-1",
      text: expect.stringContaining("PROGRESS: TEXT: Released stale managed worktree"),
    }));
  });

  it("does not recover a stale reservation when its checkout has unintegrated work", async () => {
    const fixture = deps();
    const gone = "agent:programador:factory:gone";
    const gatewayRequest = vi.fn(async (method: string) => {
      if (method === "sessions.describe") return { session: null };
      if (method === "worktrees.list") {
        return {
          worktrees: [{
            id: "wt-ob-1", name: "ob-1", path: "/tmp/stale", branch: "openclaw/ob-1",
            baseRef: "main", ownerKind: "session", ownerId: gone,
          }],
        };
      }
      if (method === "factory.viewer.worktrees.inspect") {
        return { ok: true, currentBranch: "openclaw/ob-1", dirty: false, ahead: 3 };
      }
      if (method === "worktrees.remove") throw new Error("must not remove");
      throw new Error(`unexpected ${method}`);
    });
    fixture.api.gateway = { request: gatewayRequest };
    fixture.create.mockRejectedValueOnce(new Error(
      `worktree name is already in use by session ${gone}: ob-1; choose an unused name, or omit it to generate one.`,
    ));
    const client = fixture.client as typeof fixture.client & { launchLinkedSession: (request: any) => Promise<{ sessionKey: string }> };

    const failure = await client.launchLinkedSession(launchRequest).catch((error: unknown) => error as Error);
    expect(failure.message).toContain("3 commits beyond");
    expect(fixture.create).toHaveBeenCalledTimes(1);
    expect(gatewayRequest.mock.calls.some(([method]) => method === "worktrees.remove")).toBe(false);
  });

  it("leaves run state unknown when waiting cannot prove idleness", async () => {
    const fixture = deps();
    fixture.entries.set("agent:programador:factory:test", {
      sessionId: "session:1",
      pluginExtensions: { factory: { ticket: { schedulerRunId: "run:1" } } },
    });
    fixture.waitForRun.mockRejectedValueOnce(new Error("run registry unavailable"));
    const result = await fixture.client.request<any>("sessions.describe", { key: "agent:programador:factory:test" });
    expect(result.session.hasActiveRun).toBeUndefined();
  });

  it("prefers the session's latest manual run over a stale scheduler run id", async () => {
    const fixture = deps();
    fixture.entries.set("agent:programador:factory:test", {
      sessionId: "session:1",
      lastRunId: "run:manual-latest",
      pluginExtensions: { factory: { ticket: { schedulerRunId: "run:scheduler-old" } } },
    });
    fixture.waitForRun.mockImplementation(async ({ runId }: { runId: string }) => ({
      status: runId === "run:manual-latest" ? "running" : "ok",
    }));

    const result = await fixture.client.request<any>("sessions.describe", {
      key: "agent:programador:factory:test",
    });

    expect(fixture.waitForRun).toHaveBeenCalledWith({ runId: "run:manual-latest", timeoutMs: 1 });
    expect(result.session.hasActiveRun).toBe(true);
  });

  it("restores and archives only the fenced session incarnation", async () => {
    const fixture = deps();
    fixture.entries.set("agent:programador:factory:test", {
      sessionId: "session:1", archivedAt: 1,
      lifecycleRevision: "revision:1",
      worktree: {
        id: "worktree-1",
        branch: "openclaw/published",
        repoRoot: "/repo",
        canonicalWorkspaceDir: "/repo",
      },
      pluginExtensions: { factory: { ticket: { ticketId: "ob-1", role: "primary" } } },
    });
    await fixture.client.request("sessions.patch", {
      key: "agent:programador:factory:test", expectedSessionId: "session:1", archived: false,
      category: "factory",
    });
    expect(fixture.entries.get("agent:programador:factory:test")?.archivedAt).toBeUndefined();
    expect(fixture.entries.get("agent:programador:factory:test")?.category).toBe("factory");
    expect(fixture.entries.get("agent:programador:factory:test")).toMatchObject({
      worktree: { id: "worktree-1", branch: "openclaw/published" },
      pluginExtensions: { factory: { ticket: { ticketId: "ob-1", role: "primary" } } },
    });

    await fixture.client.request("sessions.patch", {
      key: "agent:programador:factory:test", expectedSessionId: "session:other", archived: true,
    });
    expect(fixture.entries.get("agent:programador:factory:test")?.archivedAt).toBeUndefined();

    await fixture.client.request("sessions.patch", {
      key: "agent:programador:factory:test",
      expectedSessionId: "session:1",
      expectedLifecycleRevision: "revision:old",
      archived: true,
    });
    expect(fixture.entries.get("agent:programador:factory:test")?.archivedAt).toBeUndefined();
  });
});
