import { describe, expect, it } from "vitest";
import { call, resolution, setup } from "./fixtures.test-support.ts";

describe("factory.viewer.worktrees.inspect", () => {
  it("reports the managed-worktree policy with the other session settings", async () => {
    const { registered } = setup({
      sessions: {
        group: "Factory work",
      openAfterStart: true,
        worktree: "auto",
        worktreeBaseRef: "main",
        worktreeName: "ticket",
      },
    });
    const response = await call(
      registered,
      "factory.viewer.workspaces.list",
      {},
      ["operator.read", "ws:alpha"],
    );
    expect(response.ok).toBe(true);
    expect((response.payload as { sessions: unknown }).sessions).toMatchObject({
      group: "Factory work",
      openAfterStart: true,
      worktree: { mode: "auto", baseRef: "main", name: "ticket" },
    });
  });

  it("verifies a recorded path against the configured workspace root", async () => {
    const seen: unknown[] = [];
    const { registered } = setup({
      inspectWorktree: async (input) => {
        seen.push(input);
        return {
          ok: true,
          branch: "ticket/fx-1",
          currentBranch: "ticket/fx-1",
          dirty: false,
          ahead: 0,
        };
      },
    });
    const response = await call(
      registered,
      "factory.viewer.worktrees.inspect",
      { workspaceId: "alpha", worktree: "/srv/wt", branch: "ticket/fx-1", baseRef: "main" },
      ["operator.read", "ws:alpha"],
    );
    expect(response.ok, JSON.stringify(response.error)).toBe(true);
    expect(seen).toEqual([
      {
        root: expect.stringContaining("alpha") as unknown as string,
        path: "/srv/wt",
        branch: "ticket/fx-1",
        baseRef: "main",
      },
    ]);
    const payload = response.payload as Record<string, unknown>;
    expect(payload).toMatchObject({
      ok: true,
      path: "/srv/wt",
      branch: "ticket/fx-1",
      dirty: false,
      ahead: 0,
    });
    // File-system roots stay server-side.
    expect(payload).not.toHaveProperty("root");
  });

  it("reports an unusable path without throwing", async () => {
    const { registered } = setup({
      inspectWorktree: async () => ({ ok: false, reason: "missing", detail: "the recorded path does not exist" }),
    });
    const response = await call(
      registered,
      "factory.viewer.worktrees.inspect",
      { workspaceId: "alpha", worktree: "/srv/gone" },
      ["operator.read", "ws:alpha"],
    );
    expect(response.ok, JSON.stringify(response.error)).toBe(true);
    expect(response.payload).toMatchObject({ ok: false, reason: "missing" });
  });

  it("rejects a relative path before inspecting it", async () => {
    let called = false;
    const { registered } = setup({
      inspectWorktree: async () => {
        called = true;
        return { ok: true };
      },
    });
    const response = await call(
      registered,
      "factory.viewer.worktrees.inspect",
      { workspaceId: "alpha", worktree: "relative/wt" },
      ["operator.read", "ws:alpha"],
    );
    expect(response.ok).toBe(false);
    expect(response.error?.code).toBe("INVALID_REQUEST");
    expect(called).toBe(false);
  });

  it("returns the managed source root only to authorized workspace writers", async () => {
    const { registered } = setup({
      writes: { enabled: true, allowDelete: false, workspaces: ["alpha"] },
      writer: { write: async () => ({ ok: true, value: null, durationMs: 1 }) },
      resolveWorktreeSourceRoot: async () => "/srv/project",
    });
    const forbidden = await call(
      registered,
      "factory.viewer.worktrees.source",
      { workspaceId: "alpha" },
      ["operator.read", "ws:alpha"],
    );
    expect(forbidden.error?.code).toBe("FORBIDDEN");
    const response = await call(
      registered,
      "factory.viewer.worktrees.source",
      { workspaceId: "alpha" },
      ["operator.write", "ws:alpha"],
    );
    expect(response.ok).toBe(true);
    expect(response.payload).toMatchObject({ workspaceId: "alpha", cwd: "/srv/project" });
    expect(response.payload).not.toHaveProperty("root");
  });

  it("runs the leftover preflight only for authorized workspace writers", async () => {
    const seen: unknown[] = [];
    const { registered } = setup({
      writes: { enabled: true, allowDelete: false, workspaces: ["alpha"] },
      writer: { write: async () => ({ ok: true, value: null, durationMs: 1 }) },
      resolveWorktreeSourceRoot: async () => "/srv/project",
      preflightManagedWorktree: async (input) => {
        seen.push(input);
        return { state: "blocked", branch: "openclaw/ob-1", reason: "dirty", detail: "dirty" };
      },
    });
    const forbidden = await call(
      registered,
      "factory.viewer.worktrees.preflight",
      { workspaceId: "alpha", name: "ob-1" },
      ["operator.read", "ws:alpha"],
    );
    expect(forbidden.error?.code).toBe("FORBIDDEN");
    expect(seen).toEqual([]);
    const bad = await call(
      registered,
      "factory.viewer.worktrees.preflight",
      { workspaceId: "alpha", name: "../x" },
      ["operator.write", "ws:alpha"],
    );
    expect(bad.error?.code).toBe("INVALID_REQUEST");
    const ok = await call(
      registered,
      "factory.viewer.worktrees.preflight",
      { workspaceId: "alpha", name: "ob-1", baseRef: "main" },
      ["operator.write", "ws:alpha"],
    );
    expect(ok.ok).toBe(true);
    expect(ok.payload).toMatchObject({ state: "blocked", branch: "openclaw/ob-1" });
    expect(seen).toEqual([{ root: "/srv/project", name: "ob-1", baseRef: "main" }]);
  });

  it("fails managed source resolution clearly for a non-Git workspace", async () => {
    const { registered } = setup({
      writes: { enabled: true, allowDelete: false, workspaces: ["alpha"] },
      writer: { write: async () => ({ ok: true, value: null, durationMs: 1 }) },
      resolveWorktreeSourceRoot: async () => {
        throw new Error("not a git repository");
      },
    });
    const response = await call(
      registered,
      "factory.viewer.worktrees.source",
      { workspaceId: "alpha" },
      ["operator.write", "ws:alpha"],
    );
    expect(response.error).toMatchObject({
      code: "WORKSPACE_NOT_GIT",
      message: expect.stringContaining('Workspace "alpha"'),
    });
  });
});
