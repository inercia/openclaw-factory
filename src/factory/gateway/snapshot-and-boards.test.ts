import { describe, expect, it, vi } from "vitest";
import { registerFactoryViewerGateway } from "./register.ts";
import { FactoryReadError } from "../store/runner.ts";
import { createCachedFactoryRepository } from "../store/repository.ts";
import { FactorySnapshotService } from "../store/snapshots.ts";
import { repositoryFor } from "../test-support/repository.ts";
import { LIST, scratch, hostFor, call, scopeAuthorizer, dependencies, setup } from "./fixtures.test-support.ts";

function listWithAssignee(assignee: string): unknown {
  return (LIST as Array<Record<string, unknown>>).map((row) =>
    row.id === "fx-b1.1" ? { ...row, assignee } : row,
  );
}

function listWithStatus(status: string): unknown {
  return (LIST as Array<Record<string, unknown>>).map((row) =>
    row.id === "fx-b1.1" ? { ...row, status, updated_at: "2026-11-18T10:00:00Z" } : row,
  );
}

function payloadAssignee(payload: unknown, id: string): unknown {
  const view = payload as {
    boards?: { columns?: { issues?: { id: string; assignee?: unknown }[] }[] }[];
    unfiled?: { id: string; assignee?: unknown }[];
  };
  const issues = [
    ...(view.boards ?? []).flatMap((board) =>
      (board.columns ?? []).flatMap((column) => column.issues ?? []),
    ),
    ...(view.unfiled ?? []),
  ];
  return issues.find((issue) => issue.id === id)?.assignee;
}

it("returns only the authorized caller's board", async () => {
  const { registered } = setup();
  const alphaView = await call(
    registered,
    "factory.viewer.snapshot.read",
    { workspaceId: "alpha" },
    ["operator.read", "ws:alpha"],
  );
  const betaView = await call(
    registered,
    "factory.viewer.snapshot.read",
    { workspaceId: "beta" },
    ["operator.read", "ws:beta"],
  );

  expect(alphaView.ok).toBe(true);
  expect(betaView.ok).toBe(true);
  const alphaPayload = alphaView.payload as { boards: unknown[]; workspaceId: string };
  const betaPayload = betaView.payload as { boards: unknown[]; workspaceId: string };
  expect(alphaPayload.workspaceId).toBe("alpha");
  expect(betaPayload.workspaceId).toBe("beta");
  expect(alphaPayload.boards).toHaveLength(1);
  expect(betaPayload.boards).toHaveLength(0);
});

it("returns snapshot metadata and rows without store internals", async () => {
  const { registered } = setup();
  const response = await call(
    registered,
    "factory.viewer.snapshot.read",
    { workspaceId: "alpha" },
    ["operator.read", "ws:alpha"],
  );
  expect(response.ok).toBe(true);
  const payload = response.payload as Record<string, unknown> & {
    generation: number;
    health: string;
    capturedAt: string;
    boards: { columns: { status: string; issues: { id: string }[] }[] }[];
  };

  expect(payload.schemaVersion).toBe(1);
  expect(payload.workspaceId).toBe("alpha");
  expect(payload.generation).toBe(1);
  expect(payload.health).toBe("ok");
  expect(typeof payload.capturedAt).toBe("string");
  expect(payload.boards[0]!.columns.find((column) => column.status === "open")!.issues).toHaveLength(2);
  expect(payload.boards[0]!.columns.flatMap((column) => column.issues)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        id: "fx-b1.2",
        dependencies: [
          { issueId: "fx-b1.2", dependsOnId: "fx-b1.1", type: "blocks" },
          { issueId: "fx-b1.2", dependsOnId: "fx-b1", type: "parent-child" },
        ],
      }),
    ]),
  );

  const serialized = JSON.stringify(payload);
  expect(serialized).not.toContain(scratch);
  expect(serialized).not.toContain("revision");
  expect(serialized).not.toContain("metadata");
});

