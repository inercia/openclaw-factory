import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { registerFactoryViewerGateway } from "./register.ts";
import { ReadPathMetrics } from "../store/read-path-metrics.ts";
import { repositoryFor } from "../test-support/repository.ts";
import { LIST, hostFor, call, dependencies, resolution, setup } from "./fixtures.test-support.ts";

function sourceFiles(root: string): string[] {
  return readdirSync(root).flatMap((name) => {
    const path = join(root, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return /\.(?:ts|tsx)$/.test(name) && !/\.test\./.test(name) ? [path] : [];
  });
}

it("registers every Factory gateway method called by plugin source", () => {
  const { registered } = setup({
    writes: { enabled: true, allowDelete: true, repairAssignees: true, workspaces: ["alpha"] },
    writer: { write: async () => ({ ok: true, value: null, durationMs: 1 }) },
    repair: { request: async () => ({ ok: true }), log: () => {} },
    scheduler: { enabled: true, capacity: 1, pollIntervalMs: 1000 },
    schedulerControl: {
      status: () => ({ state: "idle" }),
      start: async () => ({ state: "idle" }),
      pause: async () => ({ state: "paused" }),
      checkAutomation: async () => ({ state: "idle" }),
    },
    dashboard: {
      read: async () => resolution({}),
      update: async () => resolution({}),
    },
    sessionClaim: { acquire: async () => ({ held: false, release: async () => {} }) },
  });
  const repositoryRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
  const called = new Set<string>();
  const files = [
    ...sourceFiles(join(repositoryRoot, "browser")),
    ...sourceFiles(join(repositoryRoot, "src")),
  ];
  for (const file of files) {
    const source = readFileSync(file, "utf8");
    for (const match of source.matchAll(/["'`](factory\.(?:viewer|write|scheduler)\.[A-Za-z0-9_.]+)["'`]/g)) {
      if (match[1]) called.add(match[1]);
    }
  }
  const available = new Set(registered.map((entry) => entry.method));
  expect([...called].sort().filter((method) => !available.has(method))).toEqual([]);
});

it("returns dispatcher partial and failed states without converting them to errors", async () => {
  let state: "partial" | "failed" = "partial";
  const { registered } = setup({
    writes: { enabled: true, allowDelete: false, workspaces: ["alpha"] },
    writer: { write: async () => ({ ok: true, value: null, durationMs: 1 }) },
    phaseDispatcher: {
      dispatch: async (request) => ({
        state,
        workspaceId: request.workspaceId,
        ticketId: request.ticketId,
        phase: request.phase,
        episode: "episode:1",
        role: "primary" as const,
        ...(state === "partial" ? { sessionKey: "agent:main:factory:ob-1" } : {}),
        code: state === "partial" ? "MESSAGE_FAILED" : "AMBIGUOUS_LINK",
        reason: state,
      }),
    },
  });
  const partial = await call(registered, "factory.write.ticket.phaseDispatch", {
    workspaceId: "alpha", ticketId: "ob-1", phase: "implementation", initiator: "manual",
  }, ["operator.read", "operator.write", "ws:alpha"]);
  expect(partial).toMatchObject({ ok: true, payload: { state: "partial", code: "MESSAGE_FAILED" } });
  state = "failed";
  const failed = await call(registered, "factory.write.ticket.phaseDispatch", {
    workspaceId: "alpha", ticketId: "ob-1", phase: "implementation", initiator: "manual",
  }, ["operator.read", "operator.write", "ws:alpha"]);
  expect(failed).toMatchObject({ ok: true, payload: { state: "failed", code: "AMBIGUOUS_LINK" } });
});

it("registers no mutation when writes are disabled even if a writer is available", async () => {
  const { registered } = setup({
    writes: { enabled: false, allowDelete: true, workspaces: ["alpha"] },
    writer: { write: async () => ({ ok: true, value: null, durationMs: 1 }) },
  });

  // The gate reads configuration, not the transport: a writer whose backend
  // advertises mutations must not widen a read-only surface.
  expect(registered.filter((entry) => entry.scope === "operator.write")).toEqual([]);
  expect(registered.filter((entry) => entry.method.startsWith("factory.write."))).toEqual([]);
  expect(registered.filter((entry) => entry.method.startsWith("factory.boards."))).toEqual([]);
  expect(registered.map((entry) => entry.method)).not.toContain("factory.viewer.worktrees.source");

  // The capability advertised to the UI follows the same configuration, not
  // the transport, so it cannot render controls whose methods do not exist.
  const response = await call(registered, "factory.viewer.workspaces.list", {});
  expect(response.ok).toBe(true);
  expect((response.payload as { writes: { enabled: boolean } }).writes.enabled).toBe(false);
});

it("registers only versioned read methods with operator.read", () => {
  const { registered } = setup();
  expect(registered.map((entry) => entry.method).sort()).toEqual([
    "factory.viewer.boards.list",
    "factory.viewer.delivery.integration.preview",
    "factory.viewer.delivery.read",
    "factory.viewer.delivery.requirements",
    "factory.viewer.delivery.requirements.bulk",
    "factory.viewer.delivery.sourceCandidates",
    "factory.viewer.delivery.status",
    "factory.viewer.issues.assignCascadePlan",
    "factory.viewer.issues.children",
    "factory.viewer.issues.comments",
    "factory.viewer.issues.read",
    "factory.viewer.issues.resolveLinks",
    "factory.viewer.readPath.stats",
    "factory.viewer.repositories.list",
    "factory.viewer.scheduler.orders",
    "factory.viewer.snapshot.read",
    "factory.viewer.snapshot.refresh",
    "factory.viewer.startup.preflight",
    "factory.viewer.workspaces.list",
    "factory.viewer.worktrees.inspect",
  ]);
  for (const entry of registered) {
    expect(entry.scope).toBe("operator.read");
    expect(entry.method).toMatch(/^factory\.viewer\.[A-Za-z.]+$/);
    expect(entry.method).not.toMatch(/create|update|delete|write|move|claim|close/);
  }
});

it("counts every read RPC and does not count the stats read itself", async () => {
  const metrics = new ReadPathMetrics();
  const { registered } = setup({ readPathMetrics: metrics });

  expect((await call(registered, "factory.viewer.workspaces.list", {})).ok).toBe(true);
  expect((await call(registered, "factory.viewer.workspaces.list", {})).ok).toBe(true);

  const response = await call(registered, "factory.viewer.readPath.stats", {});
  expect(response.ok).toBe(true);
  const payload = response.payload as {
    totalCalls: number;
    totalSuccesses: number;
    totalBusy: number;
    methods: { method: string; calls: number; successes: number; samples: number }[];
  };
  expect(payload.totalCalls).toBe(2);
  expect(payload.totalSuccesses).toBe(2);
  expect(payload.totalBusy).toBe(0);
  expect(payload.methods).toEqual([
    expect.objectContaining({
      method: "factory.viewer.workspaces.list",
      calls: 2,
      successes: 2,
      samples: 2,
    }),
  ]);
});

it("requires operator.write to reset the read-path counters", async () => {
  const metrics = new ReadPathMetrics();
  const { registered } = setup({ readPathMetrics: metrics });
  await call(registered, "factory.viewer.workspaces.list", {});

  const denied = await call(registered, "factory.viewer.readPath.stats", { reset: true });
  expect(denied.ok).toBe(false);
  expect(denied.error?.code).toBe("FORBIDDEN");

  const reset = await call(
    registered,
    "factory.viewer.readPath.stats",
    { reset: true },
    ["operator.read", "operator.write"],
  );
  expect(reset.ok).toBe(true);
  expect((reset.payload as { totalCalls: number }).totalCalls).toBe(0);
});

it("requires operator.read", async () => {
  const { registered } = setup();
  const response = await call(registered, "factory.viewer.workspaces.list", {}, []);
  expect(response.ok).toBe(false);
  expect(response.error?.code).toBe("FORBIDDEN");
  expect(dependencies.reader.listCalls).toEqual([]);
});

it("rejects store-control parameters", async () => {
  const { registered } = setup();
  for (const params of [
    { root: "/srv/other" },
    { workspaceId: "alpha", executable: "/bin/sh" },
    { workspaceId: "alpha", command: "create" },
    { workspaceId: "alpha", actor: "someone" },
    { workspaceId: "alpha", metadata: {} },
    { workspaceId: "alpha", surprise: 1 },
  ]) {
    const response = await call(registered, "factory.viewer.snapshot.read", params, [
      "operator.read",
      "ws:alpha",
    ]);
    expect(response.ok, JSON.stringify(params)).toBe(false);
    expect(response.error?.code).toBe("INVALID_REQUEST");
  }
});

it("denies a workspace outside the caller's authorization", async () => {
  const { registered } = setup();
  const response = await call(
    registered,
    "factory.viewer.snapshot.read",
    { workspaceId: "beta" },
    ["operator.read", "ws:alpha"],
  );
  expect(response.ok).toBe(false);
  expect(response.error?.code).toBe("FORBIDDEN");
  expect(dependencies.reader.listCalls).toEqual([]);
});

it("rechecks authorization after the async read", async () => {
  let allowed = true;
  const { host, registered } = hostFor();
  registerFactoryViewerGateway({
    api: host,
    registry: dependencies.registry,
    snapshots: dependencies.snapshots,
    repository: repositoryFor(dependencies.reader),
    authorizer: {
      allowedWorkspaces: () => (allowed ? ["alpha"] : []),
    },
  });
  dependencies.reader.listImpl = () => {
    allowed = false; // access revoked while the read is in flight
    return LIST;
  };

  const response = await call(registered, "factory.viewer.snapshot.read", { workspaceId: "alpha" });
  expect(response.ok).toBe(false);
  expect(response.error?.code).toBe("FORBIDDEN");
  expect(response.payload).toBeUndefined();
});

it("maps an unconfigured workspace to NOT_FOUND without detail", async () => {
  const { host, registered } = hostFor();
  registerFactoryViewerGateway({
    api: host,
    registry: dependencies.registry,
    snapshots: dependencies.snapshots,
    repository: repositoryFor(dependencies.reader),
    authorizer: { allowedWorkspaces: () => ["ghost"] },
  });
  const response = await call(registered, "factory.viewer.snapshot.read", { workspaceId: "ghost" });
  expect(response.ok).toBe(false);
  expect(response.error?.code).toBe("NOT_FOUND");
  expect(response.error?.message).toBe("Unknown workspace");
  expect(dependencies.reader.listCalls).toEqual([]);
});

it.each(["../alpha", "/tmp/store", "alpha/beta", "Alpha", "alpha."])(
  "rejects path-like or malformed destination %j before any store read",
  async (workspaceId) => {
    const { host, registered } = hostFor();
    registerFactoryViewerGateway({
      api: host,
      registry: dependencies.registry,
      snapshots: dependencies.snapshots,
      repository: repositoryFor(dependencies.reader),
      authorizer: { allowedWorkspaces: () => [workspaceId, "alpha", "beta"] },
    });

    const response = await call(registered, "factory.viewer.snapshot.read", { workspaceId });

    expect(response).toMatchObject({
      ok: false,
      error: { code: "INVALID_REQUEST" },
    });
    expect(JSON.stringify(response)).not.toContain(workspaceId);
    expect(dependencies.reader.listCalls).toEqual([]);
  },
);

it("rejects a removed destination without trying another workspace", async () => {
  const { host, registered } = hostFor();
  registerFactoryViewerGateway({
    api: host,
    registry: dependencies.registry,
    snapshots: dependencies.snapshots,
    repository: repositoryFor(dependencies.reader),
    authorizer: { allowedWorkspaces: () => ["removed", "alpha", "beta"] },
  });

  const response = await call(registered, "factory.viewer.snapshot.read", {
    workspaceId: "removed",
  });

  expect(response).toMatchObject({
    ok: false,
    error: { code: "NOT_FOUND", message: "Unknown workspace" },
  });
  expect(dependencies.reader.listCalls).toEqual([]);
});
