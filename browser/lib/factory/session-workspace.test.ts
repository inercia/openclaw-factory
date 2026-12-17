import { describe, expect, it, vi } from "vitest";

import {
  managedWorktreeName,
  resolveSessionWorkspace,
  sessionWorkspaceLogLine,
  type WorktreeInspectionResult,
} from "./session-workspace.ts";

const ok: WorktreeInspectionResult = { ok: true };
const missing: WorktreeInspectionResult = {
  ok: false,
  reason: "missing",
  detail: "the recorded path does not exist",
};

describe("resolveSessionWorkspace", () => {
  it("prefers a verified ticket worktree when managed isolation is off", async () => {
    const inspect = vi.fn(async () => ({ ok: true, branch: "ticket/a1", currentBranch: "ticket/a1" }));
    const plan = await resolveSessionWorkspace({
      row: { worktree: "/srv/wt", worktreeBranch: "ticket/a1", workdir: "/srv/plain" },
      ticketId: "a1",
      policy: { mode: "off" },
      inspect,
    });
    expect(inspect).toHaveBeenCalledWith("/srv/wt", "ticket/a1", undefined);
    expect(plan).toMatchObject({ kind: "ticket-worktree", cwd: "/srv/wt", branch: "ticket/a1" });
    expect(plan.worktree).toBeUndefined();
  });

  it("reports a recorded branch that the checkout no longer has, without changing it", async () => {
    const plan = await resolveSessionWorkspace({
      row: { worktree: "/srv/wt", worktreeBranch: "ticket/a1" },
      ticketId: "a1",
      policy: { mode: "off" },
      inspect: async () => ({ ok: true, branch: "ticket/a1", currentBranch: "other" }),
    });
    expect(plan.cwd).toBe("/srv/wt");
    expect(plan.warning).toContain("ticket/a1");
    expect(plan.warning).toContain("other");
    // Guidance repeats what git reported, never the recorded (expected) branch.
    expect(plan.observedBranch).toBe("other");
  });

  it("falls back with a warning naming the path when the worktree is gone", async () => {
    const plan = await resolveSessionWorkspace({
      row: { worktree: "/srv/gone", workdir: "/srv/plain" },
      ticketId: "a1",
      policy: { mode: "off" },
      inspect: async () => missing,
    });
    expect(plan).toMatchObject({ kind: "ticket-directory", cwd: "/srv/plain" });
    expect(plan.warning).toContain("/srv/gone");
    expect(plan.warning).toContain("does not exist");
  });

  it("ignores a stale recorded path when isolation is required", async () => {
    const plan = await resolveSessionWorkspace({
      row: { worktree: "/srv/gone" },
      ticketId: "a1",
      policy: { mode: "required", baseRef: "main" },
      inspect: async () => missing,
      sourceRoot: async () => "/srv/repo",
    });
    expect(plan).toMatchObject({ kind: "managed-worktree", cwd: "/srv/repo" });
    expect(plan.warning).toContain("stale");
  });

  it("creates a managed worktree for a ticket that names none when auto is on", async () => {
    const inspect = vi.fn(async () => ok);
    const plan = await resolveSessionWorkspace({
      row: { workdir: "/srv/plain" },
      ticketId: "ob-3i5.79",
      policy: { mode: "auto", baseRef: "main", name: "ticket" },
      sourceRoot: async () => "/srv/repo",
      inspect,
    });
    expect(plan).toEqual({
      kind: "managed-worktree",
      cwd: "/srv/repo",
      worktree: { baseRef: "main", name: "ticket-ob-3i5-79" },
      branch: "openclaw/ticket-ob-3i5-79",
    });
    expect(plan.cwd).toBe("/srv/repo");
    expect(inspect).not.toHaveBeenCalled();
  });

  it("uses the ticket directory when the policy is off", async () => {
    const plan = await resolveSessionWorkspace({
      row: { workdir: "/srv/plain" },
      ticketId: "a1",
      policy: { mode: "off" },
      inspect: async () => ok,
    });
    expect(plan).toEqual({ kind: "ticket-directory", cwd: "/srv/plain" });
  });

  it("uses the selected repository directly when managed isolation is none", async () => {
    const plan = await resolveSessionWorkspace({
      row: { repository: "/srv/project", worktreeMode: "none", workdir: "/srv/legacy" },
      ticketId: "a1",
      policy: { mode: "auto" },
      inspect: async () => ok,
    });
    expect(plan).toEqual({ kind: "ticket-directory", cwd: "/srv/project" });
  });

  it("uses the agent default when nothing is recorded", async () => {
    const plan = await resolveSessionWorkspace({
      row: {},
      ticketId: "a1",
      policy: { mode: "off" },
      inspect: async () => ok,
    });
    expect(plan).toEqual({ kind: "agent-default" });
  });

  it.each(["off", "auto", "required"] as const)(
    "resolves no-checkout without repository I/O under policy %s",
    async (mode) => {
      const inspect = vi.fn(async () => ok);
      const sourceRoot = vi.fn(async () => "/srv/repo");
      const preflight = vi.fn(async () => ({ state: "none" as const, branch: "openclaw/a1" }));
      const plan = await resolveSessionWorkspace({
        row: { integrationOverride: "none" },
        ticketId: "a1",
        policy: { mode },
        inspect,
        sourceRoot,
        preflight,
      });
      expect(plan).toEqual({ kind: "no-checkout" });
      expect(inspect).not.toHaveBeenCalled();
      expect(sourceRoot).not.toHaveBeenCalled();
      expect(preflight).not.toHaveBeenCalled();
    },
  );

  it("uses workdir as the no-checkout cwd", async () => {
    await expect(resolveSessionWorkspace({
      row: { integrationOverride: "none", workdir: "/srv/non-code" },
      ticketId: "a1",
      policy: { mode: "required" },
      inspect: vi.fn(),
    })).resolves.toEqual({ kind: "no-checkout", cwd: "/srv/non-code" });
  });

  it("surfaces no-checkout classification rejections before workspace I/O", async () => {
    const inspect = vi.fn();
    await expect(resolveSessionWorkspace({
      row: { integrationOverride: "none", worktree: "/srv/legacy" },
      ticketId: "a1",
      policy: { mode: "required" },
      inspect,
    })).rejects.toMatchObject({ code: "legacy_checkout_metadata" });
    expect(inspect).not.toHaveBeenCalled();
  });
});

