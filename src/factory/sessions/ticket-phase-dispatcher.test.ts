import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createTicketPhaseDispatcher } from "./ticket-phase-dispatcher.ts";

const policy = {
  status: "initialized" as const,
  revision: "policy:1",
  deliveryKeys: [],
  defaultsApplied: [],
  unknownKeys: [],
  policy: {
    schemaVersion: 1 as const,
    integrationMode: "direct_merge" as const,
    targetBranch: "main",
    review: { required: true, reviewer: "agent" as const, independent: true },
    cleanup: { afterIntegration: "manual" as const },
    integration: { execution: "linked_session_prompt" as const, trigger: "automatic" as const },
  },
};

function fixture(options: {
  readonly integrationMode?: "direct_merge" | "pull_request";
  readonly sendError?: Error;
  readonly patchError?: Error;
  readonly patchErrorAfterRestore?: boolean;
  readonly mutateTicket?: (ticket: Record<string, any>) => void;
  readonly mutatePrimary?: (session: Record<string, unknown>) => void;
  readonly ambiguous?: boolean;
  readonly runState?: boolean | undefined;
  readonly managedWorkspaceHost?: boolean;
  readonly worktreeInventory?: readonly Record<string, unknown>[];
  readonly hidePrimaryFromListing?: boolean;
  readonly managedPreflight?: { readonly state: "none"; readonly branch: string };
  readonly readDeliverySha?: () => Promise<{
    readonly headSha?: string;
    readonly targetSha?: string;
    readonly readinessRevision?: string;
  }>;
  readonly sendStarted?: () => void;
  readonly sendGate?: Promise<void>;
  readonly promptPlanFor?: NonNullable<Parameters<typeof createTicketPhaseDispatcher>[0]["promptPlanFor"]>;
  readonly ingestUnblockAnswers?: NonNullable<Parameters<typeof createTicketPhaseDispatcher>[0]["ingestUnblockAnswers"]>;
} = {}) {
  const sends: Record<string, unknown>[] = [];
  const creates: Record<string, unknown>[] = [];
  const lists: Record<string, unknown>[] = [];
  const reconciliations: Record<string, unknown>[] = [];
  const sessions = new Map<string, Record<string, unknown>>();
  const workspacePreparation = {
    policies: vi.fn(),
    sourceRoots: vi.fn(),
    preflights: vi.fn(),
    inspections: vi.fn(),
  };
  const request = {
    request: async (method: string, params?: unknown) => {
      const input = (params ?? {}) as Record<string, unknown>;
      if (method === "sessions.list") {
        lists.push(input);
        return {
          sessions: [...sessions.values()].filter((session) =>
            !options.hidePrimaryFromListing || session.key !== "agent:writer:factory:primary" ||
            session.archived !== true),
          hasMore: false,
        };
      }
      if (method === "sessions.create") {
        creates.push(input);
        return { key: "agent:writer:factory:new" };
      }
      if (method === "worktrees.list") {
        return {
          worktrees: options.worktreeInventory ?? [...sessions.values()].flatMap((session) => {
            const spawnedCwd = typeof session.spawnedCwd === "string" ? session.spawnedCwd : undefined;
            const worktree = session.worktree as Record<string, unknown> | undefined;
            return spawnedCwd && worktree
              ? [{
                  id: `worktree:${String(session.key)}`,
                  path: spawnedCwd,
                  branch: worktree.branch,
                  ownerKind: "session",
                  ownerId: session.key,
                }]
              : [];
          }),
        };
      }
      if (method === "sessions.pluginPatch") {
        const link = input.value as Record<string, unknown>;
        sessions.set(String(input.key), {
          key: input.key,
          hasActiveRun: false,
          pluginExtensions: [{ pluginId: "factory", namespace: "ticket", value: link }],
        });
        return { ok: true };
      }
      if (method === "sessions.patch") {
        if (options.patchError && !options.patchErrorAfterRestore && !input.archived) {
          throw options.patchError;
        }
        const session = sessions.get(String(input.key));
        if (session) session.archived = input.archived;
        if (options.patchError && options.patchErrorAfterRestore) throw options.patchError;
        return { ok: true };
      }
      if (method === "sessions.send" || method === "chat.send") {
        options.sendStarted?.();
        await options.sendGate;
        sends.push(input);
        if (options.sendError) throw options.sendError;
        return { runId: String(input.idempotencyKey) };
      }
      throw new Error(`unexpected ${method}`);
    },
  };
  const client = Object.assign(request, {
    reconcileManagedSession: async (input: Record<string, unknown>) => {
      reconciliations.push(input);
      const path = String(input.expectedWorktreePath);
      const entries = options.worktreeInventory?.filter((row) =>
        row.path === path && row.removedAt === undefined,
      );
      if (!entries || entries.length !== 1 || entries[0]?.ownerKind !== "session" ||
          String(entries[0]?.ownerId).toLowerCase() !== String(input.sessionKey).toLowerCase()) {
        throw Object.assign(new Error("registry owner changed"), { code: "SESSION_WORKTREE_OWNER_CHANGED" });
      }
      const session = sessions.get(String(input.sessionKey));
      if (!session) throw new Error("session missing");
      const branch = String(entries[0]?.branch);
      session.spawnedCwd = path;
      session.sessionRoot = path;
      session.archived = false;
      session.worktree = { repoRoot: "/repo", branch, id: entries[0]?.id };
      if ((typeof input.expectedCurrentWorkspaceId === "string" &&
          typeof input.expectedCurrentTicketId === "string") || input.allowForeignTicketLink === true) {
        session.pluginExtensions = [{ pluginId: "factory", namespace: "ticket", value: {
          schemaVersion: 1,
          workspaceId: input.workspaceId,
          ticketId: input.ticketId,
          launchSource: "manual",
          role: "primary",
          startedAt: "2026-01-01T00:00:00Z",
        } }];
      }
      return { worktreePath: path, worktreeBranch: branch };
    },
  });
  const ticket = {
    id: "ob-1",
    title: "One host dispatcher",
    status: "ready_to_integrate",
    agentId: "writer",
    repository: "/repo",
    worktree: "/repo/ob-1",
    delivery: {
      status: "valid" as const,
      revision: "evidence:1",
      headSha: "aaaaaaa",
      targetBranch: "main",
      implementationSha: "aaaaaaa",
      worktreePath: "/repo/ob-1",
      primarySession: { sessionKey: "agent:writer:factory:primary", agentId: "writer" },
    },
  };
  options.mutateTicket?.(ticket);
  const primary = {
    key: ticket.delivery.primarySession.sessionKey,
    sessionId: "primary-id",
    hasActiveRun: false,
    pluginExtensions: [{ pluginId: "factory", namespace: "ticket", value: {
      schemaVersion: 1,
      workspaceId: "main",
      ticketId: ticket.id,
      launchSource: "manual",
      role: "primary",
      startedAt: "2026-01-01T00:00:00Z",
    } }],
  };
  options.mutatePrimary?.(primary);
  sessions.set(ticket.delivery.primarySession.sessionKey, primary);
  if (options.ambiguous) sessions.set("agent:writer:factory:primary-duplicate", {
    ...primary,
    key: "agent:writer:factory:primary-duplicate",
    sessionId: "duplicate-id",
  });
  const effectivePolicy = {
    ...policy,
    policy: { ...policy.policy, integrationMode: options.integrationMode ?? "direct_merge" },
  } as typeof policy;
  const dispatcher = createTicketPhaseDispatcher({
    client: () => client,
    readTicket: async () => ticket,
    readPolicy: async () => effectivePolicy,
    knownAgentIds: () => ["writer", "integrator"],
    ...(options.managedWorkspaceHost ? {
      workspaceRoot: () => "/repo",
      workspacePolicyFor: () => {
        workspacePreparation.policies();
        return { mode: "required" as const, baseRef: "main" };
      },
      sourceRoot: async () => {
        workspacePreparation.sourceRoots();
        return "/repo";
      },
      preflight: async () => {
        workspacePreparation.preflights();
        if (options.managedPreflight) return options.managedPreflight;
        throw Object.assign(new Error("retained managed worktree is ahead"), { code: "WORKTREE_LEFTOVER" });
      },
      inspect: async () => {
        workspacePreparation.inspections();
        return {
          ok: true,
          branch: "openclaw/ob-1",
          currentBranch: "openclaw/ob-1",
          dirty: false,
          ahead: 1,
        };
      },
    } : {}),
    readRunState: async (_workspaceId, _ticketId, sessionKey) => {
      if (options.runState !== undefined) return options.runState;
      const state = sessions.get(sessionKey)?.hasActiveRun;
      return typeof state === "boolean" ? state : undefined;
    },
    ...(options.promptPlanFor ? { promptPlanFor: options.promptPlanFor } : {}),
    ...(options.ingestUnblockAnswers ? { ingestUnblockAnswers: options.ingestUnblockAnswers } : {}),
    readDeliverySha: options.readDeliverySha ?? (async () => ({
      headSha: "aaaaaaa",
      targetSha: "bbbbbbb",
      readinessRevision: "ready:1",
    })),
  });
  return { dispatcher, creates, lists, reconciliations, sends, sessions, ticket, workspacePreparation };
}

