import { describe, expect, it, vi } from "vitest";
import { resolveTicketSession } from "./session-launch.ts";

const legacy = (ticketId: string, extra: Record<string, unknown> = {}) => ({
  key: `session:${ticketId}`, hasActiveRun: false, ...extra,
  pluginExtensions: [{ pluginId: "factory", namespace: "ticket", value: {
    schemaVersion: 1, workspaceId: "test-workspace", ticketId, role: "primary", startedAt: "",
  } }],
});

function fixture(list: () => unknown) {
  const calls: Array<{ method: string; params: any }> = [];
  const restored = new Set<string>();
  const request = vi.fn(async (method: string, params: any = {}) => {
    calls.push({ method, params });
    if (method === "sessions.patch") restored.add(String(params.key));
    if (method === "sessions.list") {
      const result = list() as { sessions?: Array<Record<string, unknown>> };
      return Array.isArray(result?.sessions)
        ? { ...result, sessions: result.sessions.map((session) => restored.has(String(session.key))
            ? { ...session, archived: false }
            : session) }
        : result;
    }
    if (method === "sessions.create") return { sessionKey: "created" };
    return {};
  });
  const input = {
    client: { request }, agentId: "test-agent", workspaceId: "test-workspace", ticketId: "test-1",
    title: "Example", resumeMessage: "resume", createMessage: "start",
    idempotencyKey: "factory-start:test-workspace:test-1", allowInconclusiveStart: true,
    link: { launchSource: "manual" as const, startedAt: "" },
  };
  return { input, calls };
}

describe("manual Start discovery fallback", () => {
  it("ignores an unrelated legacy link and creates", async () => {
    const { input } = fixture(() => ({ sessions: [legacy("other")] }));
    expect((await resolveTicketSession(input)).resolution).toBe("created");
  });
  it("reuses a matching legacy link without inventing provenance", async () => {
    const { input, calls } = fixture(() => ({ sessions: [legacy("test-1")] }));
    expect((await resolveTicketSession(input)).resolution).toBe("resumed");
    expect(calls.some(c => c.method === "sessions.create")).toBe(false);
  });
  it("restores a matching archived legacy link", async () => {
    const { input } = fixture(() => ({ sessions: [legacy("test-1", { archived: true, sessionId: "id" })] }));
    expect((await resolveTicketSession(input)).resolution).toBe("restored");
  });
  it("waits for an accepted restore to converge before prompting", async () => {
    let patched = false;
    let verificationReads = 0;
    const calls: string[] = [];
    const { input } = fixture(() => ({}));
    const request = vi.fn(async (method: string) => {
      calls.push(method);
      if (method === "sessions.list") {
        if (!patched) return { sessions: [legacy("test-1", { archived: true, sessionId: "id" })] };
        verificationReads += 1;
        return { sessions: [legacy("test-1", {
          archived: verificationReads < 2,
          sessionId: "id",
        })] };
      }
      if (method === "sessions.patch") patched = true;
      return {};
    });
    await expect(resolveTicketSession({ ...input, client: { request } })).resolves.toMatchObject({
      resolution: "restored",
    });
    expect(verificationReads).toBeGreaterThanOrEqual(2);
    expect(calls.at(-1)).toBe("sessions.send");
  });
  it.each([
    ["unreadable", () => { throw new Error("offline"); }],
    ["incomplete", () => ({ sessions: [], hasMore: true })],
    ["opaque", () => ({ sessions: [{ key: "opaque", rowMode: "compact" }] })],
  ])("creates with a stable key for %s discovery", async (_name, list) => {
    const { input, calls } = fixture(list);
    await resolveTicketSession(input);
    expect(calls.find(c => c.method === "sessions.create")?.params.idempotencyKey).toBe(input.idempotencyKey);
  });
  it("does not bypass known duplicate links on a partial listing", async () => {
    let page = 0;
    const { input } = fixture(() => ++page === 1
      ? { sessions: [legacy("test-1"), legacy("test-1", { key: "other" })], hasMore: true }
      : (() => { throw new Error("offline"); })());
    await expect(resolveTicketSession(input)).rejects.toMatchObject({ code: "AMBIGUOUS_LINK" });
  });
  it("retries an uncertain creation with the same creation key and label", async () => {
    const creates: Array<{ label: string; idempotencyKey: string }> = [];
    const request = vi.fn(async (method: string, params: any = {}) => {
      if (method === "sessions.list") throw new Error("offline");
      if (method === "sessions.create") {
        creates.push(params);
        if (creates.length === 1) throw new Error("response lost");
        return { sessionKey: "created-once" };
      }
      return {};
    });
    const { input } = fixture(() => ({}));
    const retry = { ...input, client: { request } };
    await expect(resolveTicketSession(retry)).rejects.toThrow("response lost");
    await expect(resolveTicketSession(retry)).resolves.toMatchObject({ sessionKey: "created-once" });
    expect(creates).toHaveLength(2);
    expect(creates[0].idempotencyKey).toBe(creates[1].idempotencyKey);
    expect(creates[0].label).toBe(creates[1].label);
  });
  it("keeps strict discovery for scheduler callers", async () => {
    const { input } = fixture(() => { throw new Error("offline"); });
    await expect(resolveTicketSession({ ...input, allowInconclusiveStart: false, link: { ...input.link, launchSource: "scheduler" } })).rejects.toMatchObject({ code: "LINK_UNKNOWN" });
  });
});

