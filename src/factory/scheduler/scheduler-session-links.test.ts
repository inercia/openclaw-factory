import { describe, expect, it } from "vitest";
import {
  managedCheckoutFor,
  readBackendManagedCheckouts,
  resolvePrimarySessionLink,
  resolvePrimarySessionLinkWithRunState,
} from "./scheduler-session-links.ts";

const REPOSITORY = "/srv/code/openclaw-factory";

interface RowSpec {
  readonly key: string;
  readonly spawnedCwd?: string;
  readonly sessionRoot?: string;
  readonly repositoryRoot?: string;
  readonly branch?: string;
  readonly updatedAt?: number;
  readonly archivedAt?: number;
  readonly hasActiveRun?: boolean;
  readonly status?: string;
  readonly lastRunId?: string;
  readonly ticket?: Record<string, unknown>;
}

function runtimeOf(rows: readonly RowSpec[], terminalStatus: string | ((runId: string) => string) = "ok") {
  return {
    subagent: { waitForRun: async ({ runId }: { runId: string }) => ({
      status: typeof terminalStatus === "function" ? terminalStatus(runId) : terminalStatus,
      runId,
    }) },
    agent: {
      session: {
        listSessionEntries: () =>
          rows.map((row) => ({
            sessionKey: row.key,
            entry: {
              ...(row.spawnedCwd ? { spawnedCwd: row.spawnedCwd } : {}),
              ...(row.sessionRoot ? { sessionRoot: row.sessionRoot } : {}),
              ...(row.updatedAt ? { updatedAt: row.updatedAt } : {}),
              ...(row.archivedAt ? { archivedAt: row.archivedAt } : {}),
              ...(row.hasActiveRun !== undefined ? { hasActiveRun: row.hasActiveRun } : {}),
              ...(row.status ? { status: row.status } : {}),
              ...(row.lastRunId ? { lastRunId: row.lastRunId } : {}),
              ...(row.repositoryRoot
                ? {
                    worktree: {
                      repoRoot: row.repositoryRoot,
                      ...(row.branch ? { branch: row.branch } : {}),
                    },
                  }
                : {}),
              ...(row.ticket ? { pluginExtensions: { factory: { ticket: row.ticket } } } : {}),
            },
          })),
      },
    },
  };
}

function ticketLink(ticketId: string) {
  return {
    schemaVersion: 1,
    workspaceId: "openclaw-factory",
    ticketId,
    launchSource: "scheduler",
    startedAt: "2026-11-26T00:00:00.000Z",
  };
}