describe("per-ticket managed worktree intent", () => {
  const policies: readonly { mode: "off" | "auto" | "required"; baseRef?: string; name?: string }[] = [
    { mode: "off" },
    { mode: "auto", baseRef: "main", name: "global" },
    { mode: "required", baseRef: "main", name: "global" },
  ];

  for (const policy of policies) {
    for (const legacy of [false, true]) {
      for (const intent of ["managed", "unset"] as const) {
        it(`intent ${intent} with policy ${policy.mode} and legacy path ${legacy ? "present" : "absent"}`, async () => {
          const inspect = vi.fn(async () => ({
            ok: true,
            branch: "ticket/a1",
            currentBranch: "ticket/a1",
            dirty: false,
            ahead: 0,
          }));
          const plan = await resolveSessionWorkspace({
            row: {
              ...(intent === "managed" ? { worktreeMode: "managed" as const, repository: "/srv/project" } : {}),
              ...(legacy ? { worktree: "/srv/wt", worktreeBranch: "ticket/a1" } : {}),
              workdir: "/srv/plain",
            },
            ticketId: "a1",
            policy,
            sourceRoot: async () => "/srv/repo",
            inspect,
          });

          const managed = intent === "managed" || policy.mode !== "off";
          if (legacy && !managed) {
            expect(plan).toMatchObject({ kind: "ticket-worktree", cwd: "/srv/wt", branch: "ticket/a1" });
            expect(plan.worktree).toBeUndefined();
            return;
          }

          if (managed) {
            expect(plan.kind).toBe("managed-worktree");
            expect(plan.cwd).toBe("/srv/repo");
            // The ticket names no prefix, so the global one still applies.
            expect(plan.worktree).toEqual({
              ...(policy.baseRef ? { baseRef: policy.baseRef } : {}),
              name: policy.name ? "global-a1" : "a1",
            });
            expect(plan.branch).toBe(policy.name ? "openclaw/global-a1" : "openclaw/a1");
            if (legacy) {
              expect(inspect).toHaveBeenCalledWith("/srv/wt", "ticket/a1", policy.baseRef);
              expect(plan.warning).toContain("stale and ignored");
            } else {
              expect(inspect).not.toHaveBeenCalled();
            }
            return;
          }

          expect(plan).toEqual({ kind: "ticket-directory", cwd: "/srv/plain" });
        });
      }
    }
  }

  it("lets the ticket override the global base ref and name prefix", async () => {
    const plan = await resolveSessionWorkspace({
      row: {
        repository: "/srv/project",
        worktreeMode: "managed",
        worktreeBaseRef: "release/2026",
        worktreeName: "ticket",
        workdir: "/srv/plain",
      },
      ticketId: "ob-3i5.132",
      policy: { mode: "required", baseRef: "main", name: "ticket" },
      sourceRoot: async () => "/srv/repo",
      inspect: async () => ok,
    });
    expect(plan).toEqual({
      kind: "managed-worktree",
      cwd: "/srv/repo",
      worktree: { baseRef: "release/2026", name: "ticket-ob-3i5-132" },
      branch: "openclaw/ticket-ob-3i5-132",
    });
  });

  it("ignores a clean verified legacy path when managed intent exists", async () => {
    const plan = await resolveSessionWorkspace({
      row: { repository: "/srv/project", worktreeMode: "managed", worktree: "/srv/wt" },
      ticketId: "a1",
      policy: { mode: "off" },
      sourceRoot: async () => "/srv/repo",
      inspect: async () => ({ ok: true, currentBranch: "ticket/a1", dirty: false, ahead: 0 }),
    });
    expect(plan).toMatchObject({ kind: "managed-worktree", cwd: "/srv/repo" });
    expect(plan.warning).toContain("/srv/wt");
    expect(plan.warning).toContain("stale and ignored");
  });

  for (const inspection of [
    { dirty: true, ahead: 0, expected: "uncommitted changes" },
    { dirty: false, ahead: 2, expected: "2 commits" },
  ]) {
    it(`refuses an unsafe legacy checkout: ${inspection.expected}`, async () => {
      await expect(
        resolveSessionWorkspace({
          row: { repository: "/srv/project", worktreeMode: "managed", worktree: "/srv/wt", worktreeBranch: "ticket/a1" },
          ticketId: "a1",
          policy: { mode: "off", baseRef: "main" },
          sourceRoot: async () => "/srv/repo",
          inspect: async () => ({
            ok: true,
            currentBranch: "ticket/a1",
            dirty: inspection.dirty,
            ahead: inspection.ahead,
          }),
        }),
      ).rejects.toMatchObject({
        code: "WORKTREE_UNSAFE",
        message: expect.stringContaining(inspection.expected),
      });
    });
  }

  it("refuses managed launch when an existing legacy checkout cannot be classified", async () => {
    await expect(
      resolveSessionWorkspace({
        row: { repository: "/srv/project", worktreeMode: "managed", worktree: "/srv/wt" },
        ticketId: "a1",
        policy: { mode: "off", baseRef: "main" },
        sourceRoot: async () => "/srv/repo",
        inspect: async () => ({
          ok: false,
          reason: "git_unavailable",
          detail: "commits beyond the base could not be read",
        }),
      }),
    ).rejects.toMatchObject({ code: "WORKTREE_UNVERIFIABLE" });
  });

  it("still isolates an intent ticket when a required policy finds the recorded path gone", async () => {
    const plan = await resolveSessionWorkspace({
      row: { repository: "/srv/project", worktreeMode: "managed", worktree: "/srv/gone", workdir: "/srv/plain" },
      ticketId: "a1",
      policy: { mode: "required" },
      sourceRoot: async () => "/srv/repo",
      inspect: async () => missing,
    });
    // The managed checkout satisfies the required isolation, so this is not a refusal.
    expect(plan).toMatchObject({ kind: "managed-worktree", worktree: { name: "a1" } });
    expect(plan.warning).toContain("/srv/gone");
  });

  it("fails managed launches when the workspace source is not a Git repository", async () => {
    await expect(
      resolveSessionWorkspace({
        row: { repository: "/srv/project", worktreeMode: "managed" },
        ticketId: "a1",
        policy: { mode: "off" },
        sourceRoot: async () => {
          throw new Error('Workspace "alpha" is not inside a Git repository');
        },
        inspect: async () => ok,
      }),
    ).rejects.toThrow("alpha");
  });

  it("refuses managed intent without an explicit repository before resolving the board", async () => {
    const sourceRoot = vi.fn(async () => "/srv/board-repository");
    await expect(
      resolveSessionWorkspace({
        row: { worktreeMode: "managed" },
        ticketId: "a1",
        policy: { mode: "off" },
        sourceRoot,
        inspect: async () => ok,
      }),
    ).rejects.toMatchObject({ code: "REPOSITORY_REQUIRED" });
    expect(sourceRoot).not.toHaveBeenCalled();
  });
});