describe("integration parent resolution", () => {
  const integratorInput = {
    agentId: "integrator",
    workspaceId: "test-workspace",
    ticketId: "test-1",
    title: "Example",
    resumeMessage: "integrate",
    createMessage: "integrate",
    idempotencyKey: "integration:test-1",
    link: { launchSource: "scheduler" as const, role: "integrator" as const, startedAt: "" },
    parentSession: {
      expectedSessionKey: "agent:implementer:primary",
      state: "present" as const,
    },
  };

  it("creates below the live primary from the complete cross-agent index", async () => {
    const request = vi.fn(async (method: string, params: any = {}) => {
      if (method === "sessions.list") {
        expect(params.agentId).toBeUndefined();
        return { sessions: [legacy("test-1", {
          key: "agent:implementer:primary",
        })] };
      }
      if (method === "sessions.create") return { sessionKey: "agent:integrator:new" };
      return {};
    });
    await resolveTicketSession({ ...integratorInput, client: { request } });
    expect(request).toHaveBeenCalledWith("sessions.create", expect.objectContaining({
      parentSessionKey: "agent:implementer:primary",
    }));
  });

  it("restores the exact archived parent before creating the integrator", async () => {
    const parent = legacy("test-1", {
      key: "agent:implementer:primary", sessionId: "primary-id", archived: true,
      spawnedCwd: "/repo/test-1", worktree: { repoRoot: "/repo", branch: "openclaw/test-1" },
    });
    const request = vi.fn(async (method: string, params: any = {}) => {
      if (method === "sessions.list") return { sessions: [parent] };
      if (method === "sessions.patch") {
        expect(params).toMatchObject({
          key: "agent:implementer:primary", expectedSessionId: "primary-id", archived: false,
        });
        parent.archived = false;
        return {};
      }
      if (method === "sessions.create") {
        expect(params).toMatchObject({ parentSessionKey: "agent:implementer:primary" });
        return { sessionKey: "agent:integrator:new" };
      }
      return {};
    });
    await expect(resolveTicketSession({
      ...integratorInput, workdir: "/repo/test-1", client: { request },
    })).resolves.toMatchObject({ sessionKey: "agent:integrator:new", resolution: "created" });
    expect(request.mock.calls.filter(([method]) => method === "sessions.patch")).toHaveLength(1);
    expect(request.mock.calls.filter(([method]) => method === "sessions.create")).toHaveLength(1);
  });

  it("reconciles a lost archived-parent restore response without a duplicate restore", async () => {
    const parent = legacy("test-1", {
      key: "agent:implementer:primary", sessionId: "primary-id", archived: true,
      spawnedCwd: "/repo/test-1", worktree: { repoRoot: "/repo", branch: "openclaw/test-1" },
    });
    const request = vi.fn(async (method: string) => {
      if (method === "sessions.list") return { sessions: [parent] };
      if (method === "sessions.patch") {
        parent.archived = false;
        throw new Error("response lost");
      }
      if (method === "sessions.create") return { sessionKey: "agent:integrator:new" };
      return {};
    });
    await expect(resolveTicketSession({
      ...integratorInput, workdir: "/repo/test-1", client: { request },
    })).resolves.toMatchObject({ resolution: "created" });
    expect(request.mock.calls.filter(([method]) => method === "sessions.patch")).toHaveLength(1);
    expect(request.mock.calls.filter(([method]) => method === "sessions.create")).toHaveLength(1);
  });

  it("surfaces a refused archived-parent restore without creating an integrator", async () => {
    const parent = legacy("test-1", {
      key: "agent:implementer:primary", sessionId: "primary-id", archived: true,
      spawnedCwd: "/repo/test-1", worktree: { repoRoot: "/repo", branch: "openclaw/test-1" },
    });
    const request = vi.fn(async (method: string) => {
      if (method === "sessions.list") return { sessions: [parent] };
      if (method === "sessions.patch") throw new Error("restore refused");
      throw new Error(`unexpected ${method}`);
    });
    await expect(resolveTicketSession({
      ...integratorInput, workdir: "/repo/test-1", client: { request },
    })).rejects.toMatchObject({ code: "SESSION_RESTORE_FAILED" });
    expect(parent.archived).toBe(true);
    expect(request.mock.calls.some(([method]) => method === "sessions.create")).toBe(false);
  });

  it("creates a reviewer below the same live primary from the complete index", async () => {
    const request = vi.fn(async (method: string, params: any = {}) => {
      if (method === "sessions.list") {
        expect(params.agentId).toBeUndefined();
        return { sessions: [legacy("test-1", {
          key: "agent:implementer:primary",
        })] };
      }
      if (method === "sessions.create") return { sessionKey: "agent:reviewer:new" };
      return {};
    });
    await resolveTicketSession({
      ...integratorInput,
      agentId: "reviewer",
      link: { ...integratorInput.link, role: "reviewer" },
      client: { request },
    });
    expect(request).toHaveBeenCalledWith("sessions.create", expect.objectContaining({
      parentSessionKey: "agent:implementer:primary",
    }));
  });

  it("blocks a changed parent before creating a reviewer", async () => {
    const request = vi.fn(async (method: string) => {
      if (method === "sessions.list") return { sessions: [legacy("test-1", {
        key: "agent:implementer:replacement",
      })] };
      throw new Error(`unexpected ${method}`);
    });
    await expect(resolveTicketSession({
      ...integratorInput,
      agentId: "reviewer",
      link: { ...integratorInput.link, role: "reviewer" },
      client: { request },
    })).rejects.toMatchObject({ code: "PARENT_SESSION_CHANGED" });
    expect(request.mock.calls.some(([method]) => method === "sessions.create")).toBe(false);
  });

  it("blocks reuse of an existing reviewer after its retained parent changes", async () => {
    const request = vi.fn(async (method: string) => {
      if (method === "sessions.list") return { sessions: [
        legacy("test-1", { key: "agent:implementer:replacement" }),
        {
          key: "agent:reviewer:existing", hasActiveRun: false,
          parentSessionKey: "agent:implementer:replacement",
          pluginExtensions: [{ pluginId: "factory", namespace: "ticket", value: {
            schemaVersion: 1, workspaceId: "test-workspace", ticketId: "test-1",
            role: "reviewer", startedAt: "",
          } }],
        },
      ] };
      throw new Error(`unexpected ${method}`);
    });
    await expect(resolveTicketSession({
      ...integratorInput,
      agentId: "reviewer",
      link: { ...integratorInput.link, role: "reviewer" },
      client: { request },
    })).rejects.toMatchObject({ code: "PARENT_SESSION_CHANGED" });
    expect(request.mock.calls.some(([method]) => method === "sessions.send")).toBe(false);
    expect(request.mock.calls.some(([method]) => method === "chat.send")).toBe(false);
  });

  it("refuses reuse of an orphaned retained reviewer", async () => {
    const request = vi.fn(async (method: string) => {
      if (method === "sessions.list") return { sessions: [
        legacy("test-1", { key: "agent:implementer:primary" }),
        {
          key: "agent:reviewer:existing", hasActiveRun: false,
          pluginExtensions: [{ pluginId: "factory", namespace: "ticket", value: {
            schemaVersion: 1, workspaceId: "test-workspace", ticketId: "test-1",
            role: "reviewer", startedAt: "",
          } }],
        },
      ] };
      return {};
    });
    await expect(resolveTicketSession({
      ...integratorInput,
      agentId: "reviewer",
      link: { ...integratorInput.link, role: "reviewer" },
      client: { request },
    })).rejects.toMatchObject({ code: "PARENT_SESSION_MISSING" });
    expect(request.mock.calls.some(([method]) => method === "chat.send")).toBe(false);
  });

  it("repairs an orphaned retained reviewer before backend-runtime reuse", async () => {
    const reviewer = {
      key: "agent:reviewer:existing", hasActiveRun: false,
      pluginExtensions: [{ pluginId: "factory", namespace: "ticket", value: {
        schemaVersion: 1, workspaceId: "test-workspace", ticketId: "test-1",
        role: "reviewer", startedAt: "",
      } }],
    };
    const request = vi.fn(async (method: string) => {
      if (method === "sessions.list") return { sessions: [
        legacy("test-1", { key: "agent:implementer:primary" }), reviewer,
      ] };
      return {};
    });
    const reconcileParentSession = vi.fn(async ({ sessionKey, parentSessionKey }: any) => {
      Object.assign(reviewer, { key: sessionKey, parentSessionKey });
    });
    await expect(resolveTicketSession({
      ...integratorInput,
      agentId: "reviewer",
      link: { ...integratorInput.link, role: "reviewer" },
      client: { request, reconcileParentSession },
    })).resolves.toMatchObject({ sessionKey: "agent:reviewer:existing", resolution: "resumed" });
    expect(reconcileParentSession).toHaveBeenCalledTimes(1);
    expect(reconcileParentSession).toHaveBeenCalledWith({
      agentId: "reviewer",
      sessionKey: "agent:reviewer:existing",
      parentSessionKey: "agent:implementer:primary",
    });
  });

  it("ignores an unrelated malformed link in the cross-agent index", async () => {
    const request = vi.fn(async (method: string) => {
      if (method === "sessions.list") return { sessions: [
        legacy("test-1", { key: "agent:implementer:primary" }),
        {
          key: "agent:other:unrelated",
          label: "other-1 · Other ticket",
          pluginExtensions: [{ pluginId: "factory", namespace: "ticket", value: { schemaVersion: 999 } }],
        },
      ] };
      if (method === "sessions.create") return { sessionKey: "agent:integrator:new" };
      return {};
    });
    await resolveTicketSession({ ...integratorInput, client: { request } });
    expect(request).toHaveBeenCalledWith("sessions.create", expect.objectContaining({
      parentSessionKey: "agent:implementer:primary",
    }));
  });

  it("blocks a malformed row labelled for this ticket", async () => {
    const request = vi.fn(async (method: string) => {
      if (method === "sessions.list") return { sessions: [
        legacy("test-1", { key: "agent:implementer:primary" }),
        {
          key: "agent:other:ambiguous",
          label: "test-1 · Example",
          pluginExtensions: [{ pluginId: "factory", namespace: "ticket", value: { schemaVersion: 999 } }],
        },
      ] };
      throw new Error(`unexpected ${method}`);
    });
    await expect(resolveTicketSession({ ...integratorInput, client: { request } }))
      .rejects.toMatchObject({ code: "LINK_UNKNOWN" });
  });

  it("falls back to top level only after a complete listing confirms deletion", async () => {
    const request = vi.fn(async (method: string) => {
      if (method === "sessions.list") return { sessions: [] };
      if (method === "sessions.create") return { sessionKey: "agent:integrator:new" };
      return {};
    });
    await resolveTicketSession({
      ...integratorInput,
      parentSession: { ...integratorInput.parentSession, state: "confirmed_absent" },
      client: { request },
    });
    expect(request).toHaveBeenCalledWith("sessions.create", expect.not.objectContaining({
      parentSessionKey: expect.anything(),
    }));
  });

  it("re-resolves when the parent disappears during Gateway creation", async () => {
    let list = 0;
    const creates: any[] = [];
    const request = vi.fn(async (method: string, params: any = {}) => {
      if (method === "sessions.list") {
        list += 1;
        return list === 1
          ? { sessions: [legacy("test-1", { key: "agent:implementer:primary" })] }
          : { sessions: [] };
      }
      if (method === "sessions.create") {
        creates.push(params);
        if (creates.length === 1) throw new Error("unknown parent session");
        return { sessionKey: "agent:integrator:new" };
      }
      return {};
    });
    await resolveTicketSession({ ...integratorInput, client: { request } });
    expect(creates).toHaveLength(2);
    expect(creates[0]).toHaveProperty("parentSessionKey", "agent:implementer:primary");
    expect(creates[1]).not.toHaveProperty("parentSessionKey");
    expect(creates[1].idempotencyKey).toBe(creates[0].idempotencyKey);
  });

  it.each([
    ["unreadable", () => { throw new Error("offline"); }],
    ["incomplete", () => ({ sessions: [], hasMore: true })],
    ["ambiguous", () => ({ sessions: [
      legacy("test-1", { key: "agent:implementer:primary" }),
      legacy("test-1", { key: "agent:implementer:other" }),
    ] })],
  ])("blocks %s parent state instead of treating it as absence", async (_name, list) => {
    const request = vi.fn(async (method: string) => {
      if (method === "sessions.list") return list();
      throw new Error(`unexpected ${method}`);
    });
    await expect(resolveTicketSession({ ...integratorInput, client: { request } }))
      .rejects.toBeInstanceOf(Error);
    expect(request.mock.calls.some(([method]) => method === "sessions.create")).toBe(false);
  });

  it("retains an existing integrator without reparenting it", async () => {
    const request = vi.fn(async (method: string) => {
      if (method === "sessions.list") return { sessions: [
        legacy("test-1", { key: "agent:implementer:primary" }),
        {
          key: "agent:integrator:existing", hasActiveRun: false,
          parentSessionKey: "agent:implementer:primary",
          pluginExtensions: [{ pluginId: "factory", namespace: "ticket", value: {
            schemaVersion: 1, workspaceId: "test-workspace", ticketId: "test-1",
            role: "integrator", startedAt: "",
          } }],
        },
      ] };
      return {};
    });
    await expect(resolveTicketSession({ ...integratorInput, client: { request } }))
      .resolves.toMatchObject({ sessionKey: "agent:integrator:existing", resolution: "resumed" });
    expect(request.mock.calls.some(([method]) => method === "sessions.create")).toBe(false);
    expect(request.mock.calls.some(([method]) => method === "sessions.patch")).toBe(false);
  });
});