describe("authoritative ticket phase dispatcher", () => {
  it("dispatches the exact board and plugin snapshot supplied by the host prompt plan", async () => {
    const { unavailableBoardContext } = await import("../../shared/prompt-context.ts");
    const { readFactoryPluginConfig } = await import("../plugin/config.ts");
    const { buildPromptPluginContext } = await import("../plugin/prompt-plugin-context.ts");
    const parsed = readFactoryPluginConfig({ delivery: { defaults: { integrationMode: "pull_request" } } });
    const plugin = buildPromptPluginContext(parsed.config!);
    const board = {
      ...unavailableBoardContext("main"),
      available: true,
      availability: "available" as const,
      identity: { key: "delivery", epicId: "ob-delivery", name: "Delivery" },
      sessions: { worktree: "required" as const },
      delivery: {
        factsStatus: "available" as const,
        policyStatus: "initialized" as const,
        policyRevision: "v2:test",
        integrationMode: "direct_merge" as const,
      },
    };
    const { dispatcher, sends } = fixture({
      mutateTicket: (ticket) => { ticket.status = "open"; },
      promptPlanFor: async () => ({
        prompts: {
          startWork: "{{board.identity.name}} {{board.sessions.worktree}} {{#if (eq plugin.delivery.defaults.integrationMode \"pull_request\")}}plugin-pr{{/if}} {{#if (eq board.delivery.integrationMode \"direct_merge\")}}board-merge{{/if}} {{board}}",
        },
        context: { board, plugin },
      }),
    });
    await dispatcher.dispatch({
      workspaceId: "main", ticketId: "ob-1", phase: "implementation", initiator: "manual",
    });
    expect(JSON.stringify(sends[0])).toContain("Delivery required plugin-pr board-merge delivery");
  });

  it("coalesces a browser click and scheduler dispatch into one implementation prompt", async () => {
    const { dispatcher, sends, creates } = fixture({
      mutateTicket: (ticket) => { ticket.status = "open"; },
    });
    const common = { workspaceId: "main", ticketId: "ob-1", phase: "implementation" as const };
    const [manual, scheduled] = await Promise.all([
      dispatcher.dispatch({ ...common, initiator: "manual" }),
      dispatcher.dispatch({ ...common, initiator: "scheduler", schedulerToken: "scheduler:1" }),
    ]);
    expect(manual).toEqual(scheduled);
    expect(manual).toMatchObject({ state: "accepted", sessionKey: "agent:writer:factory:primary" });
    expect(creates).toHaveLength(0);
    expect(sends).toHaveLength(1);
  });

  it("creates a no-checkout session without source, preflight or worktree requests", async () => {
    const { dispatcher, creates, sends, sessions, workspacePreparation } = fixture({
      managedWorkspaceHost: true,
      mutateTicket: (ticket) => {
        ticket.status = "open";
        ticket.integrationOverride = "none";
        delete ticket.repository;
        delete ticket.worktree;
        delete ticket.worktreeBranch;
        delete ticket.worktreeMode;
        ticket.delivery = {
          status: "absent",
          primarySession: { sessionKey: "agent:writer:factory:primary", agentId: "writer" },
        };
      },
    });
    sessions.clear();
    const result = await dispatcher.dispatch({
      workspaceId: "main", ticketId: "ob-1", phase: "implementation",
      initiator: "scheduler", schedulerToken: "scheduler:1",
      scheduler: { mode: "no-checkout" },
    });
    expect(result).toMatchObject({ state: "accepted", resolution: "created" });
    expect(creates).toHaveLength(1);
    expect(creates[0]).not.toHaveProperty("worktree");
    expect(creates[0]).not.toHaveProperty("cwd");
    expect(workspacePreparation.sourceRoots).not.toHaveBeenCalled();
    expect(workspacePreparation.preflights).not.toHaveBeenCalled();
    expect(workspacePreparation.inspections).not.toHaveBeenCalled();
    expect(String(sends[0]?.message)).toContain("This is a non-code ticket");
    expect(String(sends[0]?.message)).toContain("PROGRESS: CHECK: task:");
    const linked = sessions.get(String(result.sessionKey))?.pluginExtensions as Array<{
      value?: Record<string, unknown>;
    }>;
    expect(linked[0]?.value).toMatchObject({ schedulerMode: "no-checkout" });
    expect(linked[0]?.value).not.toHaveProperty("repository");
  });

  it("uses the ticket workdir for a no-checkout create", async () => {
    const { dispatcher, creates, sessions } = fixture({
      managedWorkspaceHost: true,
      mutateTicket: (ticket) => {
        ticket.status = "open";
        ticket.integrationOverride = "none";
        ticket.workdir = "/srv/non-code";
        delete ticket.repository;
        delete ticket.worktree;
        delete ticket.worktreeBranch;
        delete ticket.worktreeMode;
        ticket.delivery = {
          status: "absent",
          primarySession: { sessionKey: "agent:writer:factory:primary", agentId: "writer" },
        };
      },
    });
    sessions.clear();
    await dispatcher.dispatch({
      workspaceId: "main", ticketId: "ob-1", phase: "implementation", initiator: "manual",
    });
    expect(creates[0]).toMatchObject({ cwd: "/srv/non-code" });
    expect(creates[0]).not.toHaveProperty("worktree");
  });

  it("preserves code-ticket managed create parameters", async () => {
    const { dispatcher, creates, sessions, ticket } = fixture({
      managedWorkspaceHost: true,
      managedPreflight: { state: "none", branch: "openclaw/ob-1" },
      mutateTicket: (ticket) => {
        ticket.status = "open";
        ticket.worktreeMode = "managed";
        delete ticket.worktree;
        delete ticket.worktreeBranch;
      },
    });
    sessions.clear();
    delete ticket.delivery.primarySession;
    await dispatcher.dispatch({
      workspaceId: "main", ticketId: "ob-1", phase: "implementation", initiator: "manual",
    });
    expect(creates).toEqual([expect.objectContaining({
      cwd: "/repo",
      worktree: true,
      worktreeName: "ob-1",
      worktreeBaseRef: "main",
    })]);
  });

  it("rejects a no-checkout classification before creating a session", async () => {
    const { dispatcher, creates, sends } = fixture({
      managedWorkspaceHost: true,
      mutateTicket: (ticket) => {
        ticket.status = "open";
        ticket.integrationOverride = "none";
        delete ticket.repository;
        delete ticket.worktree;
        delete ticket.worktreeBranch;
        delete ticket.worktreeMode;
      },
    });
    const result = await dispatcher.dispatch({
      workspaceId: "main", ticketId: "ob-1", phase: "implementation", initiator: "manual",
    });
    expect(result).toMatchObject({ state: "failed", code: "code_evidence_present" });
    expect(creates).toHaveLength(0);
    expect(sends).toHaveLength(0);
  });

  it("resumes the existing no-checkout primary without creating a second session", async () => {
    const { dispatcher, creates, sends, sessions } = fixture({
      mutateTicket: (ticket) => {
        ticket.status = "blocked";
        ticket.integrationOverride = "none";
        delete ticket.repository;
        delete ticket.worktree;
        delete ticket.worktreeBranch;
        delete ticket.worktreeMode;
        ticket.delivery = {
          status: "absent",
          primarySession: { sessionKey: "agent:writer:factory:primary", agentId: "writer" },
        };
      },
    });
    const result = await dispatcher.dispatch({
      workspaceId: "main", ticketId: "ob-1", phase: "resume", initiator: "manual",
    });
    expect(result).toMatchObject({
      state: "accepted", resolution: "resumed", sessionKey: "agent:writer:factory:primary",
    });
    expect(creates).toHaveLength(0);
    expect(sends).toHaveLength(1);
    expect(String(sends[0]?.message)).toContain("This is a non-code ticket");
    const linked = sessions.get(String(result.sessionKey))?.pluginExtensions as Array<{
      value?: Record<string, unknown>;
    }>;
    expect(linked[0]?.value).toMatchObject({ schedulerMode: "no-checkout" });
  });

  it("restores the exact archived no-checkout primary without replacement or workspace preparation", async () => {
    const { dispatcher, creates, sends, sessions, workspacePreparation } = fixture({
      mutateTicket: (ticket) => {
        ticket.status = "blocked";
        ticket.integrationOverride = "none";
        ticket.workdir = "/srv/non-code";
        delete ticket.repository;
        delete ticket.worktree;
        delete ticket.worktreeBranch;
        delete ticket.worktreeMode;
        ticket.delivery = {
          status: "absent",
          primarySession: { sessionKey: "agent:writer:factory:primary", agentId: "writer" },
        };
      },
      mutatePrimary: (session) => {
        session.archived = true;
        const extension = (session.pluginExtensions as Array<{ value: Record<string, unknown> }>)[0];
        extension.value.schedulerMode = "no-checkout";
      },
    });

    const result = await dispatcher.dispatch({
      workspaceId: "main", ticketId: "ob-1", phase: "resume", initiator: "manual",
    });

    expect(result).toMatchObject({
      state: "accepted",
      resolution: "restored",
      sessionKey: "agent:writer:factory:primary",
    });
    expect(creates).toHaveLength(0);
    expect(sends).toHaveLength(1);
    expect(workspacePreparation.sourceRoots).not.toHaveBeenCalled();
    expect(workspacePreparation.preflights).not.toHaveBeenCalled();
    expect(workspacePreparation.inspections).not.toHaveBeenCalled();
    expect(sessions).toHaveLength(1);
    expect(sessions.get("agent:writer:factory:primary")).toMatchObject({ archived: false });
    const linked = sessions.get("agent:writer:factory:primary")?.pluginExtensions as Array<{
      value?: Record<string, unknown>;
    }>;
    expect(linked[0]?.value).toMatchObject({ schedulerMode: "no-checkout" });
    expect(linked[0]?.value).not.toHaveProperty("repository");
    expect(linked[0]?.value).not.toHaveProperty("replacesSessionKey");
  });

  it("refuses a replacement when an archived no-checkout primary cannot be restored", async () => {
    const { dispatcher, creates, sends, sessions } = fixture({
      mutateTicket: (ticket) => {
        ticket.status = "blocked";
        ticket.integrationOverride = "none";
        delete ticket.repository;
        delete ticket.worktree;
        delete ticket.worktreeBranch;
        delete ticket.worktreeMode;
        ticket.delivery = {
          status: "absent",
          primarySession: { sessionKey: "agent:writer:factory:primary", agentId: "writer" },
        };
      },
      mutatePrimary: (session) => {
        session.archived = true;
        const extension = (session.pluginExtensions as Array<{ value: Record<string, unknown> }>)[0];
        extension.value.schedulerMode = "no-checkout";
      },
      patchError: new Error("archive store refused restore"),
    });

    await expect(dispatcher.dispatch({
      workspaceId: "main", ticketId: "ob-1", phase: "resume", initiator: "manual",
    })).resolves.toMatchObject({ state: "failed", code: "SESSION_RESTORE_FAILED" });
    expect(creates).toHaveLength(0);
    expect(sends).toHaveLength(0);
    expect(sessions).toHaveLength(1);
  });

  it("preserves an archived no-checkout primary without a restorable id", async () => {
    const { dispatcher, creates, sends, sessions } = fixture({
      mutateTicket: (ticket) => {
        ticket.status = "blocked";
        ticket.integrationOverride = "none";
        delete ticket.repository;
        delete ticket.worktree;
        delete ticket.worktreeBranch;
        delete ticket.worktreeMode;
        ticket.delivery = {
          status: "absent",
          primarySession: { sessionKey: "agent:writer:factory:primary", agentId: "writer" },
        };
      },
      mutatePrimary: (session) => {
        session.archived = true;
        delete session.sessionId;
        const extension = (session.pluginExtensions as Array<{ value: Record<string, unknown> }>)[0];
        extension.value.schedulerMode = "no-checkout";
      },
    });

    await expect(dispatcher.dispatch({
      workspaceId: "main", ticketId: "ob-1", phase: "resume", initiator: "manual",
    })).resolves.toMatchObject({ state: "failed", code: "SESSION_RESTORE_FAILED" });
    expect(creates).toHaveLength(0);
    expect(sends).toHaveLength(0);
    expect(sessions).toHaveLength(1);
  });

  it("keeps one implementation admission episode while the checkout base SHA appears", async () => {
    let releaseSend!: () => void;
    const sendGate = new Promise<void>((resolve) => { releaseSend = resolve; });
    let firstSendStarted!: () => void;
    const sendStarted = new Promise<void>((resolve) => { firstSendStarted = resolve; });
    const deliveryShaReads = vi.fn()
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({ headSha: "81e6dca5f481fc35f6450fcfe3314ab9cb4689cf", targetSha: "bbbbbbb" });
    const { dispatcher, sends } = fixture({
      mutateTicket: (ticket) => {
        ticket.status = "open";
        delete ticket.delivery.headSha;
        delete ticket.delivery.implementationSha;
      },
      readDeliverySha: deliveryShaReads,
      sendStarted: firstSendStarted,
      sendGate,
    });
    const common = { workspaceId: "main", ticketId: "ob-1", phase: "implementation" as const };
    const manual = dispatcher.dispatch({ ...common, initiator: "manual" });
    await sendStarted;
    const scheduled = dispatcher.dispatch({
      ...common,
      initiator: "scheduler",
      schedulerToken: "scheduler:1",
    });
    releaseSend();

    const [manualResult, scheduledResult] = await Promise.all([manual, scheduled]);

    expect(deliveryShaReads).toHaveBeenCalledTimes(2);
    expect(scheduledResult).toEqual(manualResult);
    expect(manualResult).toMatchObject({
      state: "accepted",
      episode: "implementation@open@policy:1@implementation-admission",
    });
    expect(sends).toHaveLength(1);
  });

  it("keeps review episodes specific to the live delivery SHA", async () => {
    const first = fixture({
      mutateTicket: (ticket) => { ticket.status = "in_review"; },
      readDeliverySha: async () => ({ headSha: "aaaaaaa" }),
    });
    const second = fixture({
      mutateTicket: (ticket) => { ticket.status = "in_review"; },
      readDeliverySha: async () => ({ headSha: "bbbbbbb" }),
    });
    const request = {
      workspaceId: "main",
      ticketId: "ob-1",
      phase: "review" as const,
      initiator: "scheduler" as const,
    };

    const [earlier, later] = await Promise.all([
      first.dispatcher.dispatch(request),
      second.dispatcher.dispatch(request),
    ]);

    expect(earlier.episode).toBe("in_review@policy:1@aaaaaaa");
    expect(later.episode).toBe("in_review@policy:1@bbbbbbb");
  });

  it("keeps manual implementation Start recoverable when session discovery is opaque", async () => {
    const { dispatcher, creates, sessions } = fixture({
      mutateTicket: (ticket) => { ticket.status = "open"; },
    });
    sessions.clear();
    sessions.set("agent:writer:opaque", {
      key: "agent:writer:opaque",
      rowMode: "compact",
    });

    await expect(dispatcher.dispatch({
      workspaceId: "main", ticketId: "ob-1", phase: "implementation", initiator: "manual",
    })).resolves.toMatchObject({
      state: "accepted",
      resolution: "created",
      sessionKey: "agent:writer:factory:new",
    });
    expect(creates).toHaveLength(1);
  });

  it("keeps scheduler implementation dispatch strict when session discovery is opaque", async () => {
    const { dispatcher, creates, sessions } = fixture({
      mutateTicket: (ticket) => { ticket.status = "open"; },
    });
    sessions.clear();
    sessions.set("agent:writer:opaque", {
      key: "agent:writer:opaque",
      rowMode: "compact",
    });

    await expect(dispatcher.dispatch({
      workspaceId: "main", ticketId: "ob-1", phase: "implementation", initiator: "scheduler",
      schedulerToken: "scheduler:1",
    })).resolves.toMatchObject({ state: "failed", code: "LINK_UNKNOWN" });
    expect(creates).toHaveLength(0);
  });

  it("keeps phase idempotency stable across audit-only ticket revisions", async () => {
    const first = fixture({ mutateTicket: (ticket) => {
      ticket.status = "open";
      ticket.revision = "ticket:before-audit";
    } });
    const second = fixture({ mutateTicket: (ticket) => {
      ticket.status = "open";
      ticket.revision = "ticket:after-audit";
    } });

    const request = {
      workspaceId: "main",
      ticketId: "ob-1",
      phase: "implementation" as const,
      initiator: "manual" as const,
    };
    const [before, after] = await Promise.all([
      first.dispatcher.dispatch(request),
      second.dispatcher.dispatch(request),
    ]);

    expect(after.episode).toBe(before.episode);
    expect(String(second.sends[0]?.idempotencyKey)).toBe(String(first.sends[0]?.idempotencyKey));
  });

  it("refuses a stale recovery send when readiness changes before dispatch", async () => {
    const { dispatcher, sends } = fixture({
      mutateTicket: (ticket) => { ticket.status = "in_progress"; },
      readDeliverySha: async () => ({
        headSha: "aaaaaaa",
        targetSha: "ccccccc",
        readinessRevision: "ready:new",
      }),
    });

    const result = await dispatcher.dispatch({
      workspaceId: "main",
      ticketId: "ob-1",
      phase: "recovery",
      initiator: "scheduler",
      schedulerToken: "scheduler:1",
      recovery: {
        action: "request_verification",
        phase: "evidence",
        episode: "evidence@aaaaaaa@blocker:check_missing@action:request_verification",
        blockerCode: "check_missing",
        readinessRevision: "ready:old",
      },
    });

    expect(result).toMatchObject({ state: "failed", code: "STALE_READINESS_REVISION" });
    expect(sends).toHaveLength(0);
  });

  it("rechecks recovery readiness at the final send boundary", async () => {
    let reads = 0;
    const { dispatcher, sends } = fixture({
      mutateTicket: (ticket) => { ticket.status = "in_progress"; },
      readDeliverySha: async () => ({
        headSha: "aaaaaaa",
        targetSha: "bbbbbbb",
        readinessRevision: ++reads === 1 ? "ready:exact" : "ready:advanced",
      }),
    });

    await expect(dispatcher.dispatch({
      workspaceId: "main",
      ticketId: "ob-1",
      phase: "recovery",
      initiator: "scheduler",
      schedulerToken: "scheduler:1",
      recovery: {
        action: "request_verification",
        phase: "evidence",
        episode: "evidence@aaaaaaa",
        readinessRevision: "ready:exact",
      },
    })).resolves.toMatchObject({ state: "failed", code: "STALE_READINESS_REVISION" });
    expect(reads).toBe(2);
    expect(sends).toHaveLength(0);
  });

  it("separates close-only reconciliation idempotency from a normal integration", async () => {
    const normal = fixture();
    const reconciliation = fixture();
    await normal.dispatcher.dispatch({
      workspaceId: "main",
      ticketId: "ob-1",
      phase: "integration",
      initiator: "scheduler",
      schedulerToken: "scheduler:1",
    });
    await reconciliation.dispatcher.dispatch({
      workspaceId: "main",
      ticketId: "ob-1",
      phase: "integration",
      initiator: "scheduler",
      schedulerToken: "scheduler:1",
      reconcileOnly: true,
    });
    expect(String(reconciliation.sends[0]?.idempotencyKey))
      .not.toBe(String(normal.sends[0]?.idempotencyKey));
    expect(String(reconciliation.sends[0]?.idempotencyKey)).toContain("reconcile_only");
  });

  it("scopes create and send idempotency by workspace and ticket", async () => {
    const first = fixture({ mutateTicket: (ticket) => {
      ticket.id = "ob-1";
      ticket.status = "open";
    } });
    const second = fixture({ mutateTicket: (ticket) => {
      ticket.id = "ob-2";
      ticket.status = "open";
    } });
    first.sessions.clear();
    second.sessions.clear();

    const [left, right] = await Promise.all([
      first.dispatcher.dispatch({
        workspaceId: "main", ticketId: "ob-1", phase: "implementation", initiator: "manual",
      }),
      second.dispatcher.dispatch({
        workspaceId: "main", ticketId: "ob-2", phase: "implementation", initiator: "manual",
      }),
    ]);

    expect(left.episode).toBe(right.episode);
    expect(left.episode).not.toContain("ob-1");
    expect(String(first.creates[0]?.idempotencyKey)).not.toBe(String(second.creates[0]?.idempotencyKey));
    expect(String(first.sends[0]?.idempotencyKey)).not.toBe(String(second.sends[0]?.idempotencyKey));
    expect(String(first.creates[0]?.idempotencyKey)).toContain("ob-1");
    expect(String(second.creates[0]?.idempotencyKey)).toContain("ob-2");
  });

  it("refuses a create response already linked to another ticket", async () => {
    const otherLink = {
      schemaVersion: 1,
      workspaceId: "main",
      ticketId: "ob-other",
      launchSource: "manual",
      role: "primary",
      startedAt: "2026-01-01T00:00:00Z",
    };
    const rows = [{
      key: "agent:writer:factory:other",
      hasActiveRun: false,
      pluginExtensions: [{ pluginId: "factory", namespace: "ticket", value: otherLink }],
    }];
    const request = vi.fn(async (method: string) => {
      if (method === "sessions.list") return { sessions: rows, hasMore: false };
      if (method === "sessions.create") return { sessionKey: "agent:writer:factory:other" };
      return { ok: true };
    });
    const dispatcher = createTicketPhaseDispatcher({
      client: () => ({ request }),
      readTicket: async () => ({
        id: "ob-1",
        title: "Ticket one",
        status: "open",
        agentId: "writer",
        repository: "/repo",
      }),
      readPolicy: async () => policy,
    });

    const result = await dispatcher.dispatch({
      workspaceId: "main", ticketId: "ob-1", phase: "implementation", initiator: "manual",
    });
    expect(result).toMatchObject({
      state: "failed",
      code: "SESSION_LINK_CONFLICT",
      sessionKey: "agent:writer:factory:other",
      reason: expect.stringContaining("main/ob-other"),
    });
    expect(request.mock.calls.some(([method]) => method === "sessions.pluginPatch")).toBe(false);
    expect(request.mock.calls.some(([method]) => method === "chat.send")).toBe(false);
    expect(rows[0]?.pluginExtensions[0]?.value).toBe(otherLink);
  });

  it("creates an isolated same-agent reviewer session with role attribution", async () => {
    const { dispatcher, creates, sends, sessions, ticket } = fixture({
      mutateTicket: (row) => { row.status = "in_review"; },
    });
    const result = await dispatcher.dispatch({
      workspaceId: "main", ticketId: ticket.id, phase: "review", initiator: "scheduler",
    });
    expect(result).toMatchObject({
      state: "accepted",
      role: "reviewer",
      agentId: "writer",
      sessionKey: "agent:writer:factory:new",
    });
    expect(result.sessionKey).not.toBe(ticket.delivery.primarySession.sessionKey);
    expect(creates).toHaveLength(1);
    expect(String(creates[0]?.agentId)).toBe("writer");
    expect(creates[0]).toMatchObject({
      parentSessionKey: "agent:writer:factory:primary",
      cwd: "/repo/ob-1",
    });
    expect(String(sends[0]?.message)).toContain("openclaw-reviewer:writer:agent:writer:factory:new");
    expect(String(sends[0]?.message)).toMatch(/^# Recovery for ticket ob-1/);
    expect(String(sends[0]?.message).indexOf("## Objective")).toBeLessThan(
      String(sends[0]?.message).indexOf("# Factory identity contract"),
    );
    expect(String(sends[0]?.message)).toContain("Gateway agent: `writer`");
    expect(String(sends[0]?.message)).toContain("Session role: `reviewer`");
    expect(String(sends[0]?.message)).toContain("Ticket assignee: `writer`");
    const linked = sessions.get(String(result.sessionKey))?.pluginExtensions as Array<{
      value?: Record<string, unknown>;
    }>;
    expect(linked[0]?.value).toMatchObject({ role: "reviewer", actor: "openclaw-reviewer:writer:agent:writer:factory:new" });
    expect(linked[0]?.value).not.toHaveProperty("replacesSessionKey");
    expect(linked[0]?.value).not.toHaveProperty("replacementReason");
  });

  it("idempotently reuses the retained reviewer without creating a duplicate", async () => {
    const { dispatcher, creates, sends, sessions, ticket } = fixture({
      mutateTicket: (row) => { row.status = "in_review"; },
    });
    const reviewerKey = "agent:writer:factory:reviewer-existing";
    sessions.set(reviewerKey, {
      key: reviewerKey,
      sessionId: "reviewer-id",
      hasActiveRun: false,
      parentSessionKey: ticket.delivery.primarySession.sessionKey,
      pluginExtensions: [{ pluginId: "factory", namespace: "ticket", value: {
        schemaVersion: 1,
        workspaceId: "main",
        ticketId: ticket.id,
        launchSource: "scheduler",
        role: "reviewer",
        startedAt: "2026-01-01T00:00:00Z",
      } }],
    });
    const result = await dispatcher.dispatch({
      workspaceId: "main", ticketId: ticket.id, phase: "review", initiator: "scheduler",
    });
    expect(result).toMatchObject({ state: "accepted", sessionKey: reviewerKey, resolution: "resumed" });
    expect(creates).toHaveLength(0);
    expect(sends).toHaveLength(1);
  });

  it("refuses reuse of a retained reviewer with no primary parent", async () => {
    const { dispatcher, creates, sends, sessions, ticket } = fixture({
      mutateTicket: (row) => { row.status = "in_review"; },
    });
    const reviewerKey = "agent:writer:factory:reviewer-orphan";
    sessions.set(reviewerKey, {
      key: reviewerKey,
      sessionId: "reviewer-id",
      hasActiveRun: false,
      pluginExtensions: [{ pluginId: "factory", namespace: "ticket", value: {
        schemaVersion: 1,
        workspaceId: "main",
        ticketId: ticket.id,
        launchSource: "scheduler",
        role: "reviewer",
        startedAt: "2026-01-01T00:00:00Z",
      } }],
    });
    await expect(dispatcher.dispatch({
      workspaceId: "main", ticketId: ticket.id, phase: "review", initiator: "scheduler",
    })).resolves.toMatchObject({ state: "failed", code: "PARENT_SESSION_MISSING" });
    expect(creates).toHaveLength(0);
    expect(sends).toHaveLength(0);
  });

  it("serves manual and scheduler callers through one idempotent application service", async () => {
    const { dispatcher, sends } = fixture();
    const request = {
      workspaceId: "main",
      ticketId: "ob-1",
      phase: "integration" as const,
      initiator: "scheduler" as const,
      schedulerToken: "scheduler:one",
    };
    const first = await dispatcher.dispatch(request);
    const duplicate = await dispatcher.dispatch(request);
    expect(duplicate).toEqual(first);
    expect(first).toMatchObject({ state: "accepted", role: "integrator", resolution: "created" });
    expect(sends).toHaveLength(1);
    expect(String(sends[0]?.idempotencyKey)).toContain("factory-phase:");

    const manual = await createTicketPhaseDispatcher({
      client: () => ({ request: async () => { throw new Error("not reached"); } }),
      readTicket: async () => { throw new Error("manual uses its own dispatcher fixture read"); },
      readPolicy: async () => policy,
    });
    expect(manual.dispatch).toEqual(expect.any(Function));
  });

  it("resumes blocked work with the configured board-aware template without creating a session", async () => {
    const { unavailableBoardContext } = await import("../../shared/prompt-context.ts");
    const board = {
      ...unavailableBoardContext("main"),
      available: true,
      availability: "available" as const,
      identity: { key: "delivery", epicId: "ob-delivery", name: "Delivery" },
      sessions: { worktree: "required" as const },
    };
    const { dispatcher, creates, sends, ticket } = fixture({
      mutateTicket: (ticket) => { ticket.status = "blocked"; },
      promptPlanFor: async () => ({
        prompts: { resumeWork: "Resume {{ticketId}} on {{board.identity.name}}: {{board.sessions.worktree}}" },
        context: { board },
      }),
    });
    const result = await dispatcher.dispatch({
      workspaceId: "main", ticketId: ticket.id, phase: "resume", initiator: "manual",
    });
    expect(result).toMatchObject({
      state: "accepted",
      phase: "resume",
      sessionKey: "agent:writer:factory:primary",
      resolution: "resumed",
    });
    expect(creates).toHaveLength(0);
    expect(sends).toHaveLength(1);
    expect(String(sends[0]?.message)).toContain("Resume ob-1 on Delivery: required");
    expect(ticket.status).toBe("blocked");
  });

  it("prepares a managed checkout before creating a replacement for manual discussion", async () => {
    const { dispatcher, creates, sends, sessions, ticket, workspacePreparation } = fixture({
      managedWorkspaceHost: true,
      managedPreflight: { state: "none", branch: "openclaw/ob-1" },
      mutateTicket: (row) => {
        row.status = "blocked";
        row.worktreeMode = "managed";
        delete row.worktree;
        delete row.worktreeBranch;
      },
    });
    sessions.clear();
    const result = await dispatcher.dispatch({
      workspaceId: "main", ticketId: ticket.id, phase: "discussion", initiator: "manual",
      discussion: { agentId: "writer" },
    });
    expect(result).toMatchObject({ state: "accepted", resolution: "created" });
    expect(workspacePreparation.preflights).toHaveBeenCalledOnce();
    expect(creates).toEqual([expect.objectContaining({
      cwd: "/repo",
      worktree: true,
      worktreeBaseRef: "main",
      worktreeName: expect.stringMatching(/^replacement-[0-9a-f]{8}-ob-1$/),
    })]);
    expect(sends).toHaveLength(1);
    expect(ticket.status).toBe("blocked");
  });

  it("creates for missing manual Resume and still refuses active, unknown or ambiguous links", async () => {
    const missing = fixture({ mutateTicket: (ticket) => { ticket.status = "blocked"; } });
    missing.sessions.clear();
    await expect(missing.dispatcher.dispatch({
      workspaceId: "main", ticketId: missing.ticket.id, phase: "resume", initiator: "manual",
    })).resolves.toMatchObject({ state: "accepted", resolution: "created" });
    expect(missing.creates).toHaveLength(1);
    expect(missing.sends).toHaveLength(1);

    const active = fixture({
      mutateTicket: (ticket) => { ticket.status = "blocked"; },
      mutatePrimary: (session) => { session.hasActiveRun = true; },
    });
    await expect(active.dispatcher.dispatch({
      workspaceId: "main", ticketId: active.ticket.id, phase: "resume", initiator: "manual",
    })).resolves.toMatchObject({ state: "failed", code: "SESSION_ACTIVE" });
    expect(active.sends).toHaveLength(0);

    const unknown = fixture({
      mutateTicket: (ticket) => { ticket.status = "blocked"; },
      mutatePrimary: (session) => { delete session.hasActiveRun; },
    });
    await expect(unknown.dispatcher.dispatch({
      workspaceId: "main", ticketId: unknown.ticket.id, phase: "resume", initiator: "manual",
    })).resolves.toMatchObject({ state: "failed", code: "SESSION_STATE_UNKNOWN" });
    expect(unknown.sends).toHaveLength(0);

    const ambiguous = fixture({
      mutateTicket: (ticket) => { ticket.status = "blocked"; },
      ambiguous: true,
    });
    await expect(ambiguous.dispatcher.dispatch({
      workspaceId: "main", ticketId: ambiguous.ticket.id, phase: "resume", initiator: "manual",
    })).resolves.toMatchObject({ state: "failed", code: "AMBIGUOUS_LINK" });
    expect(ambiguous.creates).toHaveLength(0);
    expect(ambiguous.sends).toHaveLength(0);
  });

  it("preserves an invalid managed primary while creating a uniquely-owned replacement", async () => {
    const { dispatcher, creates, sessions, ticket } = fixture({
      managedWorkspaceHost: true,
      managedPreflight: { state: "none", branch: "openclaw/ob-1" },
      mutateTicket: (row) => {
        row.status = "blocked";
        row.worktreeMode = "managed";
        delete row.worktree;
        delete row.worktreeBranch;
      },
    });
    const retained = ticket.delivery.primarySession.sessionKey;
    const result = await dispatcher.dispatch({
      workspaceId: "main", ticketId: ticket.id, phase: "resume", initiator: "manual",
    });
    expect(result).toMatchObject({ state: "accepted", resolution: "created" });
    expect(creates[0]).toMatchObject({
      worktree: true,
      worktreeName: expect.stringMatching(/^replacement-[0-9a-f]{8}-ob-1$/),
    });
    expect(sessions.get(retained)?.archived).toBe(true);
    const replacement = sessions.get(String(result.sessionKey))?.pluginExtensions as Array<{
      value?: Record<string, unknown>;
    }>;
    expect(replacement[0]?.value).toMatchObject({
      replacesSessionKey: retained,
      replacementReason: expect.stringContaining("managed worktree"),
    });
  });

  it("creates a replacement when an exact archived primary cannot be restored", async () => {
    const { dispatcher, creates, sends, ticket } = fixture({
      mutateTicket: (row) => { row.status = "blocked"; },
      mutatePrimary: (session) => { session.archived = true; },
      patchError: new Error("archive store refused restore"),
    });
    const result = await dispatcher.dispatch({
      workspaceId: "main", ticketId: ticket.id, phase: "resume", initiator: "manual",
    });
    expect(result).toMatchObject({ state: "accepted", resolution: "created" });
    expect(creates).toHaveLength(1);
    expect(sends).toHaveLength(1);
  });

  it("replaces an archived primary that has no restorable session id", async () => {
    const { dispatcher, creates, sends, ticket } = fixture({
      mutateTicket: (row) => { row.status = "blocked"; },
      mutatePrimary: (session) => {
        session.archived = true;
        delete session.sessionId;
      },
    });
    const result = await dispatcher.dispatch({
      workspaceId: "main", ticketId: ticket.id, phase: "resume", initiator: "manual",
    });
    expect(result).toMatchObject({ state: "accepted", resolution: "created" });
    expect(creates).toHaveLength(1);
    expect(sends).toHaveLength(1);
  });

  it("preserves uncertain Resume sends for reconciliation instead of retrying", async () => {
    const first = fixture({
      mutateTicket: (ticket) => { ticket.status = "blocked"; },
      sendError: new Error("socket closed"),
    });
    await expect(first.dispatcher.dispatch({
      workspaceId: "main", ticketId: first.ticket.id, phase: "resume", initiator: "manual",
    })).resolves.toMatchObject({
      state: "partial",
      code: "ORDER_RECONCILIATION_REQUIRED",
      sessionKey: "agent:writer:factory:primary",
    });
    expect(first.sends).toHaveLength(1);
    expect(first.creates).toHaveLength(0);
  });

  it("delivers deferred blocked answers to a quiet linked session after host ingestion", async () => {
    const events: string[] = [];
    const { dispatcher, sends, creates, ticket } = fixture({
      mutateTicket: (ticket) => { ticket.status = "deferred"; },
      mutatePrimary: (session) => { delete session.hasActiveRun; },
      runState: false,
      ingestUnblockAnswers: async (_workspaceId, _ticketId, input) => {
        events.push("ingest");
        return input;
      },
    });
    const result = await dispatcher.dispatch({
      workspaceId: "main",
      ticketId: ticket.id,
      phase: "unblock",
      initiator: "manual",
      unblock: {
        reportId: "report-1",
        answers: [{ number: 1, question: "Which environment?", answer: "staging" }],
      },
    });
    expect(result).toMatchObject({
      state: "accepted",
      sessionKey: "agent:writer:factory:primary",
      resolution: "resumed",
    });
    expect(events).toEqual(["ingest"]);
    expect(creates).toHaveLength(0);
    expect(sends).toHaveLength(1);
  });

  it("reuses the exact retained checkout before any managed-workspace preparation", async () => {
    const { dispatcher, creates, sends, ticket, workspacePreparation } = fixture({
      managedWorkspaceHost: true,
      mutateTicket: (ticket) => {
        ticket.status = "blocked";
        ticket.worktreeMode = "managed";
        ticket.worktreeBranch = "openclaw/ob-1";
      },
      mutatePrimary: (session) => {
        session.worktree = { repoRoot: "/repo", branch: "openclaw/ob-1" };
        session.spawnedCwd = "/repo/ob-1";
      },
      ingestUnblockAnswers: async (_workspaceId, _ticketId, input) => input,
    });
    const result = await dispatcher.dispatch({
      workspaceId: "main",
      ticketId: ticket.id,
      phase: "unblock",
      initiator: "manual",
      unblock: {
        reportId: "report-managed",
        answers: [{ number: 1, question: "Which environment?", answer: "staging" }],
      },
    });
    expect(result).toMatchObject({
      state: "accepted",
      sessionKey: "agent:writer:factory:primary",
      resolution: "resumed",
    });
    expect(creates).toHaveLength(0);
    expect(sends).toHaveLength(1);
    expect(workspacePreparation.policies).not.toHaveBeenCalled();
    expect(workspacePreparation.sourceRoots).not.toHaveBeenCalled();
    expect(workspacePreparation.preflights).not.toHaveBeenCalled();
    expect(workspacePreparation.inspections).not.toHaveBeenCalled();
    expect(ticket.status).toBe("blocked");
    expect(ticket.worktreeBranch).toBe("openclaw/ob-1");
  });

  it("refuses a retained session whose managed checkout belongs to another session", async () => {
    const { dispatcher, creates, sends, ticket } = fixture({
      managedWorkspaceHost: true,
      mutateTicket: (ticket) => {
        ticket.status = "blocked";
        ticket.worktreeMode = "managed";
      },
      mutatePrimary: (session) => {
        session.worktree = { repoRoot: "/repo", branch: "openclaw/ob-1" };
        session.spawnedCwd = "/repo/ob-1";
      },
      worktreeInventory: [{
        id: "wt-foreign",
        path: "/repo/ob-1",
        branch: "openclaw/ob-1",
        ownerKind: "session",
        ownerId: "agent:writer:factory:another-ticket",
      }],
      ingestUnblockAnswers: async (_workspaceId, _ticketId, input) => input,
    });
    const result = await dispatcher.dispatch({
      workspaceId: "main",
      ticketId: ticket.id,
      phase: "unblock",
      initiator: "manual",
      unblock: { reportId: "report-owner", answers: [] },
    });
    expect(result).toMatchObject({ state: "failed", code: "SESSION_WORKTREE_OWNER_CHANGED" });
    expect(result.reason).toContain(ticket.id);
    expect(creates).toHaveLength(0);
    expect(sends).toHaveLength(0);
  });

  it("repairs an invalid retained live binding to the ticket's still-owned checkout", async () => {
    const { dispatcher, creates, reconciliations, sends, sessions, ticket } = fixture({
      managedWorkspaceHost: true,
      mutateTicket: (row) => {
        row.status = "in_progress";
        row.worktreeMode = "managed";
        row.worktreeBranch = "openclaw/ob-1";
      },
      mutatePrimary: (session) => {
        session.worktree = { repoRoot: "/repo", branch: "openclaw/ob-foreign" };
        session.spawnedCwd = "/repo/ob-foreign";
      },
      worktreeInventory: [
        {
          id: "wt-original",
          path: "/repo/ob-1",
          branch: "openclaw/ob-1",
          ownerKind: "session",
          ownerId: "agent:writer:factory:primary",
        },
        {
          id: "wt-foreign",
          path: "/repo/ob-foreign",
          branch: "openclaw/ob-foreign",
          ownerKind: "session",
          ownerId: "agent:writer:factory:another-ticket",
        },
      ],
    });

    const result = await dispatcher.dispatch({
      workspaceId: "main",
      ticketId: ticket.id,
      phase: "implementation",
      initiator: "manual",
    });

    expect(result).toMatchObject({
      state: "accepted",
      resolution: "resumed",
      sessionKey: "agent:writer:factory:primary",
    });
    expect(reconciliations).toEqual([expect.objectContaining({
      sessionKey: "agent:writer:factory:primary",
      expectedWorktreePath: "/repo/ob-1",
      expectedWorktreeBranch: "openclaw/ob-1",
    })]);
    expect(creates).toHaveLength(0);
    expect(sends).toHaveLength(1);
    expect(sessions.get("agent:writer:factory:primary")).toMatchObject({
      spawnedCwd: "/repo/ob-1",
      worktree: expect.objectContaining({ branch: "openclaw/ob-1" }),
    });
    await expect(dispatcher.dispatch({
      workspaceId: "main",
      ticketId: ticket.id,
      phase: "implementation",
      initiator: "manual",
    })).resolves.toEqual(result);
    expect(reconciliations).toHaveLength(1);
    expect(creates).toHaveLength(0);
    expect(sends).toHaveLength(1);
  });

  it("recovers a legacy repointed primary from registry ownership without delivery evidence", async () => {
    const { dispatcher, creates, reconciliations, sends, sessions, ticket, workspacePreparation } = fixture({
      managedWorkspaceHost: true,
      hidePrimaryFromListing: true,
      mutateTicket: (row) => {
        row.status = "in_progress";
        row.worktreeMode = "managed";
        delete row.worktreeBranch;
      },
      mutatePrimary: (session) => {
        session.archived = true;
        session.pluginExtensions = [{ pluginId: "factory", namespace: "ticket", value: {
          schemaVersion: 1,
          workspaceId: "main",
          ticketId: "ob-foreign",
          launchSource: "scheduler",
          role: "primary",
          startedAt: "2026-01-01T00:00:00Z",
        } }];
        session.worktree = { repoRoot: "/repo", branch: "openclaw/ob-foreign" };
        session.spawnedCwd = "/repo/ob-foreign";
      },
      worktreeInventory: [{
        id: "wt-original",
        name: "ob-1",
        path: "/repo/ob-1",
        repoRoot: "/repo",
        branch: "openclaw/ob-1",
        ownerKind: "session",
        ownerId: "agent:writer:factory:primary",
      }],
    });
    delete ticket.delivery.primarySession;
    delete ticket.delivery.worktreePath;

    const result = await dispatcher.dispatch({
      workspaceId: "main",
      ticketId: ticket.id,
      phase: "implementation",
      initiator: "manual",
    });

    expect(result).toMatchObject({
      state: "accepted",
      resolution: "resumed",
      sessionKey: "agent:writer:factory:primary",
    });
    expect(reconciliations).toEqual([expect.objectContaining({
      sessionKey: "agent:writer:factory:primary",
      allowForeignTicketLink: true,
      expectedWorktreePath: "/repo/ob-1",
      expectedWorktreeBranch: "openclaw/ob-1",
    })]);
    expect(creates).toHaveLength(0);
    expect(sends).toHaveLength(1);
    expect(workspacePreparation.preflights).not.toHaveBeenCalled();
    expect(sessions.get("agent:writer:factory:primary")).toMatchObject({
      spawnedCwd: "/repo/ob-1",
      worktree: expect.objectContaining({ branch: "openclaw/ob-1" }),
      pluginExtensions: [expect.objectContaining({ value: expect.objectContaining({ ticketId: "ob-1" }) })],
    });
  });

  it("does not move a legacy session from a still-valid foreign checkout", async () => {
    const { dispatcher, reconciliations, creates, sends, ticket } = fixture({
      managedWorkspaceHost: true,
      mutateTicket: (row) => {
        row.status = "in_progress";
        row.worktreeMode = "managed";
      },
      mutatePrimary: (session) => {
        session.pluginExtensions = [{ pluginId: "factory", namespace: "ticket", value: {
          schemaVersion: 1,
          workspaceId: "main",
          ticketId: "ob-foreign",
          launchSource: "manual",
          role: "primary",
          startedAt: "2026-01-01T00:00:00Z",
        } }];
        session.worktree = { repoRoot: "/repo", branch: "openclaw/ob-foreign" };
        session.spawnedCwd = "/repo/ob-foreign";
      },
      worktreeInventory: [
        {
          id: "wt-original",
          path: "/repo/ob-1",
          repoRoot: "/repo",
          branch: "openclaw/ob-1",
          ownerKind: "session",
          ownerId: "agent:writer:factory:primary",
        },
        {
          id: "wt-foreign",
          path: "/repo/ob-foreign",
          repoRoot: "/repo",
          branch: "openclaw/ob-foreign",
          ownerKind: "session",
          ownerId: "agent:writer:factory:primary",
        },
      ],
    });
    delete ticket.delivery.primarySession;
    delete ticket.delivery.worktreePath;

    await expect(dispatcher.dispatch({
      workspaceId: "main",
      ticketId: ticket.id,
      phase: "implementation",
      initiator: "manual",
    })).resolves.toMatchObject({ state: "failed", code: "WORKTREE_UNSAFE" });
    expect(reconciliations).toHaveLength(0);
    expect(creates).toHaveLength(0);
    expect(sends).toHaveLength(0);
  });

  it("refuses to create a replacement while the old checkout is still registered", async () => {
    const { dispatcher, creates, sends, ticket } = fixture({
      managedWorkspaceHost: true,
      mutateTicket: (ticket) => {
        ticket.status = "blocked";
        ticket.worktreeMode = "managed";
      },
      mutatePrimary: (session) => {
        session.worktree = { repoRoot: "/repo", branch: "openclaw/ob-old" };
        session.spawnedCwd = "/repo/ob-old";
      },
      worktreeInventory: [{
        id: "wt-old",
        path: "/repo/ob-old",
        branch: "openclaw/ob-old",
        ownerKind: "session",
        ownerId: "agent:writer:factory:primary",
      }],
    });
    const result = await dispatcher.dispatch({
      workspaceId: "main",
      ticketId: ticket.id,
      phase: "resume",
      initiator: "manual",
    });
    expect(result).toMatchObject({ state: "failed", code: "SESSION_REPLACEMENT_REQUIRES_RETIREMENT" });
    expect(creates).toHaveLength(0);
    expect(sends).toHaveLength(0);
  });

  it("reuses the retained primary for scheduler blocked-answer recovery without provisioning", async () => {
    const { dispatcher, creates, sends, ticket, workspacePreparation } = fixture({
      managedWorkspaceHost: true,
      mutateTicket: (ticket) => {
        ticket.status = "blocked";
        ticket.worktreeMode = "managed";
        ticket.worktreeBranch = "openclaw/ob-1";
      },
    });
    const result = await dispatcher.dispatch({
      workspaceId: "main",
      ticketId: ticket.id,
      phase: "recovery",
      initiator: "scheduler",
      schedulerToken: "scheduler:blocked-answer",
      recovery: {
        action: "phase_recovery",
        phase: "blocked_answer",
        readinessRevision: "ready:1",
      },
    });
    expect(result).toMatchObject({
      state: "accepted",
      phase: "recovery",
      sessionKey: "agent:writer:factory:primary",
      resolution: "resumed",
    });
    expect(creates).toHaveLength(0);
    expect(sends).toHaveLength(1);
    expect(workspacePreparation.policies).not.toHaveBeenCalled();
    expect(workspacePreparation.sourceRoots).not.toHaveBeenCalled();
    expect(workspacePreparation.preflights).not.toHaveBeenCalled();
    expect(workspacePreparation.inspections).not.toHaveBeenCalled();
    expect(ticket.status).toBe("blocked");
    expect(ticket.worktreeBranch).toBe("openclaw/ob-1");
  });

  it("sends the effective rejection facts in requested-changes recovery", async () => {
    const { dispatcher, sends } = fixture({
      mutateTicket: (ticket) => {
        ticket.status = "in_progress";
        const review = {
          sha: "aaaaaaa",
          result: "FAILED" as const,
          text: "Quote the fence safely:\n```sh\necho no\n```",
          author: "openclaw-reviewer:writer:agent:writer:factory:reviewer",
          commentId: "review-comment-1",
        };
        ticket.delivery.recordReview = review;
        ticket.delivery.agentReview = review;
        ticket.delivery.effectiveReview = review;
        ticket.delivery.reviewRound = 2;
        ticket.delivery.reviewMaxRounds = 5;
      },
    });
    const result = await dispatcher.dispatch({
      workspaceId: "main",
      ticketId: "ob-1",
      phase: "recovery",
      initiator: "scheduler",
      schedulerToken: "scheduler:requested-changes",
      recovery: {
        action: "phase_recovery",
        phase: "requested_changes",
        readinessRevision: "ready:1",
      },
    });
    expect(result).toMatchObject({
      state: "accepted",
      phase: "recovery",
      role: "primary",
      sessionKey: "agent:writer:factory:primary",
    });
    expect(String(sends[0]?.message)).toContain("source `agent`");
    expect(String(sends[0]?.message)).toContain("review-comment-1");
    expect(String(sends[0]?.message)).toContain("````text\nQuote the fence safely:");
    expect(String(sends[0]?.message)).toContain("Round 2 of 5");
    expect(String(sends[0]?.message)).toContain("PROGRESS: CHECK: <new-head-sha>: OK:");
  });

  it("quotes the registered human correction reason in the retained-primary prompt", async () => {
    const { dispatcher, sends } = fixture({
      mutateTicket: (ticket) => {
        ticket.status = "in_progress";
        const humanReview = {
          sha: "aaaaaaa",
          result: "FAILED" as const,
          text: "Operator reason: preserve the existing compatibility contract",
          author: "openclaw-operator:operator-1",
          commentId: "human-review-comment",
          override: false,
        };
        ticket.delivery.humanReview = humanReview;
        ticket.delivery.agentReview = {
          ...humanReview,
          result: "OK",
          author: "openclaw-reviewer:writer:agent:writer:factory:reviewer",
          commentId: "agent-review-comment",
        };
        ticket.delivery.effectiveReview = humanReview;
      },
    });
    const result = await dispatcher.dispatch({
      workspaceId: "main",
      ticketId: "ob-1",
      phase: "recovery",
      initiator: "scheduler",
      schedulerToken: "scheduler:human-requested-changes",
      recovery: {
        action: "phase_recovery",
        phase: "requested_changes",
        readinessRevision: "ready:1",
      },
    });
    expect(result).toMatchObject({
      state: "accepted",
      role: "primary",
      sessionKey: "agent:writer:factory:primary",
    });
    expect(sends).toHaveLength(1);
    expect(String(sends[0]?.message)).toContain("source `human`");
    expect(String(sends[0]?.message)).toContain("human-review-comment");
    expect(String(sends[0]?.message)).toContain("Operator reason: preserve the existing compatibility contract");
  });

  it("refuses scheduler blocked-answer recovery without retained primary evidence", async () => {
    const { dispatcher, creates, sends, ticket, workspacePreparation } = fixture({
      managedWorkspaceHost: true,
      mutateTicket: (ticket) => {
        ticket.status = "blocked";
        ticket.worktreeMode = "managed";
      },
    });
    delete ticket.delivery.primarySession;
    const result = await dispatcher.dispatch({
      workspaceId: "main",
      ticketId: ticket.id,
      phase: "recovery",
      initiator: "scheduler",
      schedulerToken: "scheduler:blocked-answer",
      recovery: {
        action: "phase_recovery",
        phase: "blocked_answer",
        readinessRevision: "ready:1",
      },
    });
    expect(result).toMatchObject({ state: "failed", code: "SESSION_MISSING" });
    expect(creates).toHaveLength(0);
    expect(sends).toHaveLength(0);
    expect(workspacePreparation.policies).not.toHaveBeenCalled();
    expect(workspacePreparation.sourceRoots).not.toHaveBeenCalled();
    expect(workspacePreparation.preflights).not.toHaveBeenCalled();
    expect(workspacePreparation.inspections).not.toHaveBeenCalled();
    expect(ticket.status).toBe("blocked");
  });

  it("persists an unblock answer before a session-delivery failure", async () => {
    const events: string[] = [];
    const { dispatcher, sends, ticket } = fixture({
      mutateTicket: (ticket) => { ticket.status = "blocked"; },
      sendError: new Error("socket closed"),
      ingestUnblockAnswers: async (_workspaceId, _ticketId, input) => {
        events.push("ingest");
        return input;
      },
    });
    const result = await dispatcher.dispatch({
      workspaceId: "main",
      ticketId: ticket.id,
      phase: "unblock",
      initiator: "manual",
      unblock: {
        reportId: "report-1",
        answers: [{ number: 1, question: "Which environment?", answer: "staging" }],
      },
    });
    expect(events).toEqual(["ingest"]);
    expect(sends).toHaveLength(1);
    expect(result).toMatchObject({
      state: "partial",
      code: "ORDER_RECONCILIATION_REQUIRED",
      sessionKey: "agent:writer:factory:primary",
    });
  });

  it("restores the exact archived primary before delivering a blocked answer", async () => {
    const { dispatcher, sends, ticket, sessions } = fixture({
      mutateTicket: (ticket) => { ticket.status = "blocked"; },
      mutatePrimary: (session) => { session.archived = true; },
      ingestUnblockAnswers: async (_workspaceId, _ticketId, input) => input,
    });
    const result = await dispatcher.dispatch({
      workspaceId: "main",
      ticketId: ticket.id,
      phase: "unblock",
      initiator: "manual",
      unblock: {
        reportId: "report-1",
        answers: [{ number: 1, question: "Which environment?", answer: "staging" }],
      },
    });
    expect(result).toMatchObject({
      state: "accepted",
      resolution: "restored",
      sessionKey: "agent:writer:factory:primary",
    });
    expect(sessions.get("agent:writer:factory:primary")?.archived).toBe(false);
    expect(sends).toHaveLength(1);
  });

  it("refuses unblock ingestion after the ticket leaves a waiting state", async () => {
    const ingest = vi.fn(async (_workspaceId: string, _ticketId: string, input: any) => input);
    const { dispatcher, ticket, sends } = fixture({
      mutateTicket: (ticket) => { ticket.status = "closed"; },
      ingestUnblockAnswers: ingest,
    });
    await expect(dispatcher.dispatch({
      workspaceId: "main",
      ticketId: ticket.id,
      phase: "unblock",
      initiator: "manual",
      unblock: {
        reportId: "report-1",
        answers: [{ number: 1, question: "Which environment?", answer: "staging" }],
      },
    })).resolves.toMatchObject({ state: "failed", code: "WRONG_STATUS" });
    expect(ingest).not.toHaveBeenCalled();
    expect(sends).toHaveLength(0);
  });

  it("canonicalizes retries from the answer durably ingested by the host", async () => {
    const ingest = vi.fn(async (_workspaceId: string, _ticketId: string, input: any) => ({
      ...input,
      answers: [{ number: 1, question: "Which environment?", answer: "production" }],
    }));
    const { dispatcher, sends, ticket } = fixture({
      mutateTicket: (ticket) => { ticket.status = "blocked"; },
      ingestUnblockAnswers: ingest,
    });
    const first = await dispatcher.dispatch({
      workspaceId: "main", ticketId: ticket.id, phase: "unblock", initiator: "manual",
      unblock: {
        reportId: "report-1",
        answers: [{ number: 1, question: "Which environment?", answer: "staging" }],
      },
    });
    const retry = await dispatcher.dispatch({
      workspaceId: "main", ticketId: ticket.id, phase: "unblock", initiator: "manual",
      unblock: {
        reportId: "report-1",
        answers: [{ number: 1, question: "Which environment?", answer: "development" }],
      },
    });
    expect(first).toMatchObject({ state: "accepted" });
    expect(retry).toEqual(first);
    expect(ingest).toHaveBeenCalledTimes(2);
    expect(sends).toHaveLength(1);
  });

  it("preserves a blocked answer and refuses to replace a missing retained primary", async () => {
    const { dispatcher, sessions, creates, sends, ticket } = fixture({
      mutateTicket: (ticket) => { ticket.status = "blocked"; },
      ingestUnblockAnswers: async (_workspaceId, _ticketId, input) => input,
    });
    sessions.clear();
    await expect(dispatcher.dispatch({
      workspaceId: "main", ticketId: ticket.id, phase: "unblock", initiator: "manual",
      unblock: {
        reportId: "report-1",
        answers: [{ number: 1, question: "Which environment?", answer: "staging" }],
      },
    })).resolves.toMatchObject({ state: "failed", code: "SESSION_MISSING" });
    expect(creates).toHaveLength(0);
    expect(sends).toHaveLength(0);
  });

  it("refuses to repurpose another link when retained evidence is stale", async () => {
    const { dispatcher, sessions, creates, sends, ticket } = fixture({
      mutateTicket: (ticket) => { ticket.status = "blocked"; },
      ingestUnblockAnswers: async (_workspaceId, _ticketId, input) => input,
    });
    const original = sessions.get(ticket.delivery.primarySession.sessionKey)!;
    sessions.delete(ticket.delivery.primarySession.sessionKey);
    sessions.set("agent:writer:factory:replacement", {
      ...original,
      key: "agent:writer:factory:replacement",
      sessionId: "replacement-id",
    });
    await expect(dispatcher.dispatch({
      workspaceId: "main", ticketId: ticket.id, phase: "unblock", initiator: "manual",
      unblock: {
        reportId: "report-1",
        answers: [{ number: 1, question: "Which environment?", answer: "staging" }],
      },
    })).resolves.toMatchObject({ state: "failed", code: "SESSION_LINK_CHANGED" });
    expect(creates).toHaveLength(0);
    expect(sends).toHaveLength(0);
  });

  it("does not replace a retained session repointed to another ticket", async () => {
    const ingest = vi.fn(async (_workspaceId: string, _ticketId: string, input: any) => input);
    const { dispatcher, sessions, creates, sends, ticket } = fixture({
      mutateTicket: (row) => { row.status = "blocked"; },
      ingestUnblockAnswers: ingest,
    });
    const retainedKey = ticket.delivery.primarySession.sessionKey;
    const retained = sessions.get(retainedKey)!;
    retained.pluginExtensions = [{ pluginId: "factory", namespace: "ticket", value: {
      schemaVersion: 1,
      workspaceId: "main",
      ticketId: "ob-2",
      launchSource: "manual",
      role: "primary",
      startedAt: "2026-01-01T00:00:00Z",
    } }];

    await expect(dispatcher.dispatch({
      workspaceId: "main",
      ticketId: ticket.id,
      phase: "unblock",
      initiator: "manual",
      unblock: {
        reportId: "report-1",
        answers: [{ number: 1, question: "Which environment?", answer: "staging" }],
      },
    })).resolves.toMatchObject({ state: "failed", code: "SESSION_LINK_CHANGED" });
    expect(ingest).toHaveBeenCalledOnce();
    expect(creates).toHaveLength(0);
    expect(sends).toHaveLength(0);
    expect((sessions.get(retainedKey)!.pluginExtensions as Array<{ value: { ticketId: string } }>)[0]?.value.ticketId)
      .toBe("ob-2");
  });

  it("does not create from a blocked answer when retained primary evidence is absent", async () => {
    const { dispatcher, creates, sends, sessions, ticket } = fixture({
      mutateTicket: (ticket) => { ticket.status = "blocked"; },
      ingestUnblockAnswers: async (_workspaceId, _ticketId, input) => input,
    });
    delete ticket.delivery.primarySession;
    sessions.clear();
    await expect(dispatcher.dispatch({
      workspaceId: "main", ticketId: ticket.id, phase: "unblock", initiator: "manual",
      unblock: {
        reportId: "report-1",
        answers: [{ number: 1, question: "Which environment?", answer: "staging" }],
      },
    })).resolves.toMatchObject({ state: "failed", code: "SESSION_MISSING" });
    expect(creates).toHaveLength(0);
    expect(sends).toHaveLength(0);
  });

  it("does not replace an archived primary that cannot be restored for a blocked answer", async () => {
    const { dispatcher, creates, sends, ticket } = fixture({
      mutateTicket: (row) => { row.status = "blocked"; },
      mutatePrimary: (session) => { session.archived = true; },
      patchError: new Error("archive store refused restore"),
      ingestUnblockAnswers: async (_workspaceId, _ticketId, input) => input,
    });
    await expect(dispatcher.dispatch({
      workspaceId: "main",
      ticketId: ticket.id,
      phase: "unblock",
      initiator: "manual",
      unblock: {
        reportId: "report-1",
        answers: [{ number: 1, question: "Which environment?", answer: "staging" }],
      },
    })).resolves.toMatchObject({ state: "failed", code: "SESSION_RESTORE_FAILED" });
    expect(creates).toHaveLength(0);
    expect(sends).toHaveLength(0);
  });

  it("does not replace an archived primary without a restorable identity", async () => {
    const { dispatcher, creates, sends, ticket } = fixture({
      mutateTicket: (row) => { row.status = "blocked"; },
      mutatePrimary: (session) => {
        session.archived = true;
        delete session.sessionId;
      },
      ingestUnblockAnswers: async (_workspaceId, _ticketId, input) => input,
    });
    await expect(dispatcher.dispatch({
      workspaceId: "main", ticketId: ticket.id, phase: "unblock", initiator: "manual",
      unblock: {
        reportId: "report-1",
        answers: [{ number: 1, question: "Which environment?", answer: "staging" }],
      },
    })).resolves.toMatchObject({ state: "failed", code: "SESSION_RESTORE_FAILED" });
    expect(creates).toHaveLength(0);
    expect(sends).toHaveLength(0);
  });

  it("refuses an ambiguous primary before delivering a blocked answer", async () => {
    const { dispatcher, creates, sends, ticket } = fixture({
      mutateTicket: (row) => { row.status = "blocked"; },
      ambiguous: true,
      ingestUnblockAnswers: async (_workspaceId, _ticketId, input) => input,
    });
    await expect(dispatcher.dispatch({
      workspaceId: "main", ticketId: ticket.id, phase: "unblock", initiator: "manual",
      unblock: {
        reportId: "report-1",
        answers: [{ number: 1, question: "Which environment?", answer: "staging" }],
      },
    })).resolves.toMatchObject({ state: "failed", code: "AMBIGUOUS_LINK" });
    expect(creates).toHaveLength(0);
    expect(sends).toHaveLength(0);
  });

  it("refuses blocked-answer recovery before preparing a workspace", async () => {
    const preflight = vi.fn(async () => ({ state: "ready" as const }));
    const { ticket, sessions } = fixture({
      mutateTicket: (row) => { row.status = "blocked"; },
    });
    delete ticket.delivery.primarySession;
    sessions.clear();
    const prepareAware = createTicketPhaseDispatcher({
      client: () => ({ request: async (method: string, params?: unknown) => {
        if (method === "sessions.list") return { sessions: [], hasMore: false };
        throw new Error(`unexpected ${method} ${JSON.stringify(params)}`);
      } }),
      readTicket: async () => ticket,
      readPolicy: async () => policy,
      knownAgentIds: () => ["writer"],
      workspaceRoot: () => "/repo",
      workspacePolicyFor: () => ({ mode: "required" }),
      sourceRoot: async () => "/repo",
      preflight,
      inspect: vi.fn(),
    });
    await expect(prepareAware.dispatch({
      workspaceId: "main",
      ticketId: ticket.id,
      phase: "recovery",
      initiator: "scheduler",
      recovery: { action: "blocked_answer", phase: "blocked_answer" },
    })).resolves.toMatchObject({ state: "failed", code: "SESSION_MISSING" });
    expect(preflight).not.toHaveBeenCalled();
  });

  it("reuses the retained primary for unblock without workspace preparation", async () => {
    const preflight = vi.fn(async () => ({ state: "ready" as const }));
    const { ticket, sessions } = fixture({
      mutateTicket: (row) => { row.status = "blocked"; },
      ingestUnblockAnswers: async (_workspaceId, _ticketId, input) => input,
    });
    const sends: unknown[] = [];
    const prepareAware = createTicketPhaseDispatcher({
      client: () => ({ request: async (method: string, params?: unknown) => {
        if (method === "sessions.list") return { sessions: [...sessions.values()], hasMore: false };
        if (method === "sessions.send") { sends.push(params); return { runId: "run:1" }; }
        throw new Error(`unexpected ${method}`);
      } }),
      readTicket: async () => ticket,
      readPolicy: async () => policy,
      knownAgentIds: () => ["writer"],
      workspaceRoot: () => "/repo",
      workspacePolicyFor: () => ({ mode: "required" }),
      sourceRoot: async () => "/repo",
      preflight,
      inspect: vi.fn(),
      ingestUnblockAnswers: async (_workspaceId, _ticketId, input) => input,
    });
    await expect(prepareAware.dispatch({
      workspaceId: "main",
      ticketId: ticket.id,
      phase: "unblock",
      initiator: "manual",
      unblock: { reportId: "report:1", answers: [{ number: 1, question: "Where?", answer: "here" }] },
    })).resolves.toMatchObject({ state: "accepted", resolution: "resumed" });
    expect(preflight).not.toHaveBeenCalled();
    expect(sends).toHaveLength(1);
  });

  it("creates an integrator as an exact child of the retained primary when present", async () => {
    const { dispatcher, creates, lists, sends, sessions } = fixture();
    const result = await dispatcher.dispatch({
      workspaceId: "main", ticketId: "ob-1", phase: "integration", initiator: "manual",
    });
    expect(creates[0]).toMatchObject({ parentSessionKey: "agent:writer:factory:primary", cwd: "/repo/ob-1" });
    expect(lists.length).toBeGreaterThan(0);
    expect(lists.every((request) => request.agentId === "writer")).toBe(true);
    expect(String(sends[0]?.message)).toMatch(/^# Recovery for ticket ob-1/);
    expect(String(sends[0]?.message).indexOf("## Objective")).toBeLessThan(
      String(sends[0]?.message).indexOf("# Factory identity contract"),
    );
    expect(String(sends[0]?.message)).toContain("Session role: `integrator`");
    expect(String(sends[0]?.message)).toContain("Ticket assignee: `writer`");
    const linked = sessions.get(String(result.sessionKey))?.pluginExtensions as Array<{
      value?: Record<string, unknown>;
    }>;
    expect(linked[0]?.value).toMatchObject({ role: "integrator" });
    expect(linked[0]?.value).not.toHaveProperty("replacesSessionKey");
    expect(linked[0]?.value).not.toHaveProperty("replacementReason");
  });

  it.each(["manual", "scheduler"] as const)(
    "restores the exact archived primary before %s integration dispatch",
    async (initiator) => {
      const { dispatcher, creates, sends, sessions } = fixture({
        mutatePrimary: (session) => {
          session.archived = true;
          session.worktreePath = "/repo/ob-1";
        },
      });
      const result = await dispatcher.dispatch({
        workspaceId: "main", ticketId: "ob-1", phase: "integration", initiator,
      });
      expect(result).toMatchObject({
        state: "accepted", role: "integrator", sessionKey: "agent:writer:factory:new",
      });
      expect(sessions.get("agent:writer:factory:primary")?.archived).toBe(false);
      expect(creates).toHaveLength(1);
      expect(creates[0]).toMatchObject({ parentSessionKey: "agent:writer:factory:primary" });
      expect(sends).toHaveLength(1);
    },
  );

  it("reconciles an uncertain primary restore before creating the integrator", async () => {
    const { dispatcher, creates, sends, sessions } = fixture({
      patchError: new Error("response lost"),
      patchErrorAfterRestore: true,
      mutatePrimary: (session) => {
        session.archived = true;
        session.worktreePath = "/repo/ob-1";
      },
    });
    const result = await dispatcher.dispatch({
      workspaceId: "main", ticketId: "ob-1", phase: "integration", initiator: "scheduler",
    });
    expect(result).toMatchObject({ state: "accepted", role: "integrator" });
    expect(sessions.get("agent:writer:factory:primary")?.archived).toBe(false);
    expect(creates).toHaveLength(1);
    expect(sends).toHaveLength(1);
  });

  it("does not create an integrator when the archived primary restore is refused", async () => {
    const { dispatcher, creates, sends, sessions } = fixture({
      patchError: new Error("restore refused"),
      mutatePrimary: (session) => {
        session.archived = true;
        session.worktreePath = "/repo/ob-1";
      },
    });
    const result = await dispatcher.dispatch({
      workspaceId: "main", ticketId: "ob-1", phase: "integration", initiator: "manual",
    });
    expect(result).toMatchObject({ state: "failed", code: "SESSION_RESTORE_FAILED" });
    expect(sessions.get("agent:writer:factory:primary")?.archived).toBe(true);
    expect(creates).toHaveLength(0);
    expect(sends).toHaveLength(0);
  });

  it("refuses to restore an archived primary with a changed checkout", async () => {
    const { dispatcher, creates, sends, sessions } = fixture({
      mutatePrimary: (session) => {
        session.archived = true;
        session.worktreePath = "/repo/other-checkout";
      },
    });
    const result = await dispatcher.dispatch({
      workspaceId: "main", ticketId: "ob-1", phase: "integration", initiator: "scheduler",
    });
    expect(result).toMatchObject({ state: "failed", code: "PARENT_SESSION_CHANGED" });
    expect(sessions.get("agent:writer:factory:primary")?.archived).toBe(true);
    expect(creates).toHaveLength(0);
    expect(sends).toHaveLength(0);
  });

  it("refuses integration when the exact retained primary link is missing", async () => {
    const { dispatcher, sessions, creates, sends } = fixture();
    sessions.delete("agent:writer:factory:primary");
    const result = await dispatcher.dispatch({
      workspaceId: "main", ticketId: "ob-1", phase: "integration", initiator: "manual",
    });
    expect(result).toMatchObject({ state: "failed", code: "PARENT_SESSION_MISSING" });
    expect(creates).toHaveLength(0);
    expect(sends).toHaveLength(0);
  });

  it("refuses reviewer dispatch when retained primary evidence is absent", async () => {
    const { dispatcher, creates, sends, ticket } = fixture({
      mutateTicket: (row) => { row.status = "in_review"; },
    });
    delete ticket.delivery.primarySession;
    await expect(dispatcher.dispatch({
      workspaceId: "main", ticketId: ticket.id, phase: "review", initiator: "manual",
    })).resolves.toMatchObject({ state: "failed", code: "PARENT_SESSION_UNKNOWN" });
    expect(creates).toHaveLength(0);
    expect(sends).toHaveLength(0);
  });

  it("rejects a changed primary parent instead of re-parenting the reviewer", async () => {
    const { dispatcher, sessions, ticket } = fixture({
      mutateTicket: (row) => { row.status = "in_review"; },
    });
    const old = sessions.get(ticket.delivery.primarySession.sessionKey)!;
    sessions.delete(ticket.delivery.primarySession.sessionKey);
    sessions.set("agent:writer:factory:replacement", {
      ...old,
      key: "agent:writer:factory:replacement",
      sessionId: "replacement-id",
    });
    await expect(dispatcher.dispatch({
      workspaceId: "main", ticketId: ticket.id, phase: "review", initiator: "manual",
    })).resolves.toMatchObject({ state: "failed", code: "PARENT_SESSION_CHANGED" });
  });

  it("uses a dedicated integrator child for pull-request integration", async () => {
    const { dispatcher, creates, sessions, sends } = fixture({ integrationMode: "pull_request" });
    const result = await dispatcher.dispatch({
      workspaceId: "main", ticketId: "ob-1", phase: "integration", initiator: "manual",
    });
    expect(result).toMatchObject({ state: "accepted", role: "integrator" });
    expect(creates[0]).toMatchObject({ parentSessionKey: "agent:writer:factory:primary", cwd: "/repo/ob-1" });
    const created = [...sessions.values()].find((session) => session.key !== "agent:writer:factory:primary");
    expect(created?.pluginExtensions).toEqual(expect.arrayContaining([
      expect.objectContaining({ value: expect.objectContaining({ role: "integrator" }) }),
    ]));
    expect(String(sends[0]?.message)).toContain("reconcile the bound pull-request state");
    expect(String(sends[0]?.message)).not.toContain("Publish the verified source");
  });

  it("dispatches pull-request publication to the retained primary session", async () => {
    const { dispatcher, creates, sends, ticket } = fixture({ integrationMode: "pull_request" });
    const result = await dispatcher.dispatch({
      workspaceId: "main", ticketId: "ob-1", phase: "publication", initiator: "manual",
    });
    expect(result).toMatchObject({
      state: "accepted",
      role: "primary",
      sessionKey: ticket.delivery.primarySession.sessionKey,
    });
    expect(creates).toHaveLength(0);
    expect(sends).toHaveLength(1);
    expect(String(sends[0]?.message)).toContain("Session role: `primary`");
    expect(String(sends[0]?.message)).toContain("Publish the verified source");
  });

  it("dispatches PR corrections to the exact publishing session and bound workspace", async () => {
    const { dispatcher, creates, sends, ticket } = fixture({
      integrationMode: "pull_request",
      mutateTicket: (row) => {
        row.status = "ready_to_integrate";
        row.delivery.publication = {
          publishingSessionKey: row.delivery.primarySession.sessionKey,
          requestId: "publication:1",
          pullRequestUrl: "https://github.example/acme/repo/pull/7",
          repositoryId: "github.com/acme/repo",
          sourceSha: "a".repeat(40),
          workspacePath: "/repo/publication-ob-1",
          boundAt: "2026-01-01T00:00:00.000Z",
        };
      },
    });
    const result = await dispatcher.dispatch({
      workspaceId: "main",
      ticketId: ticket.id,
      phase: "pr_changes",
      initiator: "scheduler",
      pullRequestCorrection: {
        headSha: "b".repeat(40),
        reviewIds: ["review-1"],
        findings: [{
          id: "review-1",
          kind: "review",
          reviewerLogin: "reviewer",
          path: null,
          firstComment: null,
          firstCommentUrl: null,
        }],
      },
    });
    expect(result).toMatchObject({
      state: "accepted",
      role: "primary",
      sessionKey: ticket.delivery.primarySession.sessionKey,
    });
    expect(creates).toHaveLength(0);
    expect(sends[0]).toMatchObject({});
    expect(String(sends[0]?.message)).toContain("/repo/publication-ob-1");
    expect(String(sends[0]?.message)).toContain("published pull-request changes requested");
  });

  it("refuses a PR correction when publication ownership changed", async () => {
    const { dispatcher, sends, ticket } = fixture({
      integrationMode: "pull_request",
      mutateTicket: (row) => {
        row.delivery.publication = {
          publishingSessionKey: "agent:writer:factory:replacement",
          requestId: "publication:1",
          pullRequestUrl: "https://github.example/acme/repo/pull/7",
          repositoryId: "github.com/acme/repo",
          sourceSha: "a".repeat(40),
          workspacePath: "/repo/publication-ob-1",
          boundAt: "2026-01-01T00:00:00.000Z",
        };
      },
    });
    const result = await dispatcher.dispatch({
      workspaceId: "main",
      ticketId: ticket.id,
      phase: "pr_checks_failed",
      initiator: "scheduler",
      pullRequestCorrection: {
        headSha: "b".repeat(40),
        failedChecks: [{ name: "test", url: "https://github.example/check/1" }],
      },
    });
    expect(result).toMatchObject({ state: "failed", code: "primary_session_mismatch" });
    expect(sends).toHaveLength(0);
  });

  it("returns partial when the exact child is created and linked but send is unconfirmed", async () => {
    const { dispatcher } = fixture({ sendError: new Error("socket closed") });
    const result = await dispatcher.dispatch({
      workspaceId: "main", ticketId: "ob-1", phase: "integration", initiator: "manual",
    });
    expect(result).toMatchObject({
      state: "partial",
      role: "integrator",
      code: "MESSAGE_FAILED",
      sessionKey: "agent:writer:factory:new",
    });
  });

  it("rejects a retained integration role owned by another agent", async () => {
    const { dispatcher, sessions } = fixture();
    sessions.set("agent:other:factory:integrator", {
      key: "agent:other:factory:integrator",
      sessionId: "other-id",
      hasActiveRun: false,
      pluginExtensions: [{ pluginId: "factory", namespace: "ticket", value: {
        schemaVersion: 1, workspaceId: "main", ticketId: "ob-1", launchSource: "manual",
        role: "integrator", startedAt: "2026-01-02T00:00:00Z",
      } }],
    });
    await expect(dispatcher.dispatch({
      workspaceId: "main", ticketId: "ob-1", phase: "integration", initiator: "manual",
    })).resolves.toMatchObject({ state: "failed", code: "SESSION_AGENT_CHANGED" });
  });

  it("rejects a changed primary parent instead of re-parenting the integrator", async () => {
    const { dispatcher, sessions } = fixture();
    const old = sessions.get("agent:writer:factory:primary")!;
    sessions.delete("agent:writer:factory:primary");
    sessions.set("agent:writer:factory:replacement", { ...old, key: "agent:writer:factory:replacement" });
    await expect(dispatcher.dispatch({
      workspaceId: "main", ticketId: "ob-1", phase: "integration", initiator: "manual",
    })).resolves.toMatchObject({ state: "failed", code: "PARENT_SESSION_CHANGED" });
  });

  it("rejects ambiguous role links without creating or replacing a session", async () => {
    const { dispatcher, sessions, creates } = fixture();
    for (const key of ["agent:writer:factory:integrator-a", "agent:writer:factory:integrator-b"]) {
      sessions.set(key, {
        key,
        sessionId: key,
        hasActiveRun: false,
        pluginExtensions: [{ pluginId: "factory", namespace: "ticket", value: {
          schemaVersion: 1, workspaceId: "main", ticketId: "ob-1", launchSource: "manual",
          role: "integrator", startedAt: "2026-01-02T00:00:00Z",
        } }],
      });
    }
    await expect(dispatcher.dispatch({
      workspaceId: "main", ticketId: "ob-1", phase: "integration", initiator: "manual",
    })).resolves.toMatchObject({ state: "failed", code: "AMBIGUOUS_LINK" });
    expect(creates).toHaveLength(0);
  });

  it("keeps browser and scheduler production routes free of local phase resolution", () => {
    const root = resolve(import.meta.dirname, "..", "..", "..");
    const browserSession = readFileSync(resolve(root, "browser/lib/factory/transport/mutation-session.ts"), "utf8");
    const browserDelivery = readFileSync(resolve(root, "browser/lib/factory/transport/mutation-delivery.ts"), "utf8");
    const browserBoard = readFileSync(resolve(root, "browser/lib/factory/transport/mutation-board.ts"), "utf8");
    const schedulerDelivery = readFileSync(resolve(root, "src/factory/scheduler/scheduler-delivery-orchestration.ts"), "utf8");
    const schedulerRecovery = readFileSync(resolve(root, "src/factory/scheduler/scheduler-recovery-orchestration.ts"), "utf8");
    const schedulerLaunch = readFileSync(resolve(root, "src/shared/scheduler-executor.ts"), "utf8");
    const schedulerAutomation = readFileSync(resolve(root, "src/factory/scheduler/scheduler-automation-dispatch.ts"), "utf8");
    expect(browserSession).toContain('factory.write.ticket.phaseDispatch');
    expect(browserDelivery).toContain('factory.write.ticket.phaseDispatch');
    expect(browserBoard).toContain('factory.write.ticket.phaseDispatch');
    expect(schedulerDelivery).toContain("phaseDispatcher.dispatch");
    expect(schedulerRecovery).toContain("phaseDispatcher.dispatch");
    for (const source of [browserSession, browserDelivery, browserBoard, schedulerDelivery, schedulerRecovery, schedulerLaunch, schedulerAutomation]) {
      expect(source).not.toMatch(/resolveTicketSession\(/);
    }
    expect(browserSession).toContain('phase: "discussion"');
    expect(browserBoard).toContain('phase: "action"');
    expect(schedulerLaunch).toContain('"factory.write.ticket.phaseDispatch"');
    expect(schedulerAutomation).not.toContain('"chat.send"');
  });
});
