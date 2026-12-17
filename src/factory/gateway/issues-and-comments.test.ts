import { describe, expect, it } from "vitest";
import { registerFactoryViewerGateway } from "./register.ts";
import { FactoryReadError } from "../store/runner.ts";
import { createTicketOperations } from "../delivery/ticket-operations.ts";
import { DETAIL, hostFor, call, scopeAuthorizer, dependencies, setup } from "./fixtures.test-support.ts";

it("returns issue detail without internal fields", async () => {
  const { registered } = setup();
  const response = await call(
    registered,
    "factory.viewer.issues.read",
    { workspaceId: "alpha", issueId: "fx-b1.1" },
    ["operator.read", "ws:alpha"],
  );
  expect(response.ok).toBe(true);
  const issue = (response.payload as { issue: Record<string, unknown> }).issue;
  expect(issue).toMatchObject({
    id: "fx-b1.1",
    status: "in_progress",
    parentId: "fx-b1",
    description: "Sanitized fixture text.",
    notes: "Sanitized fixture notes.",
  });
  expect(issue.related).toEqual([
    { id: "fx-b1", title: "Example board epic", dependencyType: "parent-child" },
  ]);
  expect(issue).not.toHaveProperty("revision");
  expect(issue).not.toHaveProperty("metadata");
  expect(issue).not.toHaveProperty("children");
  expect(response.payload).not.toHaveProperty("comments");
});

it("projects durable review decisions and findings without raw metadata", async () => {
  const row = structuredClone(DETAIL) as Record<string, unknown>[];
  row[0]!.metadata = {
    openclawDelivery: {
      schemaVersion: 1,
      repository: { id: "github.com/acme/app" },
      target: { branch: "main" },
      roleSessions: [],
      review: {
        status: "changes_requested",
        reviewerKind: "human",
        independent: true,
        reviewerIdentity: "operator-1",
        findings: [{ severity: "error", summary: "Stale SHA" }],
        reviewedAt: "2026-11-22T10:05:00Z",
      },
    },
  };
  dependencies.reader.showImpl = () => row;
  const { registered } = setup();
  const response = await call(registered, "factory.viewer.issues.read", {
    workspaceId: "alpha", issueId: "fx-b1.1",
  }, ["operator.read", "ws:alpha"]);
  expect(response.ok).toBe(true);
  expect((response.payload as { issue: Record<string, unknown> }).issue).toMatchObject({
    deliveryReview: { decision: { status: "changes_requested", findings: [{ summary: "Stale SHA" }] } },
  });
  expect((response.payload as { issue: Record<string, unknown> }).issue).not.toHaveProperty("metadata");
});

it("returns comments from the comments read", async () => {
  const { registered } = setup();
  const response = await call(
    registered,
    "factory.viewer.issues.comments",
    { workspaceId: "alpha", issueId: "fx-b1" },
    ["operator.read", "ws:alpha"],
  );
  expect(response.ok).toBe(true);
  expect((response.payload as { comments: unknown[] }).comments).toEqual([]);
});

it("returns an epic's children from the children read", async () => {
  const { registered } = setup();
  dependencies.reader.childrenImpl = () => [
    { id: "fx-b1.1", title: "Child one", status: "in_progress", priority: 1, issue_type: "bug" },
    { id: "fx-b1.2", title: "Child two", status: "blocked", priority: 2, issue_type: "task" },
    { id: "fx-b1.3", title: "no state" },
  ];
  const withChildren = await call(
    registered,
    "factory.viewer.issues.children",
    { workspaceId: "alpha", issueId: "fx-b1" },
    ["operator.read", "ws:alpha"],
  );
  expect(withChildren.ok).toBe(true);
  const children = (withChildren.payload as { children?: unknown[] }).children;
  expect(children).toEqual([
    { id: "fx-b1.1", title: "Child one", status: "in_progress", priority: 1, issueType: "bug" },
    { id: "fx-b1.2", title: "Child two", status: "blocked", priority: 2, issueType: "task" },
  ]);

  dependencies.reader.childrenImpl = () => [];
  const leaf = await call(
    registered,
    "factory.viewer.issues.children",
    { workspaceId: "alpha", issueId: "fx-b1.1" },
    ["operator.read", "ws:alpha"],
  );
  expect(leaf.ok).toBe(true);
  const leafPayload = leaf.payload as { children: unknown[]; childrenError?: unknown };
  expect(leafPayload.children).toEqual([]);
  // An epic without children is a fact, not a failure.
  expect(leafPayload).not.toHaveProperty("childrenError");
});