describe("managed checkout attribution", () => {
  it("resolves a subagent-owned checkout from the repository and branch", () => {
    const runtime = runtimeOf([{
      key: "agent:programador:subagent:0a4cacc5",
      spawnedCwd: "/srv/openclaw/worktrees/example/ob-3i5-204",
      repositoryRoot: REPOSITORY,
      branch: "openclaw/ob-3i5-204",
      updatedAt: Date.parse("2026-11-26T10:00:00.000Z"),
    }]);
    const resolved = resolvePrimarySessionLink(runtime, ["programador"], {
      workspaceId: "openclaw-factory",
      ticketId: "ob-3i5.204",
      repositoryRoot: REPOSITORY,
    });
    expect(resolved).toMatchObject({
      sessionKey: "agent:programador:subagent:0a4cacc5",
      agentId: "programador",
      linkedAt: "2026-11-26T10:00:00.000Z",
      verifiedWorktree: "/srv/openclaw/worktrees/example/ob-3i5-204",
      verifiedWorktreeBranch: "openclaw/ob-3i5-204",
    });
  });

  it("accepts a configured branch prefix before the ticket slug", () => {
    const runtime = runtimeOf([{
      key: "agent:programador:subagent:prefixed",
      spawnedCwd: "/srv/openclaw/worktrees/example/bead-ob-3i5-191",
      repositoryRoot: REPOSITORY,
      branch: "openclaw/bead-ob-3i5-191",
      updatedAt: Date.parse("2026-11-26T10:00:00.000Z"),
    }]);
    const owners = readBackendManagedCheckouts(runtime, ["programador"]);
    expect(managedCheckoutFor(owners, { repositoryRoot: REPOSITORY, ticketId: "ob-3i5.191" }))
      .toMatchObject({ sessionKey: "agent:programador:subagent:prefixed" });
  });

  it("refuses a checkout from a foreign repository", () => {
    const runtime = runtimeOf([{
      key: "agent:programador:subagent:foreign",
      spawnedCwd: "/srv/openclaw/worktrees/other/ob-3i5.204",
      repositoryRoot: "/srv/code/other-repo",
      branch: "openclaw/ob-3i5-204",
      updatedAt: Date.parse("2026-11-26T10:00:00.000Z"),
    }]);
    expect(resolvePrimarySessionLink(runtime, ["programador"], {
      workspaceId: "openclaw-factory",
      ticketId: "ob-3i5.204",
      repositoryRoot: REPOSITORY,
    })).toBeUndefined();
  });

  it("refuses a checkout whose branch does not name the ticket", () => {
    const runtime = runtimeOf([{
      key: "agent:programador:subagent:wrong-branch",
      spawnedCwd: "/srv/openclaw/worktrees/example/ob-3i5-205",
      repositoryRoot: REPOSITORY,
      branch: "openclaw/ob-3i5-205",
      updatedAt: Date.parse("2026-11-26T10:00:00.000Z"),
    }]);
    expect(resolvePrimarySessionLink(runtime, ["programador"], {
      workspaceId: "openclaw-factory",
      ticketId: "ob-3i5.204",
      repositoryRoot: REPOSITORY,
    })).toBeUndefined();
  });

  it("leaves an archived-only checkout unresolved", () => {
    const runtime = runtimeOf([{
      key: "agent:programador:subagent:archived",
      spawnedCwd: "/srv/openclaw/worktrees/example/ob-3i5-204",
      repositoryRoot: REPOSITORY,
      branch: "openclaw/ob-3i5-204",
      updatedAt: Date.parse("2026-11-26T10:00:00.000Z"),
      archivedAt: Date.parse("2026-11-26T11:00:00.000Z"),
    }]);
    expect(resolvePrimarySessionLink(runtime, ["programador"], {
      workspaceId: "openclaw-factory",
      ticketId: "ob-3i5.204",
      repositoryRoot: REPOSITORY,
    })).toBeUndefined();
  });

  it("preserves ambiguity when two live reviewer role links claim the ticket", () => {
    const primary = ticketLink("ob-3i5.204");
    const reviewer = (key: string) => ({
      ...primary,
      role: "reviewer",
      actor: "factory-reviewer-ob-3i5.204",
      schedulerRunId: `run-${key}`,
    });
    const runtime = runtimeOf([
      {
        key: "agent:programador:factory:primary",
        ticket: primary,
        updatedAt: Date.parse("2026-11-26T09:00:00.000Z"),
      },
      {
        key: "agent:programador:factory:first-reviewer",
        ticket: reviewer("first"),
        updatedAt: Date.parse("2026-11-26T10:00:00.000Z"),
      },
      {
        key: "agent:programador:factory:second-reviewer",
        ticket: reviewer("second"),
        updatedAt: Date.parse("2026-11-26T10:01:00.000Z"),
      },
    ]);
    const resolved = resolvePrimarySessionLink(runtime, ["programador"], {
      workspaceId: "openclaw-factory",
      ticketId: "ob-3i5.204",
    });
    expect(resolved).toMatchObject({
      sessionKey: "agent:programador:factory:primary",
      reviewerAmbiguous: true,
    });
    expect(resolved?.reviewer).toBeUndefined();
  });

  it.each([
    [{ hasActiveRun: true }, { hasActiveRun: true }],
    [{ status: "running" }, { status: "running" }],
    [{ hasActiveRun: undefined }, {}],
  ])("preserves reviewer run state %j", (state, expected) => {
    const primary = ticketLink("ob-3i5.204");
    const runtime = runtimeOf([
      { key: "agent:programador:factory:primary", ticket: primary },
      {
        key: "agent:programador:factory:reviewer",
        ticket: { ...primary, role: "reviewer", actor: "factory-reviewer-ob-3i5.204", schedulerRunId: "run-review" },
        ...state,
      },
    ]);
    const resolved = resolvePrimarySessionLink(runtime, ["programador"], {
      workspaceId: "openclaw-factory",
      ticketId: "ob-3i5.204",
    });
    expect(resolved?.reviewer).toMatchObject(expected);
  });

  it("keeps two live candidates unresolved", () => {
    const runtime = runtimeOf([
      {
        key: "agent:programador:subagent:first",
        spawnedCwd: "/srv/openclaw/worktrees/example/ob-3i5-204",
        repositoryRoot: REPOSITORY,
        branch: "openclaw/ob-3i5-204",
        updatedAt: Date.parse("2026-11-26T10:00:00.000Z"),
      },
      {
        key: "agent:programador:subagent:second",
        spawnedCwd: "/srv/openclaw/worktrees/example/ob-3i5-204-copy",
        repositoryRoot: REPOSITORY,
        branch: "openclaw/ob-3i5-204",
        updatedAt: Date.parse("2026-11-26T10:05:00.000Z"),
      },
    ]);
    expect(resolvePrimarySessionLink(runtime, ["programador"], {
      workspaceId: "openclaw-factory",
      ticketId: "ob-3i5.204",
      repositoryRoot: REPOSITORY,
    })).toBeUndefined();
  });

  it("hydrates terminal reviewer run state before delivery resolution", async () => {
    const runtime = runtimeOf([
      { key: "agent:programador:factory:primary", ticket: ticketLink("ob-3i5.204") },
      {
        key: "agent:programador:factory:reviewer",
        ticket: { ...ticketLink("ob-3i5.204"), role: "reviewer", actor: "factory-reviewer-ob-3i5.204", schedulerRunId: "run-review" },
      },
    ]);
    const resolved = await resolvePrimarySessionLinkWithRunState(runtime, ["programador"], {
      workspaceId: "openclaw-factory",
      ticketId: "ob-3i5.204",
    });
    expect(resolved?.reviewer).toMatchObject({ runId: "run-review", hasActiveRun: false, status: "ok" });
  });

  it("hydrates the latest session run instead of an older scheduler-owned run", async () => {
    const runtime = runtimeOf([{
      key: "agent:programador:factory:primary",
      lastRunId: "run-manual",
      ticket: { ...ticketLink("ob-3i5.204"), schedulerRunId: "run-scheduler-old" },
    }], (runId) => runId === "run-manual" ? "running" : "ok");

    const resolved = await resolvePrimarySessionLinkWithRunState(runtime, ["programador"], {
      workspaceId: "openclaw-factory",
      ticketId: "ob-3i5.204",
    });

    expect(resolved).toMatchObject({
      sessionKey: "agent:programador:factory:primary",
      runId: "run-manual",
      hasActiveRun: true,
      status: "running",
    });
  });

  it("keeps a linked session primary and never borrows another session's checkout", () => {
    const runtime = runtimeOf([
      {
        key: "agent:programador:factory:linked",
        ticket: ticketLink("ob-3i5.204"),
        updatedAt: Date.parse("2026-11-26T09:00:00.000Z"),
      },
      {
        key: "agent:programador:subagent:owner",
        spawnedCwd: "/srv/openclaw/worktrees/example/ob-3i5-204",
        repositoryRoot: REPOSITORY,
        branch: "openclaw/ob-3i5-204",
        updatedAt: Date.parse("2026-11-26T10:00:00.000Z"),
      },
    ]);
    const resolved = resolvePrimarySessionLink(runtime, ["programador"], {
      workspaceId: "openclaw-factory",
      ticketId: "ob-3i5.204",
      repositoryRoot: REPOSITORY,
    });
    expect(resolved).toMatchObject({
      sessionKey: "agent:programador:factory:linked",
      linkedAt: "2026-11-26T00:00:00.000Z",
    });
    expect(resolved?.verifiedWorktree).toBeUndefined();
  });
});