it("serves the last good snapshot as stale after a failed read", async () => {
  const { registered } = setup({ readQueueDepth: () => ({ active: 1, queued: 3 }) });
  const scopes = ["operator.read", "ws:alpha"];
  const good = await call(
    registered,
    "factory.viewer.snapshot.read",
    { workspaceId: "alpha" },
    scopes,
  );
  expect(good.ok).toBe(true);
  const boards = (good.payload as { boards: unknown[] }).boards;

  dependencies.reader.listImpl = () => {
    throw new FactoryReadError("timeout", "the store stopped answering");
  };
  await call(registered, "factory.viewer.snapshot.refresh", { workspaceId: "alpha" }, scopes);

  const stale = await call(
    registered,
    "factory.viewer.snapshot.read",
    { workspaceId: "alpha" },
    scopes,
  );
  expect(stale.ok).toBe(true);
  expect(stale.payload).toMatchObject({
    health: "stale",
    lastError: { code: "timeout", message: expect.any(String) },
    repository: { queue: { active: 1, queued: 3 } },
  });
  // The board stays usable: the retained rows are served, not an empty board.
  expect((stale.payload as { boards: unknown[] }).boards).toEqual(boards);
});

it("does not delay snapshot.read while the delivery policy is pending", async () => {
  dependencies.reader.configImpl = () => new Promise(() => undefined);
  const { registered } = setup();

  const response = await call(
    registered,
    "factory.viewer.snapshot.read",
    { workspaceId: "alpha" },
    ["operator.read", "ws:alpha"],
  );

  expect(response.ok).toBe(true);
  expect(response.payload).toMatchObject({
    source: "live",
    deliveryError: { code: "BUSY" },
  });
  expect(dependencies.reader.configCalls).toBe(1);
});

it("serves the delivery policy across repeated snapshots without a config read per read", async () => {
  let clock = 1_000;
  dependencies.reader.configImpl = () => ({
    "custom.delivery.schema_version": "1",
    "custom.delivery.integration_mode": "direct_merge",
    "custom.delivery.target_branch": "main",
    "custom.delivery.review.required": "false",
    "custom.delivery.review.reviewer": "either",
    "custom.delivery.review.independent": "false",
    "custom.delivery.cleanup.after_integration": "manual",
  });
  const repository = createCachedFactoryRepository(repositoryFor(dependencies.reader), {
    now: () => clock,
    deliveryTtlMs: 60_000,
  });
  const { registered } = setup({ repository });
  const scopes = ["operator.read", "ws:alpha"];

  const cold = await call(
    registered,
    "factory.viewer.snapshot.read",
    { workspaceId: "alpha" },
    scopes,
  );
  expect(cold.payload).toMatchObject({ deliveryError: { code: "BUSY" } });
  await vi.waitFor(() => expect(dependencies.reader.configCalls).toBe(1));

  for (let index = 0; index < 10; index += 1) {
    clock += 1_000;
    const response = await call(
      registered,
      "factory.viewer.snapshot.read",
      { workspaceId: "alpha" },
      scopes,
    );
    expect(response.payload).not.toHaveProperty("deliveryError");
    expect(response.payload).toMatchObject({ delivery: { status: "initialized" } });
  }

  expect(dependencies.reader.configCalls).toBe(1);
});
it("preserves an assignee from a realistic list row through the public snapshot", async () => {
  dependencies.reader.listImpl = () => {
    const rows = structuredClone(LIST) as Array<Record<string, unknown>>;
    rows[1]!.assignee = "fixture-agent";
    return rows;
  };
  const { registered } = setup();
  const response = await call(
    registered,
    "factory.viewer.snapshot.read",
    { workspaceId: "alpha" },
    ["operator.read", "ws:alpha"],
  );

  expect(response.ok).toBe(true);
  const payload = response.payload as {
    boards: { columns: { issues: { id: string; assignee?: string }[] }[] }[];
  };
  const row = payload.boards[0]!.columns.flatMap((column) => column.issues).find(
    (issue) => issue.id === "fx-b1.1",
  );
  expect(row).toMatchObject({ id: "fx-b1.1", assignee: "fixture-agent" });
});

it("returns board summaries with counts only", async () => {
  const { registered } = setup();
  const response = await call(
    registered,
    "factory.viewer.boards.list",
    { workspaceId: "alpha" },
    ["operator.read", "ws:alpha"],
  );
  expect(response.ok).toBe(true);
  const payload = response.payload as { boards: Record<string, unknown>[] };
  const columns = payload.boards[0]!.columns as { status: string; count: number }[];
  expect(payload.boards[0]!.key).toBe("example-board");
  expect(columns.find((column) => column.status === "open")?.count).toBe(2);
  expect(payload.boards[0]).not.toHaveProperty("issues");
});