it("tells a failed breakdown apart from an epic without children", async () => {
  const { registered } = setup();
  dependencies.reader.childrenError = "command_failed";
  const failed = await call(
    registered,
    "factory.viewer.issues.children",
    { workspaceId: "alpha", issueId: "fx-b1" },
    ["operator.read", "ws:alpha"],
  );
  expect(failed.ok).toBe(true);
  const failedPayload = failed.payload as { children: unknown[]; childrenError?: unknown };
  expect(failedPayload.children).toEqual([]);
  expect(failedPayload.childrenError).toEqual({
    code: "command_failed",
    message: "The epic's children could not be read",
  });

  // A payload of the wrong shape is a failed read too: `bd children` answers a
  // list, so anything else means the drawer cannot know.
  dependencies.reader.childrenError = null;
  dependencies.reader.childrenImpl = () => ({ not: "a list" });
  const malformed = await call(
    registered,
    "factory.viewer.issues.children",
    { workspaceId: "alpha", issueId: "fx-b1" },
    ["operator.read", "ws:alpha"],
  );
  expect(malformed.ok).toBe(true);
  expect((malformed.payload as { childrenError: unknown }).childrenError).toEqual({
    code: "invalid_output",
    message: "The epic's children could not be read",
  });
});

it("exposes the ticket's working directory and ignores an unusable one", async () => {
  const { registered } = setup();
  const issue = (workdir: string) => [
    {
      id: "fx-b1.1",
      title: "Child",
      status: "open",
      priority: 1,
      issue_type: "task",
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
      labels: [],
      dependencies: [],
      metadata: { "factory.workdir": workdir },
    },
  ];
  dependencies.reader.showImpl = () => issue("/srv/one");
  const withDir = await call(
    registered,
    "factory.viewer.issues.read",
    { workspaceId: "alpha", issueId: "fx-b1.1" },
    ["operator.read", "ws:alpha"],
  );
  expect((withDir.payload as { issue: Record<string, unknown> }).issue.workdir).toBe("/srv/one");

  dependencies.reader.showImpl = () => issue("../escape");
  const relative = await call(
    registered,
    "factory.viewer.issues.read",
    { workspaceId: "alpha", issueId: "fx-b1.1" },
    ["operator.read", "ws:alpha"],
  );
  const exposed = (relative.payload as { issue: Record<string, unknown> }).issue;
  expect(exposed).not.toHaveProperty("workdir");
});

it("rejects issue IDs that could be flags", async () => {
  const { registered } = setup();
  const response = await call(
    registered,
    "factory.viewer.issues.read",
    { workspaceId: "alpha", issueId: "--db=/tmp/x" },
    ["operator.read", "ws:alpha"],
  );
  expect(response.ok).toBe(false);
  expect(response.error?.code).toBe("INVALID_REQUEST");
});

it("resolves unique, ambiguous and missing ticket links across authorized workspaces", async () => {
  const { registered } = setup();
  const unique = await call(registered, "factory.viewer.issues.resolveLinks", {
    candidates: ["fx-b1.1", "fx-b1.1"],
    preferredWorkspaceId: "alpha",
  }, ["operator.read", "ws:alpha"]);
  expect(unique.ok).toBe(true);
  expect(unique.payload).toEqual({
    schemaVersion: 1,
    results: [{
      candidate: "fx-b1.1",
      status: "unique",
      matches: [{ workspaceId: "alpha", title: "Example task one" }],
    }],
  });

  const ambiguous = await call(registered, "factory.viewer.issues.resolveLinks", {
    candidates: ["fx-b1.1"],
    preferredWorkspaceId: "beta",
  }, ["operator.read", "ws:alpha", "ws:beta"]);
  expect(ambiguous.payload).toMatchObject({
    results: [{
      candidate: "fx-b1.1",
      status: "ambiguous",
      matches: [
        { workspaceId: "beta" },
        { workspaceId: "alpha" },
      ],
    }],
  });

  const missing = await call(registered, "factory.viewer.issues.resolveLinks", {
    candidates: ["fx-missing.1"],
  }, ["operator.read", "ws:alpha"]);
  expect(missing.payload).toMatchObject({
    results: [{ candidate: "fx-missing.1", status: "not_found" }],
  });
});