describe("sessionWorkspaceLogLine", () => {
  it("names each of the four choices", () => {
    expect(
      sessionWorkspaceLogLine("a1", { kind: "ticket-worktree", cwd: "/srv/wt", branch: "ticket/a1" }),
    ).toContain("ticket worktree /srv/wt");
    expect(sessionWorkspaceLogLine("a1", { kind: "ticket-worktree", cwd: "/srv/wt" })).not.toContain(
      "branch",
    );
    expect(
      sessionWorkspaceLogLine("a1", { kind: "managed-worktree", worktree: { name: "x" }, branch: "openclaw/x" }),
    ).toContain("managed worktree x");
    expect(sessionWorkspaceLogLine("a1", { kind: "ticket-directory", cwd: "/srv/one" })).toContain(
      "ticket directory /srv/one",
    );
    expect(sessionWorkspaceLogLine("a1", { kind: "agent-default" })).toContain("agent default");
    expect(sessionWorkspaceLogLine("a1", { kind: "no-checkout" })).toBe(
      "no-checkout (agent default)",
    );
    expect(sessionWorkspaceLogLine("a1", { kind: "no-checkout", cwd: "/srv/ops" })).toBe(
      "no-checkout (workdir /srv/ops)",
    );
  });
});

describe("managedWorktreeName", () => {
  it("is protocol-safe and deterministic", () => {
    expect(managedWorktreeName("ob-3i5.79")).toBe("ob-3i5-79");
    expect(managedWorktreeName("ob-3i5.79", "ticket")).toBe("ticket-ob-3i5-79");
    expect(managedWorktreeName("")).toBe("ticket-work");
  });
});