it("refreshes the cache and returns metadata only", async () => {
  const { registered } = setup();
  await call(registered, "factory.viewer.snapshot.read", { workspaceId: "alpha" }, [
    "operator.read",
    "ws:alpha",
  ]);
  const response = await call(
    registered,
    "factory.viewer.snapshot.refresh",
    { workspaceId: "alpha" },
    ["operator.read", "ws:alpha"],
  );
  expect(response.ok).toBe(true);
  const payload = response.payload as Record<string, unknown>;
  expect(payload.generation).toBe(2);
  expect(payload).not.toHaveProperty("boards");
  expect(payload).not.toHaveProperty("unfiled");
});

it("publishes the authoritative status when the repository list cache is stale", async () => {
  dependencies.reader.listImpl = () => listWithStatus("ready_to_integrate");
  const repository = createCachedFactoryRepository(repositoryFor(dependencies.reader));
  await repository.read("alpha", { command: "list" });
  await repository.read("alpha", { command: "list" });
  const snapshots = new FactorySnapshotService({
    registry: dependencies.registry,
    reader: repository,
  });
  const { registered } = setup({ repository, snapshots });
  const scopes = ["operator.read", "ws:alpha"];

  try {
    dependencies.reader.listImpl = () => listWithStatus("closed");
    const refreshed = await call(
      registered,
      "factory.viewer.snapshot.refresh",
      { workspaceId: "alpha" },
      scopes,
    );
    expect(refreshed).toMatchObject({
      ok: true,
      payload: { health: "ok", generation: 1, source: "live" },
    });

    const response = await call(
      registered,
      "factory.viewer.snapshot.read",
      { workspaceId: "alpha" },
      scopes,
    );
    const payload = response.payload as {
      boards: { columns: { issues: { id: string; status: string }[] }[] }[];
    };
    const issue = payload.boards
      .flatMap((board) => board.columns)
      .flatMap((column) => column.issues)
      .find((row) => row.id === "fx-b1.1");

    expect(issue?.status).toBe("closed");
    expect(dependencies.reader.listCalls).toEqual(["alpha", "alpha"]);
  } finally {
    await snapshots.stop();
  }
});

it("invalidates the snapshot after a successful write", async () => {
  const { host, registered } = hostFor();
  dependencies.reader.listImpl = () => listWithAssignee("");
  const writer = {
    write: async () => {
      dependencies.reader.listImpl = () => listWithAssignee("programador");
      return { ok: true as const, value: null, durationMs: 1 };
    },
  };
  registerFactoryViewerGateway({
    api: host,
    registry: dependencies.registry,
    snapshots: dependencies.snapshots,
    repository: repositoryFor(dependencies.reader),
    authorizer: scopeAuthorizer,
    writes: { enabled: true, allowDelete: false, workspaces: ["alpha"] },
    writer,
  });

  const before = await call(
    registered,
    "factory.viewer.snapshot.read",
    { workspaceId: "alpha" },
    ["operator.read", "ws:alpha"],
  );
  expect(payloadAssignee(before.payload, "fx-b1.1")).toBeUndefined();
  const readsBefore = dependencies.reader.listCalls.length;

  const assigned = await call(
    registered,
    "factory.write.issue.assign",
    {
      workspaceId: "alpha",
      issueId: "fx-b1.1",
      assignee: "programador",
      expectedAssignee: "",
    },
    ["operator.write", "ws:alpha"],
  );
  expect(assigned.ok).toBe(true);

  const after = await call(
    registered,
    "factory.viewer.snapshot.read",
    { workspaceId: "alpha" },
    ["operator.read", "ws:alpha"],
  );
  expect(dependencies.reader.listCalls.length).toBe(readsBefore + 1);
  expect(payloadAssignee(after.payload, "fx-b1.1")).toBe("programador");
});