it("bounds and rejects malformed link resolution candidates", async () => {
  const { registered } = setup();
  const malformed = await call(registered, "factory.viewer.issues.resolveLinks", {
    candidates: ["--json"],
  }, ["operator.read", "ws:alpha"]);
  expect(malformed).toMatchObject({ ok: false, error: { code: "INVALID_REQUEST" } });

  const oversized = await call(registered, "factory.viewer.issues.resolveLinks", {
    candidates: Array.from({ length: 33 }, (_, index) => `fx-${index}`),
  }, ["operator.read", "ws:alpha"]);
  expect(oversized).toMatchObject({ ok: false, error: { code: "INVALID_REQUEST" } });
});

it("accepts worktree metadata in the authorized update patch", async () => {
  const writes: unknown[] = [];
  const { registered } = setup({
    writes: { enabled: true, allowDelete: false, workspaces: ["alpha"] },
    writer: {
      write: async (_workspace, request) => {
        writes.push(request);
        return { ok: true, value: null, durationMs: 1 };
      },
    },
  });
  const response = await call(
    registered,
    "factory.write.issue.update",
    {
      workspaceId: "alpha",
      issueId: "fx-b1.1",
      expectedStatus: "open",
      patch: { worktree: "/srv/worktrees/fx-b1.1", worktreeBranch: "ticket/fx-b1.1" },
    },
    ["operator.write", "ws:alpha"],
  );
  expect(response.ok).toBe(true);
  expect(writes[0]).toMatchObject({
    kind: "update",
    id: "fx-b1.1",
    patch: { worktree: "/srv/worktrees/fx-b1.1", worktreeBranch: "ticket/fx-b1.1" },
  });
});

it("refuses active or linked no-checkout reclassification without writing", async () => {
  let writes = 0;
  const row = structuredClone(DETAIL) as Record<string, unknown>[];
  row[0] = {
    ...row[0],
    status: "open",
    issue_type: "task",
    metadata: { "factory.integration": "none" },
  };
  dependencies.reader.showImpl = () => row;
  const { registered } = setup({
    writes: { enabled: true, allowDelete: false, workspaces: ["alpha"] },
    validateRepositoryPath: async () => {},
    resolvePrimarySession: async () => ({
      session: { sessionKey: "agent:programador:factory:no-checkout" },
      linkedAt: "2026-12-17T18:00:00Z",
    }),
    writer: { write: async () => {
      writes += 1;
      return { ok: true, value: null, durationMs: 1 };
    } },
  });
  const linked = await call(registered, "factory.write.issue.update", {
    workspaceId: "alpha",
    issueId: "fx-b1.1",
    expectedStatus: "open",
    patch: { repository: "/repo" },
  }, ["operator.write", "ws:alpha"]);
  expect(linked).toMatchObject({
    ok: false,
    error: {
      code: "DELIVERY_BLOCKED",
      message: expect.stringMatching(/close this non-code ticket and file a code ticket/i),
    },
  });
  row[0] = { ...row[0], status: "in_progress" };
  const active = await call(registered, "factory.write.issue.update", {
    workspaceId: "alpha",
    issueId: "fx-b1.1",
    expectedStatus: "in_progress",
    patch: { integrationChoice: "merge" },
  }, ["operator.write", "ws:alpha"]);
  expect(active).toMatchObject({ ok: false, error: { code: "DELIVERY_BLOCKED" } });
  expect(writes).toBe(0);
});

it("allows an open unlinked no-checkout ticket to become code work", async () => {
  const writes: unknown[] = [];
  const row = structuredClone(DETAIL) as Record<string, unknown>[];
  row[0] = {
    ...row[0],
    status: "open",
    issue_type: "task",
    metadata: { "factory.integration": "none" },
  };
  dependencies.reader.showImpl = () => row;
  const { registered } = setup({
    writes: { enabled: true, allowDelete: false, workspaces: ["alpha"] },
    validateRepositoryPath: async () => {},
    resolvePrimarySession: async () => undefined,
    writer: { write: async (_workspace, request) => {
      writes.push(request);
      return { ok: true, value: null, durationMs: 1 };
    } },
  });
  const response = await call(registered, "factory.write.issue.update", {
    workspaceId: "alpha",
    issueId: "fx-b1.1",
    expectedStatus: "open",
    patch: { repository: "/repo", worktreeMode: "managed", integrationChoice: "merge" },
  }, ["operator.write", "ws:alpha"]);
  expect(response.ok).toBe(true);
  expect(writes).toHaveLength(1);
  expect(writes[0]).toMatchObject({
    patch: { repository: "/repo", worktreeMode: "managed", integrationChoice: "merge" },
    noCheckoutGuard: { noCheckout: true, status: "open", hasPrimaryLink: false },
  });
});

