import { describe, expect, it, vi } from "vitest";
import { createSnapshotTransport } from "../transport.ts";
import { row, snapshot, harness, sessionListing } from "./fixtures.test-support.ts";

describe("board writes", () => {
  it("scopes board upsert and delete calls to the active store", async () => {
    const raw: Array<{ method: string; params: unknown }> = [];
    const call = vi.fn(async (method: string, params?: unknown) => {
      raw.push({ method, params });
      if (method === "factory.viewer.workspaces.list") {
        return {
          schemaVersion: 1,
          workspaces: [{ id: "alpha" }],
          writes: { enabled: true, allowDelete: true, create: true },
        };
      }
      if (method === "factory.boards.upsert") return { board: { id: "ops", name: "Operations" } };
      if (method === "factory.boards.delete") return { deleted: true };
      throw new Error(`unexpected ${method}`);
    });
    const transport = createSnapshotTransport({ call });

    await expect(transport.request("factory.boards.upsert", {
      id: "ops",
      create: true,
      name: "Operations",
    })).resolves.toMatchObject({ board: { id: "ops" } });
    await expect(transport.request("factory.boards.delete", { id: "ops" })).resolves.toEqual({
      deleted: true,
    });
    expect(raw.filter(({ method }) => method.startsWith("factory.boards."))).toEqual([
      {
        method: "factory.boards.upsert",
        params: { id: "ops", create: true, name: "Operations", workspaceId: "alpha" },
      },
      { method: "factory.boards.delete", params: { id: "ops", workspaceId: "alpha" } },
    ]);
  });
});

describe("ticket write store isolation", () => {
  it("keeps colliding ticket identities in the selected store for the complete CRUD surface", async () => {
    const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
    const call = vi.fn(async (method: string, params: Record<string, unknown> = {}) => {
      calls.push({ method, params });
      if (method === "sessions.list") return sessionListing();
      if (method === "factory.viewer.workspaces.list") {
        return {
          schemaVersion: 1,
          workspaces: [{ id: "alpha" }, { id: "beta" }],
          writes: { enabled: true, allowDelete: true, create: true },
        };
      }
      if (method === "factory.viewer.snapshot.read") {
        return {
          ...snapshot(),
          workspaceId: params.workspaceId,
          boards: [{
            key: "board",
            epicId: "epic",
            columns: [{ status: "open", issues: [row("same"), row("blocker")] }],
          }],
        };
      }
      if (method === "factory.viewer.issues.read") {
        return { issue: { ...row(String(params.issueId)), issueType: "task", status: "open" } };
      }
      if (method === "factory.viewer.snapshot.refresh") return { accepted: true };
      if (method === "factory.write.issue.create") return { result: { id: "same" } };
      if (method.startsWith("factory.write.")) return { ok: true };
      throw new Error(`unexpected ${method}`);
    });
    const transport = createSnapshotTransport({ call, ttlMs: 0 });

    for (const workspaceId of ["alpha", "beta"]) {
      transport.selectWorkspace(workspaceId);
      const before = calls.length;
      await transport.request("factory.cards.create", { title: `New ${workspaceId}` });
      await transport.request("factory.cards.update", {
        id: "same", expectedStatus: "open", patch: { title: "Edited", parent: "blocker" },
      });
      await transport.request("factory.cards.move", {
        id: "same", status: "in_progress", expectedStatus: "open",
      });
      await transport.request("factory.cards.comment", { id: "same", body: "note" });
      await transport.request("factory.cards.dependency.add", {
        id: "same", dependsOnId: "blocker", type: "blocks",
      });
      await transport.request("factory.cards.dependency.remove", {
        id: "same", dependsOnId: "blocker",
      });
      await transport.request("factory.cards.delete", { id: "same" });

      const writes = calls.slice(before).filter(({ method }) => method.startsWith("factory.write."));
      expect(writes.map(({ method }) => method)).toEqual([
        "factory.write.issue.create",
        "factory.write.issue.update",
        "factory.write.issue.status",
        "factory.write.issue.comment",
        "factory.write.issue.dependency.add",
        "factory.write.issue.dependency.remove",
        "factory.write.issue.delete",
      ]);
      expect(writes.every(({ params }) => params.workspaceId === workspaceId)).toBe(true);
      const reads = calls.slice(before).filter(({ method }) => method.startsWith("factory.viewer."));
      expect(reads.every(({ method, params }) =>
        params.workspaceId === workspaceId || methodIsGlobal(params, method),
      )).toBe(true);
    }
  });

  it("rejects dependency writes across stores before issuing an RPC", async () => {
    const calls: string[] = [];
    const transport = createSnapshotTransport({
      call: async (method, params) => {
        calls.push(method);
        if (method === "factory.viewer.workspaces.list") {
          return {
            schemaVersion: 1,
            workspaces: [{ id: "alpha" }, { id: "beta" }],
            writes: { enabled: true },
          };
        }
        if (method === "factory.viewer.snapshot.read") return snapshot();
        throw new Error(`unexpected ${method}`);
      },
    });
    transport.selectWorkspace("__all_stores__");
    await expect(transport.request("factory.cards.dependency.add", {
      id: "alpha/ticket",
      dependsOnId: "beta/blocker",
    })).rejects.toMatchObject({ code: "CROSS_STORE_DEPENDENCY" });
    expect(calls.some((method) => method.startsWith("factory.write."))).toBe(false);
  });
});