describe("resolveSessionWorkspace leftover preflight", () => {
  const base = {
    row: {},
    ticketId: "ob-1",
    policy: { mode: "auto" as const },
    inspect: async () => ok,
    sourceRoot: async () => "/srv/project",
  };

  it("preflights the managed name and base ref before planning", async () => {
    const preflight = vi.fn(async () => ({ state: "none" as const, branch: "openclaw/ob-1" }));
    const plan = await resolveSessionWorkspace({
      ...base,
      policy: { mode: "auto", baseRef: "main" },
      preflight,
    });
    expect(preflight).toHaveBeenCalledWith({ name: "ob-1", baseRef: "main" });
    expect(plan.kind).toBe("managed-worktree");
    expect(plan.warning).toBeUndefined();
  });

  it("continues and reports a removed leftover", async () => {
    const plan = await resolveSessionWorkspace({
      ...base,
      preflight: async () => ({ state: "removed", branch: "openclaw/ob-1", path: "/wt/ob-1" }),
    });
    expect(plan.kind).toBe("managed-worktree");
    expect(plan.warning).toContain("openclaw/ob-1");
    expect(plan.warning).toContain("/wt/ob-1");
  });

  it("refuses with branch, path and actions when the leftover is not disposable", async () => {
    const error = await resolveSessionWorkspace({
      ...base,
      preflight: async () => ({
        state: "blocked",
        branch: "openclaw/ob-1",
        path: "/wt/ob-1",
        reason: "dirty",
        detail: "the worktree has uncommitted changes",
      }),
    }).catch((cause: unknown) => cause as Error & { code?: string });
    expect(error).toBeInstanceOf(Error);
    expect((error as Error & { code?: string }).code).toBe("WORKTREE_LEFTOVER");
    expect((error as Error).message).toContain("openclaw/ob-1");
    expect((error as Error).message).toContain("/wt/ob-1");
    expect((error as Error).message).toContain("uncommitted");
    expect((error as Error).message).toContain("merging");
  });

  it("does not preflight when no managed worktree is planned", async () => {
    const preflight = vi.fn();
    await resolveSessionWorkspace({ ...base, policy: { mode: "off" }, row: { workdir: "/x" }, preflight });
    expect(preflight).not.toHaveBeenCalled();
  });
});

describe("exclusive direct repository preflight", () => {
  const base = {
    ticketId: "ob-direct",
    row: { worktreeMode: "none" as const, repository: "/srv/project" },
    policy: { mode: "off" as const },
    exclusiveDirect: true,
    sourceRoot: async () => "/srv/project",
  };

  it("verifies a clean matching primary checkout without creating a worktree", async () => {
    const inspect = vi.fn(async () => ({ ok: true, dirty: false, currentBranch: "main" }));
    const plan = await resolveSessionWorkspace({ ...base, inspect });
    expect(plan).toMatchObject({ kind: "ticket-directory", cwd: "/srv/project", observedBranch: "main" });
    expect(inspect).toHaveBeenCalledWith("/srv/project");
  });

  it.each([
    [{ ok: false, reason: "missing", detail: "repository is missing" }, "DIRECT_REPOSITORY_UNVERIFIABLE"],
    [{ ok: true, dirty: true }, "DIRECT_REPOSITORY_DIRTY"],
  ])("refuses an unsafe primary checkout", async (inspection, code) => {
    await expect(resolveSessionWorkspace({
      ...base,
      inspect: async () => inspection,
    })).rejects.toMatchObject({ code });
  });

  it("refuses a repository that differs from the configured primary root", async () => {
    await expect(resolveSessionWorkspace({
      ...base,
      sourceRoot: async () => "/srv/other",
      inspect: async () => ({ ok: true }),
    })).rejects.toMatchObject({ code: "DIRECT_REPOSITORY_MISMATCH" });
  });
});