it("resolves a board parent only inside the selected create store", async () => {
  const writes: { workspaceId: string; request: Record<string, unknown> }[] = [];
  const { registered } = setup({
    writes: { enabled: true, allowDelete: false, workspaces: ["alpha", "beta"] },
    writer: {
      write: async (workspaceId, request) => {
        writes.push({ workspaceId, request: request as Record<string, unknown> });
        return { ok: true, value: { id: "fx-new" }, durationMs: 1 };
      },
    },
  });

  const created = await call(registered, "factory.write.issue.create", {
    workspaceId: "alpha",
    boardId: "example-board",
    title: "Board child",
    status: "open",
  }, ["operator.write", "ws:alpha", "ws:beta"]);
  expect(created.ok).toBe(true);
  expect(writes).toEqual([{
    workspaceId: "alpha",
    request: expect.objectContaining({ kind: "create", parentId: "fx-b1" }),
  }]);

  writes.length = 0;
  const rejected = await call(registered, "factory.write.issue.create", {
    workspaceId: "beta",
    boardId: "example-board",
    title: "Must not fall back",
    status: "open",
  }, ["operator.write", "ws:alpha", "ws:beta"]);
  expect(rejected).toMatchObject({ ok: false, error: { code: "INVALID_REQUEST" } });
  expect(writes).toEqual([]);
});

it("routes every ticket mutation only to the explicitly selected workspace", async () => {
  const writes: Array<{ workspaceId: string; request: Record<string, unknown> }> = [];
  const { registered } = setup({
    writes: { enabled: true, allowDelete: true, workspaces: ["alpha", "beta"] },
    writer: {
      write: async (workspaceId, request) => {
        writes.push({ workspaceId, request: request as unknown as Record<string, unknown> });
        return { ok: true, value: request.kind === "create" ? { id: "fx-new" } : null, durationMs: 1 };
      },
    },
  });
  const scopes = ["operator.write", "ws:alpha", "ws:beta"];
  const calls = [
    ["factory.write.issue.create", { workspaceId: "alpha", title: "New", status: "open" }],
    ["factory.write.issue.update", {
      workspaceId: "alpha", issueId: "fx-b1.1", expectedStatus: "in_progress",
      patch: { title: "Edited", parent: "fx-b1" },
    }],
    ["factory.write.issue.status", {
      workspaceId: "alpha", issueId: "fx-b1.1", status: "blocked", expectedStatus: "in_progress",
    }],
    ["factory.write.issue.comment", {
      workspaceId: "alpha", issueId: "fx-b1.1", text: "Isolated",
    }],
    ["factory.write.issue.dependency.add", {
      workspaceId: "alpha", issueId: "fx-b1.1", dependsOnId: "fx-other", type: "blocks",
    }],
    ["factory.write.issue.dependency.remove", {
      workspaceId: "alpha", issueId: "fx-b1.1", dependsOnId: "fx-other",
    }],
    ["factory.write.issue.delete", {
      workspaceId: "alpha", issueId: "fx-b1.1", confirmation: "fx-b1.1",
    }],
  ] as const;

  for (const [method, params] of calls) {
    expect((await call(registered, method, params, scopes)).ok, method).toBe(true);
    expect(writes.every((entry) => entry.workspaceId === "alpha"), method).toBe(true);
  }
  expect(writes.map((entry) => entry.request.kind)).toEqual([
    "create", "update", "status", "comment", "dependencyAdd", "dependencyRemove", "delete",
  ]);
});

it("refuses malformed dependency mutations before either store can be written", async () => {
  const writes: unknown[] = [];
  const { registered } = setup({
    writes: { enabled: true, allowDelete: false, workspaces: ["alpha", "beta"] },
    writer: {
      write: async (_workspaceId, request) => {
        writes.push(request);
        return { ok: true, value: null, durationMs: 1 };
      },
    },
  });
  for (const params of [
    { workspaceId: "alpha", issueId: "fx-a", dependsOnId: "--global" },
    { workspaceId: "alpha", issueId: "fx-a", dependsOnId: "fx-b", type: "unknown" },
  ]) {
    expect((await call(
      registered,
      "factory.write.issue.dependency.add",
      params,
      ["operator.write", "ws:alpha", "ws:beta"],
    )).error?.code).toBe("INVALID_REQUEST");
  }
  expect(writes).toEqual([]);
});