function methodIsGlobal(_params: Record<string, unknown>, method: string): boolean {
  return method === "factory.viewer.workspaces.list";
}

describe("write aliases", () => {
  function writeHarness(options: {
    enabled?: boolean;
    allowDelete?: boolean;
    failSnapshotAfterStatusWrite?: boolean;
  } = {}) {
    const calls: { method: string; params: unknown }[] = [];
    let statusWriteLanded = false;
    const call = vi.fn(async (method: string, params?: unknown) => {
      calls.push({ method, params });
      if (method === "sessions.list") return sessionListing();
      if (method === "factory.viewer.workspaces.list") {
        return {
          schemaVersion: 1,
          workspaces: [{ id: "alpha" }],
          writes: {
            enabled: options.enabled === true,
            allowDelete: options.allowDelete === true,
            create: options.enabled === true,
          },
          delivery: {
            requestReview: options.enabled === true,
            reviewDecision: options.enabled === true,
            reviewAgent: options.enabled === true,
            integration: options.enabled === true,
            evidence: options.enabled === true,
          },
        };
      }
      if (method === "factory.viewer.snapshot.read") {
        if (statusWriteLanded && options.failSnapshotAfterStatusWrite) {
          throw Object.assign(new Error("The post-write snapshot is unavailable"), {
            code: "UNAVAILABLE",
          });
        }
        return snapshot();
      }
      if (method === "factory.viewer.issues.read") return { issue: { ...row("a1"), issueType: "task" } };
      if (method === "factory.write.ticket.phaseDispatch") return {
        state: "accepted", sessionKey: "agent:reviewer:a1", sourceSha: "a".repeat(40),
      };
      if (method === "factory.write.issue.status") {
        statusWriteLanded = true;
        return { ok: true };
      }
      if (method.startsWith("factory.write.")) return { ok: true };
      throw new Error(`unexpected ${method}`);
    });
    const transport = createSnapshotTransport({ call, ttlMs: 0 });
    return { transport, call, calls };
  }

  it("maps review actions to guarded phase and authenticated review RPCs", async () => {
    const { transport, calls } = writeHarness({ enabled: true });
    await transport.request("factory.cards.requestReview", { id: "a1" });
    expect(calls.find((entry) => entry.method === "factory.write.ticket.phaseDispatch")?.params)
      .toEqual({ workspaceId: "alpha", ticketId: "a1", phase: "review", initiator: "manual" });

    await transport.request("factory.cards.reviewDecision", {
      id: "a1",
      expectedSha: "a".repeat(40),
      expectedReadinessRevision: "readiness:exact",
      result: "OK",
      text: "Approved with an explicit override",
    });
    expect(calls.find((entry) => entry.method === "factory.write.delivery.review")?.params)
      .toEqual({
        workspaceId: "alpha",
        issueId: "a1",
        expectedStatus: "in_review",
        expectedSha: "a".repeat(40),
        expectedReadinessRevision: "readiness:exact",
        result: "OK",
        text: "Approved with an explicit override",
      });
    expect(calls.some((entry) => entry.method === "factory.cards.comment" ||
      entry.method === "factory.write.issue.comment")).toBe(false);
  });

  it("scopes bulk reconciler confirmations to exact issue records", async () => {
    const { transport, calls } = writeHarness({ enabled: true });
    const entries = [{ issueId: "a1", commentId: "review:1", sha: "a".repeat(40) }];
    await transport.request("factory.cards.reconcilerConfirm", { entries });
    expect(calls.find((entry) => entry.method === "factory.write.delivery.reconciler.confirm")?.params)
      .toEqual({ workspaceId: "alpha", entries });
  });

  it("advertises the gateway capability, disabled by default", async () => {
    const off = writeHarness();
    await expect(off.transport.capabilities()).resolves.toMatchObject({
      enabled: false,
      allowDelete: false,
      create: false,
    });
    const on = writeHarness({ enabled: true, allowDelete: true });
    await expect(on.transport.capabilities()).resolves.toMatchObject({
      enabled: true,
      allowDelete: true,
      create: true,
    });
  });

  it("maps a column move to a guarded status write with the current status", async () => {
    const { transport, calls } = writeHarness({ enabled: true });
    await expect(transport.request("factory.cards.move", { id: "a1", status: "closed" })).resolves.toMatchObject({
      card: { id: "a1" },
    });

    const write = calls.find((entry) => entry.method === "factory.write.issue.status");
    expect(write?.params).toMatchObject({
      workspaceId: "alpha",
      issueId: "a1",
      status: "closed",
      expectedStatus: "open",
    });
    expect(write?.params).not.toHaveProperty("expectedEvidenceRevision");
    expect(write?.params).not.toHaveProperty("expectedPolicyRevision");
  });

  it("keeps a confirmed same-status guard successful when its refresh fails", async () => {
    const { transport, calls } = writeHarness({
      enabled: true,
      failSnapshotAfterStatusWrite: true,
    });

    await expect(transport.request("factory.cards.move", {
      id: "a1",
      status: "open",
      expectedStatus: "open",
    })).resolves.toEqual({ card: null });

    expect(calls.filter((entry) => entry.method === "factory.write.issue.status")).toEqual([
      {
        method: "factory.write.issue.status",
        params: {
          workspaceId: "alpha",
          issueId: "a1",
          status: "open",
          expectedStatus: "open",
        },
      },
    ]);
  });

  it("maps archive to deferred and restore to open", async () => {
    const { transport, calls } = writeHarness({ enabled: true });
    await transport.request("factory.cards.archive", { id: "a1", archived: true });
    await transport.request("factory.cards.archive", { id: "a1", archived: false });
    const statuses = calls
      .filter((entry) => entry.method === "factory.write.issue.status")
      .map((entry) => (entry.params as { status: string }).status);
    expect(statuses).toEqual(["deferred", "open"]);
  });

  it("refuses every mutation when writes are disabled", async () => {
    const { transport } = writeHarness();
    for (const [method, params] of [
      ["factory.cards.move", { id: "a1", status: "closed" }],
      ["factory.cards.archive", { id: "a1" }],
      ["factory.cards.delete", { id: "a1" }],
    ] as const) {
      await expect(transport.request(method, params)).rejects.toMatchObject({
        code: "WRITES_DISABLED",
      });
    }
  });

  it("requires the delete flag as well as writes", async () => {
    const { transport } = writeHarness({ enabled: true, allowDelete: false });
    await expect(transport.request("factory.cards.delete", { id: "a1" })).rejects.toMatchObject({
      code: "WRITES_DISABLED",
    });
  });
});