describe("board writes", () => {
  const boardRow = (overrides: Record<string, unknown> = {}) => ({
    id: "fx-board",
    title: "Operations",
    issue_type: "epic",
    status: "open",
    priority: 2,
    labels: ["openclaw:board"],
    dependency_count: 0,
    dependent_count: 0,
    comment_count: 0,
    created_at: "2026-11-20T10:00:00Z",
    updated_at: "2026-11-20T10:00:00Z",
    metadata: {
      openclawFactory: {
        kind: "board",
        schemaVersion: 1,
        board: { key: "ops", icon: "rocket", color: "blue" },
      },
    },
    ...overrides,
  });

  it("creates a board with a fresh key and reads it back as presentation data", async () => {
    const writes: unknown[] = [];
    let rows: unknown = [];
    dependencies.reader.listImpl = () => rows;
    const { registered } = setup({
      writes: { enabled: true, allowDelete: false, workspaces: ["alpha"] },
      writer: {
        write: async (_workspaceId, request) => {
          writes.push(request);
          if ((request as { kind?: string }).kind === "boardCreate") rows = [boardRow()];
          return { ok: true, value: null, durationMs: 1 };
        },
      },
    });
    const response = await call(
      registered,
      "factory.boards.upsert",
      { workspaceId: "alpha", id: "ops", create: true, name: "Operations", icon: "rocket", color: "blue" },
      ["operator.write", "ws:alpha"],
    );
    expect(response.ok, JSON.stringify(response.error)).toBe(true);
    expect(writes).toEqual([
      { kind: "boardCreate", key: "ops", title: "Operations", icon: "rocket", color: "blue" },
    ]);
    expect(response.payload).toMatchObject({
      workspaceId: "alpha",
      board: { id: "ops", name: "Operations", icon: "rocket", color: "blue" },
    });
  });

  it("rejects a duplicate create with the existing board name", async () => {
    const writes: unknown[] = [];
    dependencies.reader.listImpl = () => [boardRow()];
    const { registered } = setup({
      writes: { enabled: true, allowDelete: false, workspaces: ["alpha"] },
      writer: { write: async (_workspace, request) => { writes.push(request); return { ok: true, value: null, durationMs: 1 }; } },
    });
    const response = await call(
      registered,
      "factory.boards.upsert",
      { workspaceId: "alpha", id: "ops", create: true, name: "Another" },
      ["operator.write", "ws:alpha"],
    );
    expect(response.error?.code).toBe("CONFLICT");
    expect(response.error?.message).toContain("Operations");
    expect(writes).toEqual([]);
  });

  it("renames a board and preserves or clears appearance metadata", async () => {
    const writes: Array<Record<string, unknown>> = [];
    let row = boardRow();
    dependencies.reader.listImpl = () => [row];
    const { registered } = setup({
      writes: { enabled: true, allowDelete: false, workspaces: ["alpha"] },
      writer: {
        write: async (_workspace, request) => {
          writes.push(request as unknown as Record<string, unknown>);
          if ((request as { kind?: string }).kind === "boardUpdate") {
            row = boardRow({
              title: "Platform",
              metadata: {
                openclawFactory: {
                  kind: "board",
                  schemaVersion: 1,
                  board: { key: "ops", icon: "kanban" },
                },
              },
            });
          }
          return { ok: true, value: null, durationMs: 1 };
        },
      },
    });
    const response = await call(
      registered,
      "factory.boards.upsert",
      { workspaceId: "alpha", id: "ops", name: "Platform", icon: "kanban", clearAppearance: ["color"] },
      ["operator.write", "ws:alpha"],
    );
    expect(response.ok, JSON.stringify(response.error)).toBe(true);
    expect(writes[0]).toEqual({
      kind: "boardUpdate",
      id: "fx-board",
      key: "ops",
      marker: "openclawFactory",
      title: "Platform",
      icon: "kanban",
    });
    expect(response.payload).toMatchObject({ board: { id: "ops", name: "Platform", icon: "kanban" } });
    expect((response.payload as { board: Record<string, unknown> }).board).not.toHaveProperty("color");
  });

  it("refuses deletion while members remain and never writes", async () => {
    const writes: unknown[] = [];
    dependencies.reader.listImpl = () => [
      boardRow(),
      {
        id: "fx-child",
        title: "Child",
        issue_type: "task",
        status: "open",
        priority: 2,
        labels: [],
        parent: "fx-board",
        dependency_count: 0,
        dependent_count: 0,
        comment_count: 0,
        created_at: "2026-11-20T10:00:00Z",
        updated_at: "2026-11-20T10:00:00Z",
      },
    ];
    const { registered } = setup({
      writes: { enabled: true, allowDelete: true, workspaces: ["alpha"] },
      writer: { write: async (_workspace, request) => { writes.push(request); return { ok: true, value: null, durationMs: 1 }; } },
    });
    const response = await call(
      registered,
      "factory.boards.delete",
      { workspaceId: "alpha", id: "ops" },
      ["operator.write", "ws:alpha"],
    );
    expect(response.error?.code).toBe("CONFLICT");
    expect(response.error?.message).toMatch(/move them|unfile/i);
    expect(writes).toEqual([]);
  });

  it("does not register board methods when writes are disabled", () => {
    const { registered } = setup();
    expect(registered.map((entry) => entry.method)).not.toContain("factory.boards.upsert");
    expect(registered.map((entry) => entry.method)).not.toContain("factory.boards.delete");
  });
});