it("rejects actor overrides on the public comment RPC", async () => {
  let writes = 0;
  const { registered } = setup({
    writes: { enabled: true, allowDelete: false, workspaces: ["alpha"] },
    writer: {
      write: async () => {
        writes += 1;
        return { ok: true, value: null, durationMs: 1 };
      },
    },
  });
  const response = await call(
    registered,
    "factory.write.issue.comment",
    {
      workspaceId: "alpha",
      issueId: "fx-b1.1",
      text: "PROGRESS",
      actor: "openclaw-operator:operator-1",
    },
    ["operator.write", "ws:alpha"],
  );
  expect(response).toMatchObject({ ok: false, error: { code: "INVALID_REQUEST" } });
  expect(writes).toBe(0);
});

it("accepts validated advanced metadata and rejects invalid paths and refs", async () => {
  const writes: unknown[] = [];
  const { registered } = setup({
    writes: { enabled: true, allowDelete: false, workspaces: ["alpha"] },
    writer: {
      write: async (_workspace, request) => {
        writes.push(request);
        return { ok: true, value: null, durationMs: 1 };
      },
    },
  });
  const valid = await call(
    registered,
    "factory.write.issue.update",
    {
      workspaceId: "alpha",
      issueId: "fx-b1.1",
      expectedStatus: "open",
      patch: {
        workdir: "/srv/work",
        worktreeBaseRef: "main",
        worktreeName: "ticket",
        manualOnly: true,
      },
    },
    ["operator.write", "ws:alpha"],
  );
  expect(valid.ok).toBe(true);
  expect(writes).toHaveLength(1);

  for (const patch of [
    { workdir: "/srv/../etc" },
    { worktreeBaseRef: "two words" },
    { worktreeName: "Not Valid" },
    { manualOnly: "true" },
  ]) {
    const invalid = await call(
      registered,
      "factory.write.issue.update",
      {
        workspaceId: "alpha",
        issueId: "fx-b1.1",
        expectedStatus: "open",
        patch,
      },
      ["operator.write", "ws:alpha"],
    );
    expect(invalid).toMatchObject({ ok: false, error: { code: "INVALID_REQUEST" } });
  }
  expect(writes).toHaveLength(1);
});

it("refuses an update when its expected ticket revision is stale", async () => {
  let writes = 0;
  const { registered } = setup({
    writes: { enabled: true, allowDelete: false, workspaces: ["alpha"] },
    writer: {
      write: async () => {
        writes += 1;
        return { ok: true, value: null, durationMs: 1 };
      },
    },
  });
  const response = await call(
    registered,
    "factory.write.issue.update",
    {
      workspaceId: "alpha",
      issueId: "fx-b1.1",
      expectedUpdatedAt: 1,
      expectedStatus: "open",
      patch: { title: "Concurrent edit" },
    },
    ["operator.write", "ws:alpha"],
  );
  expect(response).toMatchObject({ ok: false, error: { code: "CONFLICT" } });
  expect(writes).toBe(0);
});