describe("assign alias", () => {
  function harness(
    assignee: string | undefined,
    options: {
      ttlMs?: number;
      now?: () => number;
      busyWrites?: number;
      failReadAfterWrite?: boolean;
    } = {},
  ) {
    const calls: { method: string; params: unknown }[] = [];
    const current = new Set(assignee ? [assignee] : []);
    const liveAssignee = () => [...current][0];
    let busyWrites = options.busyWrites ?? 0;
    let writeLanded = false;
    const call = vi.fn(async (method: string, params?: unknown) => {
      calls.push({ method, params });
      if (method === "sessions.list") return sessionListing();
      if (method === "factory.viewer.workspaces.list") {
        return { schemaVersion: 1, workspaces: [{ id: "alpha" }], writes: { enabled: true } };
      }
      if (method === "factory.viewer.snapshot.read") {
        return {
          ...snapshot(),
          boards: [
            {
              key: "board-a",
              epicId: "a0",
              columns: [
                {
                  status: "open",
                  issues: [{ ...row("a1"), ...(assignee ? { assignee } : {}) }],
                },
              ],
            },
          ],
        };
      }
      if (method === "factory.viewer.issues.read") {
        if (writeLanded && options.failReadAfterWrite) {
          throw Object.assign(new Error("The board is temporarily unavailable"), {
            code: "UNAVAILABLE",
          });
        }
        return {
          issue: {
            ...row("a1"),
            ...(liveAssignee() ? { assignee: liveAssignee() } : {}),
            title: "Ready",
            issueType: "task",
          },
        };
      }
      if (method === "factory.write.issue.assign") {
        if (busyWrites > 0) {
          busyWrites -= 1;
          throw Object.assign(
            new Error("The store is busy; the change was not applied. Retry in a moment."),
            { code: "BUSY" },
          );
        }
        current.clear();
        current.add("writer");
        writeLanded = true;
        return { ok: true };
      }
      throw new Error(`unexpected ${method}`);
    });
    return {
      transport: createSnapshotTransport({ call, ttlMs: options.ttlMs ?? 0, now: options.now }),
      calls,
    };
  }

  it("maps an agentId-only update to a guarded assign", async () => {
    const { transport, calls } = harness("programador");
    const result = (await transport.request("factory.cards.update", {
      id: "a1",
      patch: { agentId: "writer" },
    })) as { card?: { agentId?: string } };
    const write = calls.find((entry) => entry.method === "factory.write.issue.assign");
    expect(write?.params).toMatchObject({
      workspaceId: "alpha",
      issueId: "a1",
      assignee: "writer",
      expectedAssignee: "programador",
    });
    // The card a write hands back carries the new holder, so a second assignment
    // starts from the real value instead of the one the snapshot had (ob-3i5.48).
    expect(result).toMatchObject({ card: { id: "a1", agentId: "writer" } });
  });

  it("guards an unassigned ticket with the empty expectation", async () => {
    const { transport, calls } = harness(undefined);
    await transport.request("factory.cards.update", { id: "a1", patch: { agentId: "writer" } });
    const write = calls.find((entry) => entry.method === "factory.write.issue.assign");
    expect((write?.params as { expectedAssignee: string }).expectedAssignee).toBe("");
  });

  it("retries an assign the store refused as BUSY, which was never applied", async () => {
    const { transport, calls } = harness("programador", { busyWrites: 1 });
    const result = (await transport.request("factory.cards.update", {
      id: "a1",
      patch: { agentId: "writer" },
    })) as { card?: { agentId?: string } };

    expect(calls.filter((entry) => entry.method === "factory.write.issue.assign")).toHaveLength(2);
    expect(result).toMatchObject({ card: { id: "a1", agentId: "writer" } });
  });

  it("does not report a persisted assignment as failed when its follow-up read fails", async () => {
    const { transport, calls } = harness("programador", { failReadAfterWrite: true });
    const result = await transport.request("factory.cards.update", {
      id: "a1",
      patch: { agentId: "writer" },
    });

    // The write landed; the drawer keeps the new holder instead of reverting a
    // change the store already holds.
    expect(calls.filter((entry) => entry.method === "factory.write.issue.assign")).toHaveLength(1);
    expect(result).toEqual({ card: null });
  });

  it("drops the cached snapshot so a write is not undone by the next list read", async () => {
    const { transport, calls } = harness("programador", { ttlMs: 60_000, now: () => 1_000 });
    const reads = () =>
      calls.filter((entry) => entry.method === "factory.viewer.snapshot.read").length;

    await transport.request("factory.cards.list");
    expect(reads()).toBe(1);

    await transport.request("factory.cards.update", {
      id: "a1",
      patch: { agentId: "writer" },
    });
    await transport.request("factory.cards.list");

    // Within the cache window the post-write list must refetch, not reuse the
    // pre-write card the optimistic update already replaced (ob-3i5.66).
    expect(reads()).toBe(2);
  });

});