it.each(["queue_full", "queue_timeout"])(
  "reports a write refused by %s as retryable BUSY that was not applied",
  async (code) => {
    const { registered } = setup({
      writes: { enabled: true, allowDelete: false, workspaces: ["alpha"] },
      writer: {
        write: async () => ({
          ok: false as const,
          error: new FactoryReadError(code as never, "refused"),
          durationMs: 1,
        }),
      },
    });
    const response = await call(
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

    expect(response).toMatchObject({
      ok: false,
      error: {
        code: "BUSY",
        message: "The store is busy; the change was not applied. Retry in a moment.",
      },
    });
  },
);

it("registers repair only with its opt-in gate and requires write scope and confirmation", async () => {
  for (const enabled of [false, true]) {
    for (const repairAssignees of [false, true]) {
      const { host, registered } = hostFor();
      const writes: unknown[] = [];
      registerFactoryViewerGateway({
        api: host, ...dependencies, authorizer: scopeAuthorizer,
        writes: { enabled, allowDelete: false, repairAssignees, workspaces: ["alpha"] },
        writer: { write: async (_workspace, request) => { writes.push(request); return { ok: true, value: null, durationMs: 1 }; } },
        repair: { request: async () => ({ agents: [{ id: "writer" }] }), log: () => {} },
      });
      const method = "factory.write.issue.repairAssignee";
      expect(registered.some((entry) => entry.method === method)).toBe(enabled && repairAssignees);
      if (enabled && repairAssignees) {
        expect((await call(registered, method, { workspaceId: "alpha", issueId: "fx-1", expectedAssignee: "writer-task-20261118", confirmation: "fx-1" }, ["operator.read", "ws:alpha"])).error?.code).toBe("FORBIDDEN");
        expect((await call(registered, method, { workspaceId: "alpha", issueId: "fx-1", expectedAssignee: "writer-task-20261118" }, ["operator.write", "ws:alpha"])).error?.code).toBe("INVALID_REQUEST");
      }
      expect(writes).toEqual([]);
    }
  }
});

describe("delete ancestry guard", () => {
  /**
   * ticket: Delete completed purged closed children of an open epic. The write
   * surface refuses that delete unless the caller explicitly opts in.
   */
  const store: Record<string, unknown> = {
    "fx-epic-open": { id: "fx-epic-open", status: "open" },
    "fx-epic-closed": { id: "fx-epic-closed", status: "closed" },
    "fx-child-open-epic": {
      id: "fx-child-open-epic",
      status: "closed",
      parent: "fx-epic-open",
    },
    "fx-child-closed-epic": {
      id: "fx-child-closed-epic",
      status: "closed",
      parent: "fx-epic-closed",
    },
    "fx-open-child": { id: "fx-open-child", status: "open", parent: "fx-epic-open" },
  };

  function deleteSetup() {
    dependencies.reader.showFor = (id) => (store[id] ? [store[id]] : []);
    const writes: unknown[] = [];
    const { registered } = setup({
      writes: { enabled: true, allowDelete: true, workspaces: ["alpha"] },
      writer: {
        write: async (_workspace, request) => {
          writes.push(request);
          return { ok: true, value: null, durationMs: 1 };
        },
      },
    });
    const remove = (issueId: string, extra: Record<string, unknown> = {}) =>
      call(registered, "factory.write.issue.delete", {
        workspaceId: "alpha",
        issueId,
        confirmation: issueId,
        ...extra,
      }, ["operator.write", "ws:alpha"]);
    return { writes, remove };
  }

  it("refuses a closed child of an open epic and names the parent", async () => {
    const { writes, remove } = deleteSetup();
    const response = await remove("fx-child-open-epic");
    expect(response.error?.code).toBe("CONFLICT");
    expect(response.error?.message).toBe(
      "Skipped fx-child-open-epic: parent fx-epic-open is still open",
    );
    expect(writes).toEqual([]);
  });

  it("deletes a closed child of a closed epic", async () => {
    const { writes, remove } = deleteSetup();
    expect((await remove("fx-child-closed-epic")).ok).toBe(true);
    expect(writes).toEqual([
      { kind: "delete", id: "fx-child-closed-epic", confirmation: "fx-child-closed-epic" },
    ]);
  });

  it("deletes an open-epic child only with the explicit opt-in", async () => {
    const { writes, remove } = deleteSetup();
    expect((await remove("fx-child-open-epic", { allowOpenEpicChildren: true })).ok).toBe(true);
    expect(writes).toHaveLength(1);
  });

  it("does not guard an open ticket or a ticket outside the store", async () => {
    const { writes, remove } = deleteSetup();
    expect((await remove("fx-open-child")).ok).toBe(true);
    expect((await remove("fx-missing")).ok).toBe(false);
    expect(writes).toHaveLength(1);
  });

  it("rejects a non-boolean opt-in", async () => {
    const { writes, remove } = deleteSetup();
    const response = await remove("fx-child-closed-epic", { allowOpenEpicChildren: "yes" });
    expect(response.error?.code).toBe("INVALID_REQUEST");
    expect(writes).toEqual([]);
  });
});

describe("epic assignment cascade", () => {
  const issueRow = (id: string, overrides: Record<string, unknown> = {}) => ({
    id,
    title: `Ticket ${id}`,
    issue_type: "task",
    status: "open",
    priority: 2,
    labels: [],
    dependency_count: 0,
    dependent_count: 0,
    comment_count: 0,
    created_at: "2026-11-20T10:00:00Z",
    updated_at: "2026-11-20T10:00:00Z",
    ...overrides,
  });

  const cascadeTree = () => {
    dependencies.reader.showImpl = () => [
      issueRow("fx-epic", { issue_type: "epic", title: "Epic" }),
    ];
    dependencies.reader.childrenImpl = (_workspaceId, issueId) =>
      issueId === "fx-epic"
        ? [
            issueRow("fx-a"),
            issueRow("fx-b", { assignee: "other-agent" }),
            issueRow("fx-c", { issue_type: "epic", assignee: "programador" }),
          ]
        : issueId === "fx-c"
          ? [issueRow("fx-d", { assignee: "" })]
          : [];
  };

  it("returns the confirmation payload without writing", async () => {
    cascadeTree();
    const { registered } = setup();
    const response = await call(
      registered,
      "factory.viewer.issues.assignCascadePlan",
      { workspaceId: "alpha", issueId: "fx-epic", assignee: "programador" },
      ["operator.read", "ws:alpha"],
    );
    expect(response.ok).toBe(true);
    const plan = (response.payload as { plan: Record<string, unknown> }).plan;
    expect(plan.counts).toEqual({ found: 4, assign: 2, reassign: 0, same: 1, conflict: 1, blocked: 0 });
    expect((plan.entries as Array<{ id: string }>).map((entry) => entry.id)).toEqual([
      "fx-a",
      "fx-b",
      "fx-c",
      "fx-d",
    ]);
  });

  it("refuses a plan for a non-epic and rejects unknown parameters", async () => {
    dependencies.reader.showImpl = () => [issueRow("fx-task")];
    const { registered } = setup();
    const notEpic = await call(
      registered,
      "factory.viewer.issues.assignCascadePlan",
      { workspaceId: "alpha", issueId: "fx-task", assignee: "programador" },
      ["operator.read", "ws:alpha"],
    );
    expect(notEpic.error?.code).toBe("INVALID_REQUEST");
    const unknown = await call(
      registered,
      "factory.viewer.issues.assignCascadePlan",
      { workspaceId: "alpha", issueId: "fx-task", assignee: "programador", force: true },
      ["operator.read", "ws:alpha"],
    );
    expect(unknown.error?.code).toBe("INVALID_REQUEST");
  });

  it("writes the epic first and each eligible descendant with its observed guard", async () => {
    cascadeTree();
    const writes: Array<Record<string, unknown>> = [];
    const { registered } = setup({
      writes: { enabled: true, allowDelete: false, workspaces: ["alpha"] },
      writer: {
        write: async (_workspaceId, request) => {
          writes.push(request as unknown as Record<string, unknown>);
          return { ok: true, value: null, durationMs: 1 };
        },
      },
    });
    const response = await call(
      registered,
      "factory.write.issue.assignCascade",
      {
        workspaceId: "alpha",
        issueId: "fx-epic",
        assignee: "programador",
        expectedAssignee: "",
      },
      ["operator.write", "ws:alpha"],
    );
    expect(response.ok).toBe(true);
    expect(writes).toEqual([
      { kind: "assign", id: "fx-epic", assignee: "programador", expectedAssignee: "" },
      { kind: "assign", id: "fx-a", assignee: "programador", expectedAssignee: "" },
      { kind: "assign", id: "fx-d", assignee: "programador", expectedAssignee: "" },
    ]);
    const result = (response.payload as { result: Record<string, unknown> }).result;
    expect(result.assigned).toEqual(["fx-a", "fx-d"]);
    expect(result.conflicts).toEqual([
      { id: "fx-b", title: "Ticket fx-b", assignee: "other-agent" },
    ]);
  });

  it("requires write scope, the observed assignee and a writable workspace", async () => {
    cascadeTree();
    const writes: unknown[] = [];
    const { registered } = setup({
      writes: { enabled: true, allowDelete: false, workspaces: ["alpha"] },
      writer: {
        write: async (_workspaceId, request) => {
          writes.push(request);
          return { ok: true, value: null, durationMs: 1 };
        },
      },
    });
    const readOnly = await call(
      registered,
      "factory.write.issue.assignCascade",
      { workspaceId: "alpha", issueId: "fx-epic", assignee: "programador", expectedAssignee: "" },
      ["operator.read", "ws:alpha"],
    );
    expect(readOnly.error?.code).toBe("FORBIDDEN");
    const missingGuard = await call(
      registered,
      "factory.write.issue.assignCascade",
      { workspaceId: "alpha", issueId: "fx-epic", assignee: "programador" },
      ["operator.write", "ws:alpha"],
    );
    expect(missingGuard.error?.code).toBe("INVALID_REQUEST");
    expect(writes).toEqual([]);
  });
});

describe("per-ticket operation registry", () => {
  /** A promise a test resolves on demand. */
  function gate() {
    let open = (): void => undefined;
    const promise = new Promise<void>((resolve) => {
      open = resolve;
    });
    return { promise, open: () => open() };
  }

  const writeScopes = ["operator.write", "ws:alpha"];

  it("serializes two writes for one ticket", async () => {
    const release = gate();
    const events: string[] = [];
    let running = 0;
    let maxRunning = 0;
    const { registered } = setup({
      writes: { enabled: true, allowDelete: false, workspaces: ["alpha"] },
      ticketOperations: createTicketOperations(),
      writer: {
        write: async (_workspaceId, request) => {
          running += 1;
          maxRunning = Math.max(maxRunning, running);
          events.push(`start:${request.id}`);
          await release.promise;
          events.push(`end:${request.id}`);
          running -= 1;
          return { ok: true, value: null, durationMs: 1 };
        },
      },
    });

    const params = {
      workspaceId: "alpha",
      issueId: "fx-b1.1",
      status: "in_progress",
      expectedStatus: "open",
    };
    const first = call(registered, "factory.write.issue.status", params, writeScopes);
    const second = call(registered, "factory.write.issue.status", params, writeScopes);

    await new Promise((resolve) => setTimeout(resolve, 10));
    // The second request waits for the first; only one write is running.
    expect(maxRunning).toBe(1);
    expect(events).toEqual(["start:fx-b1.1"]);

    release.open();
    const [one, two] = await Promise.all([first, second]);
    expect([one.ok, two.ok]).toEqual([true, true]);
    expect(events).toEqual([
      "start:fx-b1.1",
      "end:fx-b1.1",
      "start:fx-b1.1",
      "end:fx-b1.1",
    ]);
  });

  it("refuses a queued write whose observed status is already stale", async () => {
    const release = gate();
    let observedStatus = "open";
    const writes: unknown[] = [];
    const { registered } = setup({
      writes: { enabled: true, allowDelete: false, workspaces: ["alpha"] },
      ticketOperations: createTicketOperations({ observe: async () => ({ status: observedStatus }) }),
      writer: {
        write: async (_workspaceId, request) => {
          writes.push(request);
          observedStatus = "in_progress";
          await release.promise;
          return { ok: true, value: null, durationMs: 1 };
        },
      },
    });

    const first = call(
      registered,
      "factory.write.issue.status",
      { workspaceId: "alpha", issueId: "fx-b1.1", status: "in_progress", expectedStatus: "open" },
      writeScopes,
    );
    const stale = call(
      registered,
      "factory.write.issue.status",
      { workspaceId: "alpha", issueId: "fx-b1.1", status: "blocked", expectedStatus: "open" },
      writeScopes,
    );

    await new Promise((resolve) => setTimeout(resolve, 10));
    release.open();
    expect((await first).ok).toBe(true);
    const refused = await stale;
    expect(refused.ok).toBe(false);
    expect(refused.error?.code).toBe("CONFLICT");
    expect(refused.error?.message).toMatch(/changed while this change waited/);
    // The refused change never reached the store.
    expect(writes).toHaveLength(1);
  });

  it("holds a ticket read until the queued write for that ticket lands", async () => {
    const release = gate();
    let shows = 0;
    const showImpl = dependencies.reader.showImpl;
    dependencies.reader.showImpl = () => {
      shows += 1;
      return showImpl();
    };
    const { registered } = setup({
      writes: { enabled: true, allowDelete: false, workspaces: ["alpha"] },
      ticketOperations: createTicketOperations(),
      writer: {
        write: async () => {
          await release.promise;
          return { ok: true, value: null, durationMs: 1 };
        },
      },
    });

    const write = call(
      registered,
      "factory.write.issue.status",
      { workspaceId: "alpha", issueId: "fx-b1.1", status: "in_progress", expectedStatus: "open" },
      writeScopes,
    );
    const read = call(
      registered,
      "factory.viewer.issues.read",
      { workspaceId: "alpha", issueId: "fx-b1.1" },
      ["operator.read", "ws:alpha"],
    );

    await new Promise((resolve) => setTimeout(resolve, 10));
    // The read has not touched the store while the write is running.
    expect(shows).toBe(0);

    release.open();
    await write;
    expect((await read).ok).toBe(true);
    expect(shows).toBe(1);
  });
});