describe("edit alias", () => {
  function harness(labels: string[] = ["area:ui", "stale"]) {
    const calls: { method: string; params: unknown }[] = [];
    const call = vi.fn(async (method: string, params?: unknown) => {
      calls.push({ method, params });
      if (method === "sessions.list") return sessionListing();
      if (method === "factory.viewer.workspaces.list") {
        return { schemaVersion: 1, workspaces: [{ id: "alpha" }], writes: { enabled: true } };
      }
      if (method === "factory.viewer.snapshot.read") {
        return {
          ...snapshot(),
          boards: [
            {
              key: "board-a",
              epicId: "a0",
              columns: [{ status: "open", issues: [{ ...row("a1"), labels }] }],
            },
          ],
        };
      }
      if (method === "factory.viewer.issues.read") {
        return { issue: { ...row("a1"), title: "Edited", issueType: "task" } };
      }
      if (method === "factory.write.issue.update") return { ok: true };
      throw new Error(`unexpected ${method}`);
    });
    return { transport: createSnapshotTransport({ call, ttlMs: 0 }), calls };
  }

  it("maps title, description, priority, notes and the label difference", async () => {
    const { transport, calls } = harness();
    await transport.request("factory.cards.update", {
      id: "a1",
      patch: {
        title: "Renamed",
        description: "Full Markdown body",
        priority: "high",
        notes: "note",
        labels: ["area:ui", "fresh"],
      },
    });

    const write = calls.find((entry) => entry.method === "factory.write.issue.update");
    expect(write?.params).toMatchObject({
      workspaceId: "alpha",
      issueId: "a1",
      expectedStatus: "open",
      patch: {
        title: "Renamed",
        description: "Full Markdown body",
        priority: 1,
        notes: "note",
        addLabels: ["fresh"],
        removeLabels: ["stale"],
      },
    });
  });

  it("maps worktree metadata and its clear onto the update patch", async () => {
    const { transport, calls } = harness();
    await transport.request("factory.cards.update", {
      id: "a1",
      patch: { worktree: "/srv/worktrees/a1", worktreeBranch: "ticket/a1" },
    });
    let write = calls.find((entry) => entry.method === "factory.write.issue.update");
    expect(write?.params).toMatchObject({
      patch: { worktree: "/srv/worktrees/a1", worktreeBranch: "ticket/a1" },
    });
    // Only the changed metadata travels; clearing the path is an explicit empty
    // string, which the write surface turns into --unset-metadata for both keys.
    calls.length = 0;
    await transport.request("factory.cards.update", { id: "a1", patch: { worktree: "" } });
    write = calls.find((entry) => entry.method === "factory.write.issue.update");
    expect(write?.params).toMatchObject({ patch: { worktree: "" } });
    expect((write?.params as { patch: Record<string, unknown> }).patch).not.toHaveProperty(
      "worktreeBranch",
    );
  });

  it("sends no worktree fields when the editor left them untouched", async () => {
    const { transport, calls } = harness();
    await transport.request("factory.cards.update", { id: "a1", patch: { title: "Renamed" } });
    const write = calls.find((entry) => entry.method === "factory.write.issue.update");
    const patch = (write?.params as { patch: Record<string, unknown> }).patch;
    expect(patch).not.toHaveProperty("worktree");
    expect(patch).not.toHaveProperty("worktreeBranch");
  });

  it("maps advanced metadata patches without a second write route", async () => {
    const { transport, calls } = harness();
    await transport.request("factory.cards.update", {
      id: "a1",
      patch: {
        workdir: "/srv/work",
        worktreeBaseRef: "develop",
        worktreeName: "ticket",
        manualOnly: true,
      },
    });
    const write = calls.find((entry) => entry.method === "factory.write.issue.update");
    expect(write?.params).toMatchObject({
      patch: {
        workdir: "/srv/work",
        worktreeBaseRef: "develop",
        worktreeName: "ticket",
        manualOnly: true,
      },
    });
  });

  it("uses the status the caller observed instead of rereading the snapshot", async () => {
    const { transport, calls } = harness();
    const snapshotReads = () =>
      calls.filter((entry) => entry.method === "factory.viewer.snapshot.read").length;
    const before = snapshotReads();

    await transport.request("factory.cards.update", {
      id: "a1",
      expectedStatus: "blocked",
      patch: { title: "Renamed" },
    });

    const write = calls.find((entry) => entry.method === "factory.write.issue.update");
    expect(write?.params).toMatchObject({ expectedStatus: "blocked" });
    expect(snapshotReads()).toBe(before);
  });

  it("guards repository assignment with the ticket revision the caller rendered", async () => {
    const { transport, calls } = harness();
    await expect(
      transport.request("factory.cards.update", {
        id: "a1",
        expectedUpdatedAt: 1,
        patch: { repository: "/srv/repo", worktreeMode: "managed" },
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(calls.some((entry) => entry.method === "factory.write.issue.update")).toBe(false);
  });

  it("rejects fields with no ticket equivalent, such as position", async () => {
    const { transport } = harness();
    await expect(
      transport.request("factory.cards.update", { id: "a1", patch: { position: 3 } }),
    ).rejects.toMatchObject({ code: "WRITES_DISABLED" });
  });
});

describe("create alias", () => {
  function harness(options: { enabled?: boolean; create?: boolean } = {}) {
    const calls: { method: string; params: unknown }[] = [];
    const call = vi.fn(async (method: string, params?: unknown) => {
      calls.push({ method, params });
      if (method === "sessions.list") return sessionListing();
      if (method === "factory.viewer.workspaces.list") {
        return {
          schemaVersion: 1,
          workspaces: [{ id: "alpha" }],
          writes: {
            enabled: options.enabled === true,
            allowDelete: false,
            create: options.create === true,
          },
        };
      }
      if (method === "factory.viewer.snapshot.read") {
        return {
          ...snapshot(),
          boards: [
            {
              key: "board-a",
              epicId: "a0",
              columns: [
                { status: "open", issues: [row("new1", { title: "A new ticket" })] },
              ],
            },
          ],
        };
      }
      if (method === "factory.viewer.snapshot.refresh") return { accepted: true };
      if (method === "factory.write.issue.create") return { result: { id: "new1" } };
      throw new Error(`unexpected ${method}`);
    });
    return { transport: createSnapshotTransport({ call, ttlMs: 0 }), calls };
  }

  it("maps the draft into an allowlisted create with a UI token", async () => {
    const { transport, calls } = harness({ enabled: true, create: true });
    const payload = await transport.request("factory.cards.create", {
      title: "A new ticket",
      status: "open",
      priority: "urgent",
      labels: ["area:ui"],
      agentId: "programador",
      notes: "body",
    });

    const write = calls.find((entry) => entry.method === "factory.write.issue.create");
    expect(write?.params).toMatchObject({
      workspaceId: "alpha",
      title: "A new ticket",
      status: "open",
      priority: 0,
      labels: ["area:ui"],
      assignee: "programador",
      description: "body",
    });
    expect((write?.params as { externalRef: string }).externalRef).toMatch(/^ui:[A-Za-z0-9-]{8,64}$/);
    expect(payload).toMatchObject({ card: { id: "new1" } });
  });

  it("refuses to create when the capability does not allow it", async () => {
    const { transport } = harness({ enabled: true, create: false });
    await expect(
      transport.request("factory.cards.create", { title: "x", status: "open" }),
    ).rejects.toMatchObject({ code: "WRITES_DISABLED" });
  });

  it("routes an explicit create and its follow-up read to the selected store", async () => {
    const calls: { method: string; params: unknown }[] = [];
    const call = vi.fn(async (method: string, params?: unknown) => {
      calls.push({ method, params });
      if (method === "factory.viewer.workspaces.list") {
        return {
          workspaces: [{ id: "alpha" }, { id: "beta" }],
          writes: { enabled: true, create: true },
        };
      }
      if (method === "factory.write.issue.create") return { result: { id: "same-id" } };
      if (method === "factory.viewer.snapshot.refresh") return { accepted: true };
      if (method === "factory.viewer.snapshot.read") {
        return {
          ...snapshot(),
          workspaceId: "beta",
          boards: [{
            key: "same-board",
            epicId: "board-beta",
            columns: [{ status: "open", issues: [row("same-id", { title: "Only beta" })] }],
          }],
        };
      }
      throw new Error(`unexpected ${method}`);
    });
    const transport = createSnapshotTransport({ call, ttlMs: 0 });
    transport.selectWorkspace("alpha");

    const result = await transport.request("factory.cards.create", {
      workspaceId: "beta",
      boardId: "same-board",
      title: "Only beta",
      status: "open",
    });

    expect(result).toMatchObject({ workspaceId: "beta", card: { id: "same-id" } });
    expect(calls.filter((entry) => entry.method === "factory.write.issue.create").map((entry) => entry.params))
      .toEqual([expect.objectContaining({ workspaceId: "beta", boardId: "same-board" })]);
    expect(calls.filter((entry) => entry.method === "factory.viewer.snapshot.refresh").map((entry) => entry.params))
      .toEqual([{ workspaceId: "beta" }]);
    expect(calls.some((entry) =>
      entry.method.startsWith("factory.viewer.snapshot") &&
      (entry.params as { workspaceId?: string } | undefined)?.workspaceId === "alpha"
    )).toBe(false);
  });

  it("rejects a destination that disappeared before create without falling back", async () => {
    let listReads = 0;
    const call = vi.fn(async (method: string) => {
      if (method === "factory.viewer.workspaces.list") {
        listReads += 1;
        return {
          workspaces: listReads === 1
            ? [{ id: "alpha" }, { id: "beta" }]
            : [{ id: "alpha" }],
          writes: { enabled: true, create: true },
        };
      }
      if (method === "factory.write.issue.create") throw new Error("must not write");
      throw new Error(`unexpected ${method}`);
    });
    const transport = createSnapshotTransport({ call, ttlMs: 0 });

    await expect(transport.request("factory.cards.create", {
      workspaceId: "beta",
      title: "Do not fallback",
      status: "open",
    })).rejects.toMatchObject({ code: "UNKNOWN_WORKSPACE" });
    expect(call).not.toHaveBeenCalledWith("factory.write.issue.create", expect.anything());
  });

  it("requires an explicit destination when several stores exist", async () => {
    const call = vi.fn(async (method: string) => {
      if (method === "factory.viewer.workspaces.list") {
        return {
          workspaces: [{ id: "alpha" }, { id: "beta" }],
          writes: { enabled: true, create: true },
        };
      }
      throw new Error(`unexpected ${method}`);
    });
    const transport = createSnapshotTransport({ call, ttlMs: 0 });

    await expect(transport.request("factory.cards.create", {
      title: "Ambiguous",
      status: "open",
    })).rejects.toMatchObject({ code: "WORKSPACE_UNSET" });
  });
});

describe("host phase dispatch delegation", () => {
  function phaseTransport(input: {
    status?: string;
    result?: Record<string, unknown>;
    comments?: unknown[];
    actions?: { title: string; text: string; confirm: boolean }[];
  } = {}) {
    const live = row("a1", { status: input.status ?? "open", assignee: "programador" });
    const calls: { method: string; params: unknown }[] = [];
    const call = vi.fn(async (method: string, params?: unknown) => {
      calls.push({ method, params });
      if (method === "factory.viewer.workspaces.list") return {
        schemaVersion: 1,
        workspaces: [{ id: "alpha", name: "Alpha" }],
        prompts: { actions: input.actions ?? [] },
        writes: { enabled: true, delivery: { integration: true } },
      };
      if (method === "factory.viewer.snapshot.read") {
        const snap = snapshot();
        return { ...snap, boards: [{ ...snap.boards[0], columns: [{ status: live.status, issues: [live] }] }] };
      }
      if (method === "factory.viewer.issues.read") return { issue: live };
      if (method === "factory.viewer.issues.comments") return { comments: input.comments ?? [] };
      if (method === "factory.write.issue.comment") return { added: true };
      if (method === "factory.write.ticket.phaseDispatch") return {
        state: "accepted", sessionKey: "agent:programador:primary", resolution: "created",
        ...input.result,
      };
      throw new Error(`unexpected ${method}`);
    });
    return { calls, transport: createSnapshotTransport({ call, ttlMs: 0 }) };
  }

  it.each([
    ["factory.cards.start", "implementation"],
    ["factory.cards.resume", "resume"],
  ] as const)("delegates %s without browser-side session effects", async (method, phase) => {
    const fixture = phaseTransport({ status: phase === "resume" ? "blocked" : "open" });
    await expect(fixture.transport.request(method, { id: "a1" })).resolves.toMatchObject({ sessionKey: "agent:programador:primary" });
    expect(fixture.calls.filter((entry) => entry.method === "factory.write.ticket.phaseDispatch")).toHaveLength(1);
    expect(fixture.calls.find((entry) => entry.method === "factory.write.ticket.phaseDispatch")?.params).toMatchObject({
      workspaceId: "alpha", ticketId: "a1", phase, initiator: "manual",
    });
    expect(fixture.calls.some((entry) => ["sessions.create", "sessions.send", "chat.send", "sessions.pluginPatch"].includes(entry.method))).toBe(false);
  });

  it("surfaces a partial dispatch without reporting an accepted session", async () => {
    const fixture = phaseTransport({ result: { state: "partial", sessionKey: undefined, code: "MESSAGE_FAILED", reason: "uncertain" } });
    await expect(fixture.transport.request("factory.cards.start", { id: "a1" })).rejects.toMatchObject({
      code: "MESSAGE_FAILED",
      phaseDispatch: { state: "partial", code: "MESSAGE_FAILED" },
    });
  });

  it("delegates Discuss and custom actions as phase intent only", async () => {
    const fixture = phaseTransport({ actions: [{ title: "Check", text: "Check {{ticket}}", confirm: false }] });
    await fixture.transport.request("factory.cards.discuss", { id: "a1", agentId: "reviewer" });
    await fixture.transport.request("factory.cards.runAction", { id: "a1", title: "Check" });
    const dispatches = fixture.calls.filter((entry) => entry.method === "factory.write.ticket.phaseDispatch");
    expect(dispatches.map((entry) => (entry.params as { phase: string }).phase)).toEqual(["discussion", "action"]);
    expect(dispatches[1]?.params).toMatchObject({ customAction: { title: "Check" } });
  });

  it("delegates unblock answer persistence and host dispatch without changing status locally", async () => {
    const fixture = phaseTransport({
      status: "blocked",
      comments: [{
        id: "blocked-1", author: "programador", createdAt: "2026-11-17T10:00:00Z",
        text: "PROGRESS: BLOCKED: TEXT: Need input\nPROGRESS: BLOCKED: QUESTION: Which environment?"
      }],
    });
    await fixture.transport.request("factory.cards.unblock", { id: "a1", reportId: "blocked-1", answers: [{ number: 1, text: "staging" }] });
    const effects = fixture.calls.map((entry) => entry.method);
    expect(effects).not.toContain("factory.write.issue.comment");
    expect(fixture.calls.find((entry) => entry.method === "factory.write.ticket.phaseDispatch")?.params).toMatchObject({
      phase: "unblock",
      unblock: {
        reportId: "blocked-1",
        answers: [{ number: 1, question: "Which environment?", answer: "staging" }],
      },
    });
    expect(effects).not.toContain("factory.write.issue.status");
  });

  it("reports an active-session race while retaining the host-dispatch failure", async () => {
    const fixture = phaseTransport({
      status: "blocked",
      comments: [{
        id: "blocked-1", author: "programador", createdAt: "2026-11-17T10:00:00Z",
        text: "PROGRESS: BLOCKED: TEXT: Need input\nPROGRESS: BLOCKED: QUESTION: Which environment?",
      }],
      result: {
        state: "failed",
        code: "SESSION_ACTIVE",
        reason: "The agent is still responding in this ticket’s session.",
      },
    });

    await expect(fixture.transport.request("factory.cards.unblock", {
      id: "a1",
      reportId: "blocked-1",
      answers: [{ number: 1, text: "staging" }],
    })).resolves.toMatchObject({
      phaseDispatch: { state: "failed", code: "SESSION_ACTIVE" },
    });
    expect(fixture.calls.some((entry) => entry.method === "factory.write.issue.comment")).toBe(false);
    expect(fixture.calls.some((entry) =>
      ["sessions.send", "chat.send", "factory.write.issue.status"].includes(entry.method),
    )).toBe(false);
  });
});

describe("cascade alias", () => {
  function harness(options: { enabled?: boolean } = {}) {
    const calls: { method: string; params: unknown }[] = [];
    const call = vi.fn(async (method: string, params?: unknown) => {
      calls.push({ method, params });
      if (method === "factory.viewer.workspaces.list") {
        return {
          schemaVersion: 1,
          workspaces: [{ id: "alpha" }],
          writes: { enabled: options.enabled !== false },
        };
      }
      if (method === "factory.viewer.issues.read") {
        return { issue: { ...row("ep-1"), issueType: "epic", assignee: "programador" } };
      }
      if (method === "factory.viewer.issues.assignCascadePlan") {
        return {
          plan: {
            epic: { id: "ep-1", title: "Epic", issueType: "epic", status: "open", assignee: "" },
            assignee: "writer",
            entries: [],
            counts: { found: 0, assign: 0, reassign: 0, same: 0, conflict: 0, blocked: 0 },
            caps: {
              maxDepth: 4,
              maxDescendants: 100,
              depthReached: false,
              countReached: false,
              unreadable: [],
              invalidRows: 0,
            },
          },
        };
      }
      if (method === "factory.write.issue.assignCascade") {
        return { result: { epicId: "ep-1", assignee: "writer", assigned: ["a"], caps: {} } };
      }
      throw new Error(`unexpected ${method}`);
    });
    return { transport: createSnapshotTransport({ call, ttlMs: 0 }), calls };
  }

  it("reads the plan with the workspace resolved and no write", async () => {
    const { transport, calls } = harness();
    const payload = (await transport.request("factory.cards.assignCascadePlan", {
      id: "ep-1",
      agentId: "writer",
    })) as { plan?: { counts?: { found: number } } };
    expect(payload.plan?.counts?.found).toBe(0);
    const plan = calls.find((entry) => entry.method === "factory.viewer.issues.assignCascadePlan");
    expect(plan?.params).toEqual({ workspaceId: "alpha", issueId: "ep-1", assignee: "writer" });
    expect(calls.some((entry) => entry.method.startsWith("factory.write."))).toBe(false);
  });

  it("maps the cascade write and returns its report", async () => {
    const { transport, calls } = harness();
    const payload = (await transport.request("factory.cards.assignCascade", {
      id: "ep-1",
      agentId: "writer",
      expectedAssignee: "",
      reassignExisting: true,
    })) as { card?: { id: string }; cascade?: { assigned: string[] } };
    const write = calls.find((entry) => entry.method === "factory.write.issue.assignCascade");
    expect(write?.params).toMatchObject({
      workspaceId: "alpha",
      issueId: "ep-1",
      assignee: "writer",
      expectedAssignee: "",
      reassignExisting: true,
    });
    expect(payload.card?.id).toBe("ep-1");
    expect(payload.cascade?.assigned).toEqual(["a"]);
  });

  it("is unavailable without the write capability", async () => {
    const { transport } = harness({ enabled: false });
    await expect(
      transport.request("factory.cards.assignCascade", {
        id: "ep-1",
        agentId: "writer",
        expectedAssignee: "",
      }),
    ).rejects.toMatchObject({ code: "WRITES_DISABLED" });
  });
});

describe("record integration alias", () => {
  it("delegates integration instead of bypassing the integrator", async () => {
    const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
    const call = vi.fn(async (method: string, params: Record<string, unknown> = {}) => {
      calls.push({ method, params });
      if (method === "factory.viewer.workspaces.list") {
        return {
          schemaVersion: 1,
          workspaces: [{ id: "alpha", name: "Alpha store" }],
          writes: { enabled: true },
          delivery: { integration: true },
        };
      }
      if (method === "factory.viewer.snapshot.read") {
        return {
          ...snapshot(),
          delivery: {
            status: "initialized",
            revision: "v1:test",
            policy: { integrationMode: "direct_merge", targetBranch: "main" },
          },
        };
      }
      if (method === "factory.viewer.issues.read") {
        return {
          schemaVersion: 1,
          workspaceId: "alpha",
          issue: {
            ...row("a1"),
            status: "ready_to_integrate",
            assignee: "programador",
          },
        };
      }
      if (method === "factory.write.ticket.phaseDispatch") return {
        state: "failed", code: "DELIVERY_BLOCKED", reason: "verified worktree unavailable",
      };
      if (method === "factory.write.delivery.integration") return { ok: true };
      throw new Error(`unexpected ${method}`);
    });
    const transport = createSnapshotTransport({ call, ttlMs: 0 });

    await expect(transport.request("factory.cards.recordIntegration", { id: "a1" }))
      .rejects.toMatchObject({
        code: "DELIVERY_BLOCKED",
        phaseDispatch: { state: "failed", code: "DELIVERY_BLOCKED" },
      });

    const write = calls.find((entry) => entry.method === "factory.write.delivery.integration");
    expect(write).toBeUndefined();
    expect(calls.some((entry) => entry.method === "factory.write.ticket.phaseDispatch")).toBe(true);
  });
});
