import { describe, expect, it, vi } from "vitest";

import {
  createFactorySchedulerService,
  createSchedulerStateStore,
  readPersistedState,
  createSchedulerToken,
  isTransientSchedulerFailure,
  type FactorySchedulerDeps,
  type PersistedSchedulerState,
  type SchedulerStateStore,
} from "./scheduler-service.ts";
import { readBackendSessionLinks, readBackendSessionLinksWithRunState } from "./scheduler-session-links.ts";
import { recordAcceptedRecoverySend, type RecoveryEpisodeRecord } from "./scheduler-recovery.ts";
import { DEFAULT_NUDGE_POLICY, withDashboardWakeUp } from "../../shared/nudge-policy.ts";
import { classifyGatewayRequestError } from "./scheduler-host.ts";
import type { PassCard } from "../../shared/scheduler-pass.ts";
import type { SessionLinkIndex } from "../../shared/scheduler-discovery.ts";
import { linkKey, type LinkedSession } from "../../shared/session-link.ts";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { NO_ISOLATED_CHECKOUT_REASON } from "../../shared/scheduler-ranking.ts";
import { createPrObservationStore, type PrObservationKeyedStore } from "./pr-observation-store.ts";
import type { PullRequestObservation } from "../delivery/pull-request-observation.ts";

const MAX_PLUGIN_STATE_JSON_BYTES = 65_536;
const MAX_PLUGIN_STATE_JSON_DEPTH = 64;

/**
 * Mirrors the Gateway plugin-state value validation. The keyed store rejects a
 * document that owns an `undefined` property ("must be JSON-serializable") and
 * drops the whole write, so a scheduler test must fail the same way.
 */
function assertPluginStateValue(value: unknown, label = "plugin state value"): void {
  const seen = new WeakSet<object>();
  const check = (input: unknown, path: string, depth: number): void => {
    if (depth > MAX_PLUGIN_STATE_JSON_DEPTH) {
      throw new Error(`${label} nesting exceeds maximum depth of ${MAX_PLUGIN_STATE_JSON_DEPTH}`);
    }
    if (input === null) return;
    const kind = typeof input;
    if (kind === "string" || kind === "boolean") return;
    if (kind === "number") {
      if (!Number.isFinite(input)) throw new Error(`${label} at ${path} must be a finite number`);
      return;
    }
    if (kind !== "object") throw new Error(`${label} at ${path} must be JSON-serializable`);
    const object = input as object;
    if (seen.has(object)) throw new Error(`${label} at ${path} must not contain circular references`);
    seen.add(object);
    try {
      if (Array.isArray(input)) {
        for (let index = 0; index < input.length; index += 1) {
          if (!(index in input)) throw new Error(`${label} array at ${path} must not be sparse`);
          check(input[index], `${path}[${index}]`, depth + 1);
        }
        return;
      }
      if (Object.getPrototypeOf(object) !== Object.prototype) {
        throw new Error(`${label} object at ${path} must be a plain object`);
      }
      if (Object.getOwnPropertySymbols(object).length > 0) {
        throw new Error(`${label} object at ${path} must not use symbol keys`);
      }
      const descriptors = Object.getOwnPropertyDescriptors(object);
      if (Object.keys(descriptors).length !== Object.keys(object).length) {
        throw new Error(`${label} object at ${path} must not use non-enumerable properties`);
      }
      for (const [key, descriptor] of Object.entries(descriptors)) {
        if (!("value" in descriptor) || descriptor.get || descriptor.set) {
          throw new Error(`${label} object at ${path}.${key} must use data properties`);
        }
        check(descriptor.value, `${path}.${key}`, depth + 1);
      }
    } finally {
      seen.delete(object);
    }
  };
  check(value, "value", 0);
  const bytes = new TextEncoder().encode(JSON.stringify(value)).byteLength;
  if (bytes > MAX_PLUGIN_STATE_JSON_BYTES) {
    throw new Error(`${label} exceeds ${MAX_PLUGIN_STATE_JSON_BYTES} byte limit`);
  }
}

function memoryStore(initial?: unknown): SchedulerStateStore & { value?: unknown; writes: number } {
  const store = {
    value: initial,
    writes: 0,
    async read() {
      return store.value;
    },
    async write(state: PersistedSchedulerState) {
      assertPluginStateValue(state);
      store.value = state;
      store.writes += 1;
    },
  };
  return store;
}

/** A persisted scheduler document with a retained tracked set. */
function trackedState(entries: { id: string; status: string }[]) {
  return {
    version: 1,
    intent: {
      state: "playing",
      workspaceId: "openclaw-factory",
      boardFilter: "",
      allBoards: true,
      capturedAt: "2026-11-19T00:00:00.000Z",
    },
    token: "scheduler:test:token",
    tracked: entries.map((entry) => ({
      id: entry.id,
      token: "scheduler:test:token",
      status: entry.status,
    })),
    reservations: [],
    updatedAt: "2026-11-19T00:00:00.000Z",
  };
}

/** Full backend launch capabilities with Gateway requests denied. */
function launcherRuntime() {
  return {
    gateway: {
      isAvailable: async () => true,
      request: async () => {
        throw new Error(
          'Gateway requests are only available to bundled or trusted official plugins. Plugin "factory" is neither.',
        );
      },
    },
    agent: {
      session: {
        listSessionEntries: () => [],
        getSessionEntryAsync: async () => undefined,
        prepareSessionEntryPatch: async () => ({}),
      },
    },
    subagent: {
      run: async ({ sessionKey }: { sessionKey: string }) => ({ runId: "run:1", sessionKey }),
      waitForRun: async () => ({ status: "running" }),
    },
    worktrees: {
      resolveCheckoutRoot: async () => process.cwd(),
      create: async ({ name }: { name: string }) => ({
        id: name,
        path: process.cwd(),
        branch: `openclaw/${name}`,
      }),
    },
  } as any;
}

function card(overrides: Partial<PassCard> & { id: string }): PassCard {
  return {
    title: overrides.id,
    status: "open",
    createdAt: 1_000,
    repository: "/srv/project",
    worktreeMode: "managed",
    ...overrides,
  };
}

function fakeTimer() {
  return {
    signal: new AbortController().signal,
    schedule: () => ({ cancel: () => undefined, stop: async () => undefined }),
  };
}

async function withService(service: ReturnType<typeof createFactorySchedulerService>) {
  await service.startService({ scheduler: fakeTimer() });
  return service;
}

function deps(overrides: Partial<FactorySchedulerDeps> = {}): FactorySchedulerDeps {
  let latestCards: readonly PassCard[] = [];
  const readCards = overrides.readCards ?? (async () => []);
  return {
    config: { enabled: true, capacity: 2, pollIntervalMs: 30_000 },
    deliveryReconciler: { mode: "off", maxTransitionsPerPass: 3 },
    workspaceIds: ["openclaw-factory"],
    agentIds: ["main"],
    store: memoryStore(),
    readLinks: async () => new Map() as SessionLinkIndex,
    runtime: undefined,
    now: () => 1_000_000,
    randomSeed: () => "scheduler:test:token",
    ...overrides,
    readCards: async (workspaceId) => {
      latestCards = await readCards(workspaceId);
      return latestCards;
    },
    readReadiness: overrides.readReadiness ?? (() => ({
      readyIds: latestCards.filter((row) => row.status === "open").map((row) => row.id),
    })),
  };
}

function automaticIntegrationPolicy() {
  return {
    status: "initialized" as const,
    revision: "policy:serialize",
    defaultsApplied: [],
    unknownKeys: [],
    policy: {
      schemaVersion: 1 as const,
      integrationMode: "direct_merge" as const,
      targetBranch: "main",
      review: { required: false, reviewer: "either" as const, independent: false },
      cleanup: { afterIntegration: "manual" as const },
      integration: { execution: "linked_session_prompt" as const, trigger: "automatic" as const },
    },
  };
}

function integrationCard(id: string, sha: string, repositoryId = "repo-1"): PassCard {
  return card({
    id,
    title: id,
    status: "ready_to_integrate",
    agentId: "main",
    delivery: {
      status: "valid",
      revision: `evidence:${id}`,
      repositoryId,
      targetBranch: "main",
      implementationSha: sha,
      worktreePath: `/worktrees/${id}`,
      primarySession: { sessionKey: `primary:${id}`, agentId: "main" },
      roleSessions: [],
    },
  });
}

function integrationLink(ticketId: string, role: "primary" | "integrator" = "primary"): [string, LinkedSession] {
  return [linkKey("openclaw-factory", ticketId, role), {
    key: `${role}:${ticketId}`,
    link: {
      schemaVersion: 1,
      workspaceId: "openclaw-factory",
      ticketId,
      launchSource: "manual",
      role,
      startedAt: "2026-11-23T20:00:00Z",
    },
    ...(role === "integrator" ? { parentSessionKey: `primary:${ticketId}` } : {}),
    hasActiveRun: false,
  }];
}

function integrationSessionRow(ticketId: string, role: "primary" | "integrator" = "primary") {
  return {
    key: `${role}:${ticketId}`,
    hasActiveRun: false,
    ...(role === "integrator" ? { parentSessionKey: `primary:${ticketId}` } : {}),
    pluginExtensions: [{
      pluginId: "factory",
      namespace: "ticket",
      value: {
        schemaVersion: 1,
        workspaceId: "openclaw-factory",
        ticketId,
        launchSource: "manual",
        role,
        startedAt: "2026-11-23T20:00:00Z",
      },
    }],
  };
}

function prCard(id: string): PassCard {
  return card({
    id,
    status: "ready_to_integrate",
    agentId: "main",
    delivery: {
      status: "valid",
      publication: {
        publishingSessionKey: `primary:${id}`,
        requestId: `request:${id}`,
        pullRequestUrl: `https://github.com/inercia/openclaw-factory/pull/${id.slice(-1)}`,
        repositoryId: "github.com/inercia/openclaw-factory",
        sourceSha: "a".repeat(40),
        workspacePath: "/srv/project",
        boundAt: "2026-12-09T12:00:00.000Z",
      },
    },
  });
}

function prObservation(id: string): PullRequestObservation {
  return {
    url: `https://github.com/inercia/openclaw-factory/pull/${id.slice(-1)}`,
    number: Number(id.slice(-1)),
    repository: "inercia/openclaw-factory",
    base: "main",
    head: `feature/${id}`,
    headSha: "a".repeat(40),
    state: "open",
    isDraft: true,
    mergeable: "MERGEABLE",
    mergeStateStatus: "DRAFT",
    reviewDecision: null,
    reviews: [],
    threads: [],
    checks: [],
    mergeCommitSha: null,
    observedAt: "2026-12-09T12:00:00.000Z",
  };
}

function retainedPrStore(): PrObservationKeyedStore & { readonly values: Map<string, unknown> } {
  const values = new Map<string, unknown>();
  return {
    values,
    lookup: async (key) => values.get(key),
    register: async (key, value) => { values.set(key, structuredClone(value)); },
  };
}

describe("bound pull-request polling", () => {
  it("observes only due tickets once, oldest nextPollAt first, under the per-pass cap", async () => {
    const keyed = retainedPrStore();
    const observations = createPrObservationStore(keyed);
    const closedUnmerged = { ...prCard("ob-0"), status: "blocked" };
    const cards = [prCard("ob-1"), prCard("ob-2"), prCard("ob-3"), closedUnmerged];
    const current = Date.parse("2026-12-09T12:00:00.000Z");
    await observations.recordSuccess({
      workspaceId: "openclaw-factory", ticketId: "ob-2",
      pullRequestUrl: cards[1].delivery!.publication!.pullRequestUrl,
      observation: prObservation("ob-2"), revision: "older", now: current - 7 * 60_000,
    });
    await observations.recordSuccess({
      workspaceId: "openclaw-factory", ticketId: "ob-1",
      pullRequestUrl: cards[0].delivery!.publication!.pullRequestUrl,
      observation: prObservation("ob-1"), revision: "old", now: current - 6 * 60_000,
    });
    await observations.recordSuccess({
      workspaceId: "openclaw-factory", ticketId: "ob-3",
      pullRequestUrl: cards[2].delivery!.publication!.pullRequestUrl,
      observation: prObservation("ob-3"), revision: "future", now: current,
    });
    const observe = vi.fn(async ({ ticketId }: { ticketId: string }) => ({
      ok: true as const,
      observation: prObservation(ticketId),
      revision: `fresh:${ticketId}`,
    }));
    const service = createFactorySchedulerService(deps({
      deliveryGithub: { botAllowlist: [], maxCallsPerPass: 1 },
      prObservations: observations,
      observePullRequest: observe,
      now: () => current,
      readCards: async () => cards,
      readDeliveryStatus: async (_workspaceId, ticketId) => ticketId === "ob-0"
        ? { blockers: ["pull_request_closed_unmerged"] }
        : undefined,
    }));
    await service.start({ workspaceId: "openclaw-factory", boardFilter: "" });
    await service.tick();

    expect(observe).toHaveBeenCalledTimes(1);
    expect(observe).toHaveBeenCalledWith(expect.objectContaining({ ticketId: "ob-2" }));
  });

  it("persists error backoff so a restarted service does not poll early", async () => {
    const keyed = retainedPrStore();
    const current = Date.parse("2026-12-09T12:00:00.000Z");
    const cards = [prCard("ob-4")];
    const observe = vi.fn(async () => ({ ok: false as const, kind: "rate_limited" as const, retryAfterSeconds: 120 }));
    const first = createFactorySchedulerService(deps({
      deliveryGithub: { botAllowlist: [], maxCallsPerPass: 10 },
      prObservations: createPrObservationStore(keyed),
      observePullRequest: observe,
      now: () => current,
      readCards: async () => cards,
    }));
    await first.start({ workspaceId: "openclaw-factory", boardFilter: "" });
    await first.tick();
    const firstState = await createPrObservationStore(keyed).read({
      workspaceId: "openclaw-factory", ticketId: "ob-4",
    });
    expect(firstState?.lastFailureKind).toBe("rate_limited");
    expect(firstState?.nextPollAt).toBe("2026-12-09T12:02:00.000Z");

    const restarted = createFactorySchedulerService(deps({
      deliveryGithub: { botAllowlist: [], maxCallsPerPass: 10 },
      prObservations: createPrObservationStore(keyed),
      observePullRequest: observe,
      now: () => current + 60_000,
      readCards: async () => cards,
    }));
    await restarted.start({ workspaceId: "openclaw-factory", boardFilter: "" });
    await restarted.tick();
    expect(observe).toHaveBeenCalledTimes(1);
  });

  it("uses the delegated polling interval when native Auto-fix owns the pull request", async () => {
    const current = Date.parse("2026-12-09T12:00:00.000Z");
    const card = prCard("ob-5");
    const observations = createPrObservationStore(retainedPrStore());
    const service = createFactorySchedulerService(deps({
      deliveryGithub: { botAllowlist: [], maxCallsPerPass: 10, delegatedPollIntervalMinutes: 15 },
      prObservations: observations,
      observePullRequest: vi.fn(async () => ({
        ok: true as const,
        observation: prObservation("ob-5"),
        revision: "fresh:ob-5",
      })),
      readNativeAutoFix: async () => "enabled",
      now: () => current,
      readCards: async () => [card],
    }));
    await service.start({ workspaceId: "openclaw-factory", boardFilter: "" });
    await service.tick();

    expect((await observations.read({ workspaceId: "openclaw-factory", ticketId: card.id }))?.nextPollAt)
      .toBe("2026-12-09T12:15:00.000Z");
  });

  it("records the native Auto-fix handover once and baselines existing feedback", async () => {
    const current = Date.parse("2026-12-09T12:00:00.000Z");
    const card = prCard("ob-6");
    const observations = createPrObservationStore(retainedPrStore());
    const observed = prObservation("ob-6");
    observed.reviews.push({
      id: "review-old", author: "maintainer", authorAssociation: "MEMBER",
      state: "CHANGES_REQUESTED", commitId: observed.headSha,
      submittedAt: "2026-12-09T11:00:00.000Z",
    });
    observed.threads.push({
      id: "thread-old", isResolved: false, isOutdated: false, path: "src/example.ts",
      author: "maintainer", firstComment: null,
    });
    await observations.recordSuccess({
      workspaceId: "openclaw-factory", ticketId: card.id,
      pullRequestUrl: card.delivery!.publication!.pullRequestUrl,
      observation: observed, revision: "old", now: current,
    });
    await observations.recordNativeAutoFix({
      workspaceId: "openclaw-factory", ticketId: card.id,
      pullRequestUrl: card.delivery!.publication!.pullRequestUrl,
      nativeAutoFix: "enabled", now: current,
    });
    const write = vi.fn(async () => ({ ok: true as const, value: {} }));
    const service = createFactorySchedulerService(deps({
      prObservations: observations,
      observePullRequest: vi.fn(),
      readNativeAutoFix: async () => "disabled",
      now: () => current,
      readCards: async () => [card],
      repository: { write, body: vi.fn() } as FactorySchedulerDeps["repository"],
    }));
    await service.start({ workspaceId: "openclaw-factory", boardFilter: "" });
    await service.tick();

    expect(write).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledWith("openclaw-factory", expect.objectContaining({
      kind: "comment",
      id: card.id,
      text: "PROGRESS: TEXT: Native auto-fix disabled; Factory resumes corrections from new feedback only.",
    }));
    expect(await observations.read({ workspaceId: "openclaw-factory", ticketId: card.id }))
      .toMatchObject({
        nativeAutoFix: "disabled",
        handledReviewIds: ["review-old"],
        handledThreadIds: ["thread-old"],
      });
  });
});

describe("closed-ticket session cleanup", () => {
  it.each(["paused", "playing"] as const)("archives an idle linked session while %s without dispatch side effects", async (intentState) => {
    const sessionKey = "agent:main:dashboard:closed-ticket";
    const archived = vi.fn();
    const run = vi.fn(async () => ({ runId: "unexpected", sessionKey }));
    const write = vi.fn(async () => ({ ok: true, value: {} }));
    const closeEpics = vi.fn(async () => undefined);
    const store = memoryStore({
      version: 1,
      intent: {
        state: intentState,
        workspaceId: "openclaw-factory",
        boardFilter: "__all__",
        allBoards: true,
        capturedAt: "2026-12-01T00:00:00.000Z",
      },
      token: "scheduler:test:token",
      tracked: [],
      reservations: [],
      updatedAt: "2026-12-01T00:00:00.000Z",
    });
    const session = {
      key: sessionKey,
      sessionId: "session-closed",
      lifecycleRevision: "revision-closed",
      link: {
        schemaVersion: 1 as const,
        workspaceId: "openclaw-factory",
        ticketId: "closed-ticket",
        launchSource: "manual" as const,
        startedAt: "2026-12-01T00:00:00.000Z",
      },
      updatedAt: 800_000,
    };
    const entry = {
      sessionId: "session-closed",
      lifecycleRevision: "revision-closed",
      lastRunId: "run-closed",
      lastActivityAt: 800_000,
    };
    const runtime = launcherRuntime();
    runtime.agent.session.getSessionEntryAsync = vi.fn(async () => entry);
    runtime.agent.session.prepareSessionEntryPatch = vi.fn(async ({ prepare }: any) => {
      const patch = prepare(entry);
      if (patch?.archivedAt) archived();
      return {};
    });
    runtime.subagent.run = run;
    runtime.subagent.waitForRun = vi.fn(async () => ({ status: "done" }));
    const service = await withService(createFactorySchedulerService(deps({
      store,
      runtime,
      workspaceRoot: () => process.cwd(),
      repository: {
        body: async () => ({ show: { ok: true, value: [{ id: "closed-ticket", status: "closed" }] } }),
        write,
      } as any,
      closeCompletedEpics: closeEpics,
      readCards: async () => [card({ id: "closed-ticket", status: "closed" })],
      readLinks: async () => new Map([[linkKey("openclaw-factory", "closed-ticket"), session]]),
      archivePolicy: () => ({ enabled: true, idleMs: 60_000 }),
    })));

    const status = await service.tick();

    expect(status.state).not.toBe("error");
    expect(archived).toHaveBeenCalledTimes(1);
    expect(run).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    if (intentState === "paused") expect(closeEpics).not.toHaveBeenCalled();
    await service.stopService();
  });
});

describe("readPersistedState", () => {
  it("rejects a document that is not ours or has no stable token", () => {
    expect(readPersistedState(undefined)).toBeUndefined();
    expect(readPersistedState({ version: 2, token: "abc" })).toBeUndefined();
    expect(readPersistedState({ version: 1, token: "" })).toBeUndefined();
  });

  it("keeps pending departure archives, dropping malformed rows", () => {
    const state = readPersistedState({
      version: 1,
      token: "scheduler:a:b",
      updatedAt: "2026-11-19T00:00:00.000Z",
      pendingArchives: [
        { ticketId: "ob-1", token: "scheduler:a:b", sessionKey: "k", since: 5, because: "closed" },
        { ticketId: "ob-2", token: "scheduler:a:b", sessionKey: "", since: 5 },
        { ticketId: "", token: "scheduler:a:b", sessionKey: "k", since: 5 },
        { ticketId: "ob-3", token: "scheduler:a:b", sessionKey: "k", since: 0 },
      ],
    });
    expect(state?.pendingArchives).toEqual([
      { ticketId: "ob-1", token: "scheduler:a:b", sessionKey: "k", since: 5, because: "closed" },
    ]);
  });

  it("keeps a valid intent and drops malformed tracked rows", () => {
    const state = readPersistedState({
      version: 1,
      token: "scheduler:a:b",
      updatedAt: "2026-11-19T00:00:00.000Z",
      intent: {
        state: "playing",
        workspaceId: "openclaw-factory",
        boardFilter: "__all__",
        allBoards: true,
        capturedAt: "2026-11-19T00:00:00.000Z",
      },
      tracked: [
        { id: "ob-1", token: "scheduler:a:b", status: "in_progress" },
        { id: "", token: "x", status: "open" },
        { nope: true },
      ],
      reservations: [{ id: "ob-2", token: "scheduler:a:b", expiresAt: 5 }],
    });
    expect(state?.intent?.state).toBe("playing");
    expect(state?.tracked.map((ticket) => ticket.id)).toEqual(["ob-1"]);
    expect(state?.reservations).toHaveLength(1);
  });

  it("restores parked missing-owner reservations and their repair guidance", () => {
    const state = readPersistedState({
      version: 1,
      token: "scheduler:a:b",
      updatedAt: "2026-11-25T00:00:00.000Z",
      parked: [{
        ticketId: "ob-1",
        worktreeName: "ob-1",
        ownerKind: "session",
        ownerId: "agent:gone:session",
        reason: "stale reservation",
        parkedAt: "2026-11-25T00:00:00.000Z",
        repair: { redundant: false, reason: "snapshot has changes" },
      }],
    });
    expect(state?.parked).toEqual([expect.objectContaining({
      ticketId: "ob-1",
      worktreeName: "ob-1",
      repair: { redundant: false, reason: "snapshot has changes" },
    })]);
  });

  it("restores accepted delivery phase receipts without replaying an episode", () => {
    const state = readPersistedState({
      version: 1,
      token: "scheduler:a:b",
      updatedAt: "2026-11-19T00:00:00.000Z",
      deliveryReceipts: [{
        id: "delivery:alpha:ob-1:episode:1",
        workspaceId: "alpha",
        ticketId: "ob-1",
        phase: "integration",
        episode: "episode:1",
        policyRevision: "policy:1",
        sourceSha: "a".repeat(40),
        purpose: "reconcile_only",
        sessionKey: "agent:programador:primary",
        role: "integrator",
        sentAt: "2026-11-19T00:00:01.000Z",
      }],
    });
    expect(state?.deliveryReceipts).toHaveLength(1);
    expect(state?.deliveryReceipts?.[0]).toMatchObject({
      episode: "episode:1",
      policyRevision: "policy:1",
      sourceSha: "a".repeat(40),
      purpose: "reconcile_only",
      role: "integrator",
    });
  });

  it("restores failed delivery attempts without a session key but drops keyless accepted receipts", () => {
    const failed = {
      id: "delivery:alpha:ob-1:episode:1:1",
      workspaceId: "alpha",
      ticketId: "ob-1",
      phase: "integration",
      episode: "episode:1",
      role: "integrator",
      sentAt: "2026-11-19T00:00:01.000Z",
      failed: true,
    };
    const state = readPersistedState({
      version: 1,
      token: "scheduler:a:b",
      updatedAt: "2026-11-19T00:00:00.000Z",
      deliveryReceipts: [failed, { ...failed, id: "accepted-without-session", failed: false }],
    });
    expect(state?.deliveryReceipts).toEqual([failed]);
  });

  it("restores a bounded launch receipt journal and drops malformed rows", () => {
    const state = readPersistedState({
      version: 1,
      token: "scheduler:a:b",
      updatedAt: "2026-11-19T00:00:00.000Z",
      launchReceipts: [
        {
          id: "alpha:ob-1:session:1",
          sequence: 1,
          workspaceId: "alpha",
          ticketId: "ob-1",
          title: "One",
          reason: "P1; leaf at depth 0",
          sessionKey: "session:1",
          schedulerToken: "automation:factory:scheduler",
          acceptedAt: "2026-11-19T00:00:01.000Z",
        },
        { id: "broken", sequence: 2 },
      ],
    });
    expect(state?.launchReceipts).toHaveLength(1);
    expect(state?.launchReceipts?.[0]?.reason).toContain("leaf");
  });

  it("restores revision-aware recovery budgets and escalations", () => {
    const state = readPersistedState({
      version: 1,
      token: "scheduler:a:b",
      updatedAt: "2026-11-19T00:00:00.000Z",
      recoveryRecords: [{
        id: "alpha#ob-1#implementation#episode:1#primary#session:1",
        workspaceId: "alpha",
        ticketId: "ob-1",
        phase: "implementation",
        episode: "episode:1",
        role: "primary",
        sessionKey: "session:1",
        actionableAt: "2026-11-19T00:00:00.000Z",
        accepted: [{ id: "accepted:1", sentAt: "2026-11-19T01:00:00.000Z" }],
        lastAcceptedAt: "2026-11-19T01:00:00.000Z",
        escalatedAt: "2026-11-19T01:30:00.000Z",
        conflicts: 1,
      }],
    });
    expect(state?.recoveryRecords?.[0]).toMatchObject({
      phase: "implementation",
      conflicts: 1,
      accepted: [{ id: "accepted:1" }],
    });
  });
});

describe("scheduler token", () => {
  it("requires the metadata-safe character set", () => {
    expect(createSchedulerToken("scheduler:1:abc")).toBe("scheduler:1:abc");
    expect(() => createSchedulerToken("bad token!")).toThrow(/3-200 characters/);
  });
});

describe("classifyGatewayRequestError", () => {
  it("records the trust refusal as denied instead of unsupported", () => {
    expect(
      classifyGatewayRequestError(
        new Error(
          'Gateway requests are only available to bundled or trusted official plugins. Plugin "factory" is neither.',
        ),
      ).outcome,
    ).toBe("denied");
  });

  it("recognises an absent request context", () => {
    expect(
      classifyGatewayRequestError(
        new Error("Plugin embedded-agent execution requires an active plugin runtime scope."),
      ).outcome,
    ).toBe("unavailable");
  });

  it("does not guess about anything else", () => {
    expect(classifyGatewayRequestError(new Error("boom")).outcome).toBe("unknown");
  });

  it("recognizes reload and timeout noise as transient", () => {
    expect(isTransientSchedulerFailure("PluginInstanceUnavailableError during plugin reload")).toBe(true);
    expect(isTransientSchedulerFailure("factory.scheduler.status timed out")).toBe(true);
    expect(isTransientSchedulerFailure("worktree owner missing")).toBe(false);
  });
});

describe("scheduler service", () => {
  it("makes overlapping and repeated service starts idempotent", async () => {
    const scheduler = {
      signal: new AbortController().signal,
      schedule: vi.fn(() => ({ cancel: vi.fn(), stop: async () => undefined })),
    };
    const context = { scheduler };
    const service = createFactorySchedulerService(deps());
    await Promise.all([
      service.startService(context),
      service.startService(context),
    ]);
    await service.startService(context);
    expect(scheduler.schedule).toHaveBeenCalledTimes(1);
    await service.stopService();
  });

  it("keeps only the newest plugin generation's service active", async () => {
    const first = {
      signal: new AbortController().signal,
      schedule: vi.fn(() => ({ cancel: vi.fn(), stop: async () => undefined })),
    };
    const second = {
      signal: new AbortController().signal,
      schedule: vi.fn(() => ({ cancel: vi.fn(), stop: async () => undefined })),
    };
    const retired = createFactorySchedulerService(deps({ isCurrent: () => true }));
    const current = createFactorySchedulerService(deps({ isCurrent: () => true }));

    await retired.startService({ scheduler: first });
    await current.startService({ scheduler: second });
    await retired.stopService();

    expect(first.schedule).toHaveBeenCalledTimes(1);
    expect(second.schedule).toHaveBeenCalledTimes(1);
    const tick = second.schedule.mock.calls[0]?.[0].run;
    expect(tick).toBeTypeOf("function");
    await current.start({ workspaceId: "openclaw-factory", boardFilter: "" });
    await tick();
    expect(current.status().lastPassAt).toBeDefined();

    await current.stopService();
  });

  it("does not wait for a delayed previous-generation stop before publishing the replacement", async () => {
    let releaseStop!: () => void;
    const stopBlocked = new Promise<void>((resolve) => { releaseStop = resolve; });
    const cancel = vi.fn();
    const firstScheduler = {
      signal: new AbortController().signal,
      schedule: vi.fn(() => ({ cancel, stop: async () => stopBlocked })),
    };
    const secondScheduler = {
      signal: new AbortController().signal,
      schedule: vi.fn(() => ({ cancel: vi.fn(), stop: async () => undefined })),
    };
    const retired = createFactorySchedulerService(deps());
    const current = createFactorySchedulerService(deps());
    await retired.startService({ scheduler: firstScheduler });

    const replacement = current.startService({ scheduler: secondScheduler });
    await expect(Promise.race([
      replacement.then(() => true),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 20)),
    ])).resolves.toBe(true);

    expect(cancel).toHaveBeenCalledTimes(1);
    expect(secondScheduler.schedule).toHaveBeenCalledTimes(1);
    expect(retired.status().capabilities).toEqual(current.status().capabilities);
    releaseStop();
    await Promise.all([retired.stopService(), current.stopService()]);
  });

  it("cleans up and replaces a generation whose timer stop rejects", async () => {
    const cancel = vi.fn();
    const firstScheduler = {
      signal: new AbortController().signal,
      schedule: vi.fn(() => ({
        cancel,
        stop: async () => { throw new Error("retired timer stop failed"); },
      })),
    };
    const runs: Array<() => void | Promise<unknown>> = [];
    const secondScheduler = {
      signal: new AbortController().signal,
      schedule: vi.fn((input: { run: () => void | Promise<unknown> }) => {
        runs.push(input.run);
        return { cancel: vi.fn(), stop: async () => undefined };
      }),
    };
    const retired = createFactorySchedulerService(deps());
    const current = createFactorySchedulerService(deps());
    await retired.startService({ scheduler: firstScheduler });
    await expect(current.startService({ scheduler: secondScheduler })).resolves.toBe(true);

    expect(cancel).toHaveBeenCalledTimes(1);
    expect(runs).toHaveLength(1);
    await runs[0]!();
    await current.stopService();
  });

  it("bounds failed startup and leaves an actionable service error", async () => {
    vi.useFakeTimers();
    try {
      const store = memoryStore();
      const read = store.read.bind(store);
      store.read = vi.fn(async () => {
        await new Promise<void>(() => undefined);
        return read();
      });
      const service = createFactorySchedulerService(deps({ store }));
      const startup = service.startService({ scheduler: fakeTimer() });
      const rejection = expect(startup).rejects.toThrow("did not start within 5000ms");
      await vi.advanceTimersByTimeAsync(5_000);
      await rejection;
      expect(service.status().automation).toMatchObject({
        state: "unavailable",
        healthReason: "service-unavailable",
        reason: expect.stringContaining("retry Automatic start after checking the Gateway logs"),
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("preserves persisted play through repeated replacements with only the active tick running", async () => {
    const store = memoryStore(trackedState([]));
    const readCards = vi.fn(async () => [] as readonly PassCard[]);
    const generations = Array.from({ length: 3 }, () =>
      createFactorySchedulerService(deps({ store, readCards })));
    const timers = generations.map(() => {
      const runs: Array<() => void | Promise<unknown>> = [];
      return {
        runs,
        scheduler: {
          signal: new AbortController().signal,
          schedule: vi.fn((input: { run: () => void | Promise<unknown> }) => {
            runs.push(input.run);
            return { cancel: vi.fn(), stop: async () => undefined };
          }),
        },
      };
    });

    await generations[0]!.startService({ scheduler: timers[0]!.scheduler });
    expect(generations[0]!.status()).toMatchObject({ state: "playing", intent: "playing" });
    await generations[1]!.startService({ scheduler: timers[1]!.scheduler });
    await timers[0]!.runs[0]!();
    expect(readCards).not.toHaveBeenCalled();
    await generations[2]!.startService({ scheduler: timers[2]!.scheduler });
    await timers[1]!.runs[0]!();
    expect(readCards).not.toHaveBeenCalled();
    await timers[2]!.runs[0]!();
    expect(readCards).toHaveBeenCalledTimes(1);
    expect(generations[2]!.status()).toMatchObject({ state: "blocked", intent: "playing" });
    await generations[2]!.stopService();
  });

  it("fences a delayed startup after a replacement generation takes ownership", async () => {
    let releaseRestore!: () => void;
    const restoreBlocked = new Promise<void>((resolve) => { releaseRestore = resolve; });
    const store = memoryStore();
    const read = store.read.bind(store);
    store.read = vi.fn(async () => {
      await restoreBlocked;
      return read();
    });
    const firstScheduler = {
      signal: new AbortController().signal,
      schedule: vi.fn(() => ({ cancel: vi.fn(), stop: async () => undefined })),
    };
    const secondScheduler = {
      signal: new AbortController().signal,
      schedule: vi.fn(() => ({ cancel: vi.fn(), stop: async () => undefined })),
    };
    const retired = createFactorySchedulerService(deps({ store, isCurrent: () => true }));
    const starting = retired.startService({ scheduler: firstScheduler });
    await vi.waitFor(() => expect(store.read).toHaveBeenCalledTimes(1));

    const current = createFactorySchedulerService(deps({ isCurrent: () => true }));
    store.read = async () => undefined;
    const replacement = current.startService({ scheduler: secondScheduler });
    releaseRestore();
    await Promise.all([starting, replacement]);

    expect(firstScheduler.schedule).not.toHaveBeenCalled();
    expect(secondScheduler.schedule).toHaveBeenCalledTimes(1);
    await current.stopService();
  });

  it("recovers the same service after a config stop during asynchronous startup", async () => {
    let releaseRestore!: () => void;
    const restoreBlocked = new Promise<void>((resolve) => { releaseRestore = resolve; });
    const store = memoryStore();
    const read = store.read.bind(store);
    store.read = vi.fn()
      .mockImplementationOnce(async () => {
        await restoreBlocked;
        return read();
      })
      .mockImplementation(read);
    const scheduler = {
      signal: new AbortController().signal,
      schedule: vi.fn(() => ({ cancel: vi.fn(), stop: async () => undefined })),
    };
    const service = createFactorySchedulerService(deps({ store }));

    const obsoleteStart = service.startService({ scheduler });
    await vi.waitFor(() => expect(store.read).toHaveBeenCalledTimes(1));
    const stopping = service.stopService();
    const replacementStart = service.startService({ scheduler });
    releaseRestore();
    await Promise.all([obsoleteStart, stopping, replacementStart]);

    expect(scheduler.schedule).toHaveBeenCalledTimes(1);
    expect(service.status().state).toBe("idle");
    expect(service.status().intent).toBeNull();
    await service.tick();
    await service.stopService();
  });

  it("waits for startup before checking or reconciling automation", async () => {
    let releaseRestore!: () => void;
    const restoreBlocked = new Promise<void>((resolve) => { releaseRestore = resolve; });
    const store = memoryStore();
    const read = store.read.bind(store);
    store.read = vi.fn(async () => {
      await restoreBlocked;
      return read();
    });
    const scheduler = {
      signal: new AbortController().signal,
      schedule: vi.fn(() => ({ cancel: vi.fn(), stop: async () => undefined })),
    };
    const inspectAutomation = vi.fn(async () => ({
      state: "declared" as const, lastAction: "unchanged" as const, id: "managed", enabled: true,
    }));
    const reconcileAutomation = vi.fn(async () => ({
      state: "declared" as const, lastAction: "unchanged" as const, id: "managed", enabled: true,
    }));
    const service = createFactorySchedulerService(deps({
      store, inspectAutomation, reconcileAutomation,
    }));
    const startup = service.startService({ scheduler });
    await vi.waitFor(() => expect(store.read).toHaveBeenCalledTimes(1));
    const checking = service.checkAutomation();
    const activation = service.start({ workspaceId: "openclaw-factory", boardFilter: "" });

    expect(inspectAutomation).not.toHaveBeenCalled();
    expect(service.status().automation?.reason).not.toBe("the scheduler service is not started");
    releaseRestore();
    await Promise.all([startup, checking, activation]);
    expect(inspectAutomation).toHaveBeenCalledTimes(3);
    expect(reconcileAutomation).toHaveBeenCalledTimes(1);
    expect(reconcileAutomation).toHaveBeenCalledWith(expect.objectContaining({ repair: true }));
    await service.stopService();
  });

  it("only inspects automation on service start and periodically", async () => {
    const runs: Array<() => void | Promise<unknown>> = [];
    const scheduler = {
      signal: new AbortController().signal,
      schedule: vi.fn((input: { run: () => void | Promise<unknown> }) => {
        runs.push(input.run);
        return { cancel: vi.fn(), stop: async () => undefined };
      }),
    };
    const inspect = vi.fn(async () => ({
      state: "declared" as const,
      lastAction: "unchanged" as const,
      at: "2026-11-25T00:00:00.000Z",
      id: "managed",
      enabled: true,
      health: "healthy" as const,
    }));
    const reconcile = vi.fn();
    const service = createFactorySchedulerService(deps({ reconcileAutomation: reconcile, inspectAutomation: inspect }));
    await service.startService({ scheduler, getCron: () => undefined });
    expect(inspect).toHaveBeenCalledTimes(1);
    expect(reconcile).not.toHaveBeenCalled();
    expect(service.status().automation).toMatchObject({ id: "managed", state: "declared" });
    const automationRun = runs[0];
    expect(automationRun).toBeTypeOf("function");
    await automationRun!();
    expect(inspect).toHaveBeenCalledTimes(2);
    expect(reconcile).not.toHaveBeenCalled();
    await service.stopService();
    expect(reconcile).not.toHaveBeenCalled();
  });

  it("provisions the dispatcher before activating scheduler intent", async () => {
    const scheduler = {
      signal: new AbortController().signal,
      schedule: vi.fn(() => ({ cancel: vi.fn(), stop: async () => undefined })),
    };
    const store = memoryStore();
    const reconcile = vi.fn()
      .mockResolvedValue({
        state: "declared",
        lastAction: "declared",
        id: "managed",
        enabled: true,
        health: "unknown",
        healthReason: "unreadable",
        reason: "the automation has not reported a trigger evaluation",
      });
    const service = createFactorySchedulerService(deps({ store, reconcileAutomation: reconcile }));
    await service.startService({ scheduler, getCron: () => undefined });

    const started = await service.start({ workspaceId: "openclaw-factory", boardFilter: "alpha" });

    expect(started).toMatchObject({
      state: "playing",
      intent: "playing",
      automation: { id: "managed", state: "declared" },
    });
    expect(reconcile).toHaveBeenCalledWith(expect.objectContaining({
      scheduler,
      repair: true,
    }));
    expect(store.value).toMatchObject({ intent: { state: "playing", boardFilter: "alpha" } });

    const paused = await service.pause();
    expect(paused).toMatchObject({ state: "paused", intent: "paused" });
    const restarted = await service.start({ workspaceId: "openclaw-factory", boardFilter: "beta" });
    expect(restarted).toMatchObject({ state: "playing", boardFilter: "beta" });
    expect(reconcile).toHaveBeenCalledTimes(2);
    expect(store.value).toMatchObject({ intent: { state: "playing", boardFilter: "beta" } });
    await service.stopService();
  });

  it.each([
    {
      automation: {
        state: "duplicate" as const,
        lastAction: "none" as const,
        reason: "2 automations use factory:scheduler",
      },
      expected: "Remove the duplicate factory:scheduler automations",
    },
    {
      automation: {
        state: "owner-required" as const,
        lastAction: "none" as const,
        reason: "the host could not select an agent for the scheduler automation",
      },
      expected: "Configure scheduler.agentId or a Gateway system agent",
    },
    {
      automation: {
        state: "error" as const,
        lastAction: "none" as const,
        reason: "permission denied",
      },
      expected: "Verify automation write permissions",
    },
  ])("does not activate when dispatcher provisioning fails: $automation.state", async ({ automation, expected }) => {
    const scheduler = {
      signal: new AbortController().signal,
      schedule: vi.fn(() => ({ cancel: vi.fn(), stop: async () => undefined })),
    };
    const store = memoryStore();
    const reconcile = vi.fn().mockResolvedValueOnce(automation);
    const service = createFactorySchedulerService(deps({ store, reconcileAutomation: reconcile }));
    await service.startService({ scheduler, getCron: () => undefined });

    const started = await service.start({ workspaceId: "openclaw-factory", boardFilter: "" });

    expect(started.state).toBe("error");
    expect(started.reason).toContain(expected);
    expect(store.value).toBeUndefined();
    await service.stopService();
  });

  it("answers the fresh automation check read-only and refuses before start", async () => {
    const scheduler = {
      signal: new AbortController().signal,
      schedule: vi.fn(() => ({ cancel: vi.fn(), stop: async () => undefined })),
    };
    const reconcile = vi.fn(async () => ({
      state: "declared" as const,
      lastAction: "unchanged" as const,
      at: "2026-11-25T00:00:00.000Z",
      id: "managed",
      enabled: true,
    }));
    const inspect = vi.fn(async () => ({
      state: "declared" as const,
      lastAction: "unchanged" as const,
      at: "2026-11-25T00:00:00.000Z",
      id: "managed",
      enabled: true,
      health: "healthy" as const,
    }));
    const service = createFactorySchedulerService(
      deps({ reconcileAutomation: reconcile, inspectAutomation: inspect }),
    );
    await expect(service.checkAutomation()).rejects.toThrow("not started");

    await service.startService({ scheduler, getCron: () => undefined });
    await expect(service.checkAutomation()).resolves.toMatchObject({
      id: "managed",
      health: "healthy",
    });
    // The fresh read never reconciles: recovery belongs to Automatic start.
    expect(inspect).toHaveBeenCalledTimes(2);
    expect(reconcile).not.toHaveBeenCalled();
  });

  it("exposes an unavailable service context instead of reporting a missing automation", () => {
    const service = createFactorySchedulerService(deps());

    expect(service.status().automation).toMatchObject({
      state: "unavailable",
      health: "unknown",
      healthReason: "service-unavailable",
      reason: "the scheduler service is not started",
    });
  });

  it("reports unhealthy automation while playing without repairing in the background", async () => {
    const runs: Array<() => void | Promise<unknown>> = [];
    const scheduler = {
      signal: new AbortController().signal,
      schedule: vi.fn((input: { run: () => void | Promise<unknown> }) => {
        runs.push(input.run);
        return { cancel: vi.fn(), stop: async () => undefined };
      }),
    };
    const store = memoryStore({
      ...trackedState([]),
      intent: {
        state: "playing",
        workspaceId: "openclaw-factory",
        boardFilter: "",
        allBoards: true,
        capturedAt: "2026-11-19T00:00:00.000Z",
      },
    });
    const reconcile = vi.fn(async () => ({
      state: "declared" as const,
      lastAction: "unchanged" as const,
      id: "managed",
      enabled: true,
      health: "healthy" as const,
    }));
    const inspect = vi.fn()
      .mockResolvedValueOnce({
        state: "error",
        lastAction: "none",
        id: "managed",
        enabled: true,
        health: "unhealthy",
        healthReason: "stalled",
        reason: "the scheduler automation trigger has stalled",
      })
      .mockResolvedValueOnce({
        state: "declared",
        lastAction: "unchanged",
        id: "managed",
        enabled: true,
        health: "healthy",
      })
      .mockResolvedValue({
        state: "error",
        lastAction: "none",
        id: "managed",
        enabled: true,
        health: "unhealthy",
        healthReason: "stalled",
        reason: "the scheduler automation trigger has stalled",
      });
    const log = vi.fn();
    const service = createFactorySchedulerService(deps({ store, reconcileAutomation: reconcile, inspectAutomation: inspect, log }));
    await service.startService({ scheduler });

    await runs[0]!();
    expect(reconcile).not.toHaveBeenCalled();
    expect(inspect).toHaveBeenCalledTimes(2);
    expect(service.status().automation).toMatchObject({
      health: "healthy",
    });

    await runs[0]!();
    expect(reconcile).not.toHaveBeenCalled();
    expect(inspect).toHaveBeenCalledTimes(3);
    expect(service.status().automation).toMatchObject({
      health: "unhealthy",
      healthReason: "stalled",
    });
    await service.stopService();
  });

  it("does not repair a stalled automation while scheduler intent is paused", async () => {
    const runs: Array<() => void | Promise<unknown>> = [];
    const scheduler = {
      signal: new AbortController().signal,
      schedule: vi.fn((input: { run: () => void | Promise<unknown> }) => {
        runs.push(input.run);
        return { cancel: vi.fn(), stop: async () => undefined };
      }),
    };
    const reconcile = vi.fn(async () => ({
      state: "declared" as const,
      lastAction: "unchanged" as const,
      id: "managed",
      enabled: true,
      health: "healthy" as const,
    }));
    const inspect = vi.fn(async () => ({
      state: "error" as const,
      lastAction: "none" as const,
      id: "managed",
      enabled: true,
      health: "unhealthy" as const,
      healthReason: "stalled" as const,
      reason: "the scheduler automation trigger has stalled",
    }));
    const store = memoryStore({
      ...trackedState([]),
      intent: {
        state: "paused",
        workspaceId: "openclaw-factory",
        boardFilter: "",
        allBoards: true,
        capturedAt: "2026-11-19T00:00:00.000Z",
      },
    });
    const service = createFactorySchedulerService(deps({ store, reconcileAutomation: reconcile, inspectAutomation: inspect }));
    await service.startService({ scheduler });

    await runs[0]!();

    expect(inspect).toHaveBeenCalledTimes(2);
    expect(reconcile).not.toHaveBeenCalled();
    expect(service.status().automation).toMatchObject({ health: "unhealthy", healthReason: "stalled" });
    expect(service.status().automation?.repair).toBeUndefined();
    await service.stopService();
  });

  it("keeps a failed post-start reconciliation health read visible and actionable", async () => {
    const runs: Array<() => void | Promise<unknown>> = [];
    const scheduler = {
      signal: new AbortController().signal,
      schedule: vi.fn((input: { run: () => void | Promise<unknown> }) => {
        runs.push(input.run);
        return { cancel: vi.fn(), stop: async () => undefined };
      }),
    };
    const inspect = vi.fn()
      .mockResolvedValueOnce({
        state: "missing",
        lastAction: "none",
        reason: "the scheduler automation is not declared",
      })
      .mockRejectedValueOnce(new Error("automation inspection timed out"));
    const reconcile = vi.fn(async () => ({
      state: "declared" as const,
      lastAction: "declared" as const,
      id: "managed",
      enabled: true,
    }));
    const service = createFactorySchedulerService(deps({
      store: memoryStore(trackedState([])),
      reconcileAutomation: reconcile,
      inspectAutomation: inspect,
    }));
    await service.startService({ scheduler });

    await service.start({ workspaceId: "openclaw-factory", boardFilter: "" });

    expect(reconcile).toHaveBeenCalledTimes(1);
    expect(service.status().automation?.repair).toMatchObject({
      state: "failed",
      attempts: 1,
      reason: "the post-repair health read failed: automation inspection timed out",
    });
    expect(service.status().automation).toMatchObject({
      state: "error",
      health: "unknown",
      healthReason: "unreadable",
      reason: "the post-repair health read failed: automation inspection timed out",
    });
    await service.stopService();
  });

  it("is disabled until the operator enables the scheduler", async () => {
    const service = createFactorySchedulerService(
      deps({ config: { enabled: false, capacity: 2, pollIntervalMs: 30_000 } }),
    );
    const status = await service.tick();
    expect(status.state).toBe("disabled");
    await expect(service.start({ workspaceId: "openclaw-factory", boardFilter: "" })).resolves.toMatchObject({
      state: "disabled",
    });
  });

  it("refuses a workspace that is not configured", async () => {
    const service = createFactorySchedulerService(deps());
    const status = await service.start({ workspaceId: "nope", boardFilter: "" });
    expect(status.state).toBe("error");
    expect(status.reason).toContain("not configured");
  });

  it("exposes the scheduling intent start time with status and start responses", async () => {
    const service = createFactorySchedulerService(deps());
    const started = await service.start({ workspaceId: "openclaw-factory", boardFilter: "" });
    expect(started.startedAt).toEqual(expect.any(String));
    expect(Number.isFinite(Date.parse(started.startedAt!))).toBe(true);
    expect(service.status().startedAt).toBe(started.startedAt);
  });

  it("validates, deduplicates and bounds confirmed automatic launch receipts", async () => {
    const links = new Map<string, unknown>();
    const store = memoryStore();
    const service = createFactorySchedulerService(deps({
      store,
      readLinks: async () => links as SessionLinkIndex,
    }));
    for (let sequence = 1; sequence <= 55; sequence += 1) {
      const ticketId = `ob-${sequence}`;
      const sessionKey = `session:${sequence}`;
      links.set(`openclaw-factory\u0000${ticketId}`, {
        key: sessionKey,
        link: {
          schemaVersion: 1 as const,
          workspaceId: "openclaw-factory",
          ticketId,
          launchSource: "scheduler" as const,
          schedulerToken: "automation:factory:scheduler",
          startedAt: "2026-11-25T09:00:00.000Z",
        },
        archived: false,
      });
      await service.confirmLaunch({
        id: `openclaw-factory:${ticketId}:${sessionKey}`,
        workspaceId: "openclaw-factory",
        ticketId,
        title: `Ticket ${sequence}`,
        ...(sequence === 55 ? { reason: "P1; leaf at depth 2" } : {}),
        sessionKey,
        schedulerToken: "automation:factory:scheduler",
      });
    }
    await service.confirmLaunch({
      id: "openclaw-factory:ob-55:session:55",
      workspaceId: "openclaw-factory",
      ticketId: "ob-55",
      title: "Ticket 55 duplicate",
      reason: "must not replace",
      sessionKey: "session:55",
      schedulerToken: "automation:factory:scheduler",
    });
    const status = service.status();
    expect(status.launchReceipts).toHaveLength(50);
    expect(status.launchReceipts?.[0]?.sequence).toBe(6);
    expect(status.launchReceiptCursor).toBe(55);
    expect(status.launchReceipts?.at(-1)).toMatchObject({ ticketId: "ob-55", reason: "P1; leaf at depth 2" });

    await expect(service.confirmLaunch({
      id: "openclaw-factory:ob-55:session:55",
      workspaceId: "openclaw-factory",
      ticketId: "ob-55",
      title: "Wrong link",
      sessionKey: "session:55",
      schedulerToken: "wrong:scheduler",
    })).resolves.toBeTruthy(); // Stable identity is idempotent even if repeated metadata differs.
    await expect(service.confirmLaunch({
      id: "openclaw-factory:ob-new:session:new",
      workspaceId: "openclaw-factory",
      ticketId: "ob-new",
      title: "Not linked",
      sessionKey: "session:new",
      schedulerToken: "automation:factory:scheduler",
    })).rejects.toThrow(/link is unavailable/);
    expect(store.value).toMatchObject({ launchReceipts: expect.any(Array) });
  });

  it("does not acknowledge or retain a receipt when durable persistence fails", async () => {
    const store = memoryStore();
    store.write = async () => { throw new Error("store unavailable"); };
    const service = createFactorySchedulerService(deps({
      store,
      readLinks: async () => new Map([["openclaw-factory\u0000ob-1", {
        key: "session:1",
        link: {
          schemaVersion: 1 as const,
          workspaceId: "openclaw-factory",
          ticketId: "ob-1",
          launchSource: "scheduler" as const,
          schedulerToken: "automation:factory:scheduler",
          startedAt: "2026-11-25T09:00:00.000Z",
        },
      }]]) as SessionLinkIndex,
    }));
    await expect(service.confirmLaunch({
      id: "openclaw-factory:ob-1:session:1",
      workspaceId: "openclaw-factory",
      ticketId: "ob-1",
      title: "One",
      sessionKey: "session:1",
      schedulerToken: "automation:factory:scheduler",
    })).rejects.toThrow("store unavailable");
    expect(service.status().launchReceipts).toBeUndefined();
  });

  it("captures scope at Play, keeps it on pause and refuses to follow navigation", async () => {
    const store = memoryStore();
    const service = createFactorySchedulerService(deps({ store }));
    await service.start({ workspaceId: "openclaw-factory", boardFilter: "alpha" });
    expect(service.status().boardFilter).toBe("alpha");
    expect(service.status().allBoards).toBe(false);
    await service.pause();
    expect(service.status().boardFilter).toBe("alpha");
    expect(store.value).toMatchObject({
      intent: { state: "paused", boardFilter: "alpha", workspaceId: "openclaw-factory" },
    });
  });

  it("waits on an empty queue and picks up work that appears later", async () => {
    let cards: PassCard[] = [];
    const request = async (method: string) => {
      if (method === "sessions.list") return { sessions: [] };
      return {};
    };
    const service = createFactorySchedulerService(
      deps({
        readCards: async () => cards,
        runtime: {
          gateway: {
            isAvailable: async () => true,
            request: async (method: string) => {
              await request(method);
              throw new Error(
                'Gateway requests are only available to bundled or trusted official plugins. Plugin "factory" is neither.',
              );
            },
          },
        },
      }),
    );
    await withService(service);
    await service.start({ workspaceId: "openclaw-factory", boardFilter: "" });
    await service.tick();
    expect(service.status().pending).toBe(0);

    cards = [card({ id: "ob-1", agentId: "main" })];
    const next = await service.tick();
    // No launcher on this fake runtime: the service reports what it would
    // launch instead of pretending it did.
    expect(next.state).toBe("blocked");
    expect(next.pending).toBe(1);
    expect(next.launches).toBe(0);
  });

  it("blocks with missing public runtime capabilities and does not claim a ticket", async () => {
    const calls: string[] = [];
    const service = createFactorySchedulerService(
      deps({
        readCards: async () => [card({ id: "ob-1", agentId: "main" })],
        runtime: {
          gateway: {
            isAvailable: async () => true,
            request: async (method: string) => {
              calls.push(method);
              throw new Error(
                'Gateway requests are only available to bundled or trusted official plugins. Plugin "factory" is neither.',
              );
            },
          },
        },
      }),
    );
    await withService(service);
    await service.start({ workspaceId: "openclaw-factory", boardFilter: "" });
    const status = await service.tick();
    expect(status.state).toBe("blocked");
    expect(status.reason).toContain("runtime.subagent.run");
    expect(status.capabilities?.backendLaunch).toBe(false);
    // Only the read-only probe ran: no ticket write, no session create.
    expect(calls.every((method) => method === "sessions.list")).toBe(true);
  });

  it("reports direct-workspace candidates skipped by concurrent planning", async () => {
    const service = createFactorySchedulerService(deps({
      readCards: async () => [card({
        id: "ob-direct",
        agentId: "main",
        repository: undefined,
        worktreeMode: undefined,
      })],
      runtime: {
        gateway: {
          isAvailable: async () => true,
          request: async () => { throw new Error("trusted official plugin required"); },
        },
      },
    }));
    await withService(service);
    await service.start({ workspaceId: "openclaw-factory", boardFilter: "" });
    const status = await service.tick();
    expect(status.state).toBe("blocked");
    expect(status.pending).toBe(0);
    expect(status.skipped).toEqual([{
      id: "ob-direct",
      reason: "repository missing",
    }]);
    expect(status.reason).toContain("repository missing");
  });

  it("keeps direct-workspace planning at capacity one and honors auto inheritance", async () => {
    const direct = card({
      id: "ob-direct",
      agentId: "main",
      repository: undefined,
      worktreeMode: undefined,
    });
    for (const test of [
      { capacity: 1, policy: "off" as const, cards: [direct] },
      { capacity: 2, policy: "auto" as const, cards: [card({
        id: "ob-auto",
        agentId: "main",
        worktreeMode: undefined,
      })] },
    ]) {
      const service = createFactorySchedulerService(deps({
        config: { enabled: true, capacity: test.capacity, pollIntervalMs: 30_000 },
        workspacePolicy: { mode: test.policy },
        readCards: async () => test.cards,
        runtime: {
          gateway: {
            isAvailable: async () => true,
            request: async () => { throw new Error("trusted official plugin required"); },
          },
        },
      }));
      await withService(service);
      await service.start({ workspaceId: "openclaw-factory", boardFilter: "" });
      const status = await service.tick();
      expect(status.pending).toBe(test.policy === "off" ? 0 : 1);
      if (test.policy === "off") {
        expect(status.skipped).toEqual([{
          id: "ob-direct",
          reason: "repository missing",
        }]);
      } else {
        expect(status.skipped).toBeUndefined();
      }
    }
  });

  it("honors explicit none under a required checkout policy", async () => {
    const service = createFactorySchedulerService(deps({
      workspacePolicy: { mode: "required" },
      readCards: async () => [card({ id: "ob-none", agentId: "main", worktreeMode: "none" })],
      runtime: {
        gateway: {
          isAvailable: async () => true,
          request: async () => { throw new Error("trusted official plugin required"); },
        },
      },
    }));
    await withService(service);
    await service.start({ workspaceId: "openclaw-factory", boardFilter: "" });
    const status = await service.tick();
    expect(status.pending).toBe(0);
    expect(status.skipped?.[0]?.reason).toContain("no isolated checkout");
  });

  it("never launches from an unreadable ready set even when the host permits launches", async () => {
    const calls: string[] = [];
    const service = createFactorySchedulerService(deps({
      readCards: async () => [card({ id: "blocked-by-readiness", agentId: "main" })],
      readReadiness: () => ({ readyError: "bd ready timed out" }),
      runtime: { gateway: { isAvailable: async () => true, request: async (method) => {
        calls.push(method);
        return { sessions: [] };
      } } },
    }));
    await withService(service);
    await service.start({ workspaceId: "openclaw-factory", boardFilter: "" });
    const result = await service.tick();
    expect(result.launches).toBe(0);
    expect(result.reason).toContain("readiness unavailable: bd ready timed out");
    expect(calls.every((method) => method === "sessions.list")).toBe(true);
  });

  it("launches once through public runtimes even when Gateway requests are denied", async () => {
    const runs: unknown[] = [];
    const patches: unknown[] = [];
    const writes: unknown[] = [];
    const cards: PassCard[] = [
      card({
        id: "ob-direct",
        title: "Direct",
        agentId: "main",
        repository: undefined,
        worktreeMode: undefined,
      }),
      card({ id: "ob-1", title: "First", agentId: "main" }),
    ];
    const store = memoryStore();
    const service = createFactorySchedulerService(
      deps({
        store,
        readCards: async () => cards,
        group: "Factory work",
        workspaceRoot: () => process.cwd(),
        repository: {
          body: async () => ({ show: { ok: true, value: [], durationMs: 0 } }),
          write: async (_workspaceId, request) => {
            writes.push(request);
            return { ok: true, value: {}, durationMs: 0 };
          },
        },
        runtime: {
          gateway: { request: async () => { throw new Error("trusted official plugin required"); } },
          agent: { session: {
            listSessionEntries: () => [],
            getSessionEntryAsync: async () => undefined,
            prepareSessionEntryPatch: async (input) => { patches.push(input); return {}; },
          } },
          subagent: {
            run: async (input) => { runs.push(input); return { runId: "run:1", sessionKey: input.sessionKey }; },
            waitForRun: async () => ({ status: "running" }),
          },
          worktrees: {
            resolveCheckoutRoot: async () => process.cwd(),
            create: async ({ name }) => ({ id: name, path: process.cwd(), branch: `openclaw/${name}` }),
          },
        } as any,
      }),
    );
    await withService(service);
    await service.start({ workspaceId: "openclaw-factory", boardFilter: "" });
    const first = await service.tick();
    // The pass reports waiting while a launch is attempted; failure details stay
    // in the reason and no successful launch is counted.
    // Launch proceeds entirely through the public runtime adapter.
    expect(first.state).toBe("playing");
    expect(first.launches).toBe(1);
    expect(first.skipped).toContainEqual({
      id: "ob-direct",
      reason: "repository missing",
    });
    expect(runs).toHaveLength(1);
    expect(patches).toHaveLength(1);
    expect(writes[0]).toMatchObject({ kind: "scheduler", token: "scheduler:test:token" });

    const second = await service.tick();
    // The ticket is already tracked: no second session for the same work.
    expect(second.launches).toBe(1);
    expect(runs).toHaveLength(1);
    expect(store.value).toMatchObject({ tracked: [{ id: "ob-1" }] });
  });

  it("resumes a retained open primary without a privileged Gateway self-call", async () => {
    const ticketId = "ob-retained";
    const sessionKey = "agent:main:factory:retained";
    const runs: unknown[] = [];
    const creates: unknown[] = [];
    const gatewayRequests: string[] = [];
    const retainedWorktree = "/tmp/factory-retained-worktree";
    const link: LinkedSession = {
      key: sessionKey,
      sessionId: "sid-retained",
      status: "done",
      hasActiveRun: false,
      lastActivityAt: 1,
      worktreePath: retainedWorktree,
      link: {
        schemaVersion: 1,
        workspaceId: "openclaw-factory",
        ticketId,
        launchSource: "scheduler",
        schedulerToken: "scheduler:old",
        role: "primary",
        startedAt: "2026-11-24T00:00:00.000Z",
      },
    };
    const ticket = card({
      id: ticketId,
      agentId: "main",
      repository: process.cwd(),
      worktree: retainedWorktree,
      worktreeBranch: "openclaw/ob-retained",
      delivery: {
        status: "valid",
        revision: "delivery:retained",
        repositoryId: "repo:retained",
        repositoryRoot: process.cwd(),
        worktreePath: retainedWorktree,
        worktreeBranch: "openclaw/ob-retained",
        primarySession: { sessionKey, agentId: "main" },
        roleSessions: [],
      },
    });
    const service = createFactorySchedulerService(deps({
      readCards: async () => [ticket],
      readLinks: async () => new Map([[linkKey("openclaw-factory", ticketId), link]]),
      workspaceRoot: () => process.cwd(),
      repository: {
        body: async () => ({ show: { ok: true, value: [], durationMs: 0 } }),
        write: async () => ({ ok: true, value: {}, durationMs: 0 }),
      },
      runtime: {
        gateway: {
          request: async (method: string) => {
            gatewayRequests.push(method);
            throw new Error("trusted official plugin required");
          },
        },
        agent: { session: {
          listSessionEntries: () => [{
            sessionKey,
            entry: {
              sessionId: "sid-retained",
              spawnedCwd: retainedWorktree,
              worktree: { repoRoot: process.cwd(), branch: "openclaw/ob-retained" },
              pluginExtensions: { factory: { ticket: link.link } },
            },
          }],
          getSessionEntryAsync: async () => ({
            sessionId: "sid-retained",
            status: "done",
          }),
          prepareSessionEntryPatch: async () => ({}),
        } },
        subagent: {
          run: async (input: unknown) => {
            runs.push(input);
            return { runId: "run:retained", sessionKey };
          },
          waitForRun: async () => ({ status: "completed" }),
        },
        worktrees: {
          resolveCheckoutRoot: async () => process.cwd(),
          create: async (input: unknown) => {
            creates.push(input);
            return { id: "unexpected", path: process.cwd(), branch: "openclaw/unexpected" };
          },
        },
      } as any,
    }));
    await withService(service);
    await service.start({ workspaceId: "openclaw-factory", boardFilter: "" });

    const status = await service.tick();
    expect(status.launches).toBe(1);
    expect(status.admissions).toContainEqual(expect.objectContaining({ id: ticketId, state: "resuming" }));
    expect(runs).toHaveLength(1);
    expect(creates).toHaveLength(0);
    expect(gatewayRequests).not.toContain("factory.viewer.issues.read");
    expect(gatewayRequests).not.toContain("factory.viewer.snapshot.read");
  });

  it("dispatches a pending agent review once and persists its phase receipt", async () => {
    const calls: string[] = [];
    const deliveryCard = card({
      id: "ob-review",
      title: "Review delivery",
      status: "in_review",
      agentId: "main",
      delivery: {
        status: "valid",
        revision: "evidence:review",
        repositoryId: "repo-1",
        targetBranch: "main",
        implementationSha: "abcdef1",
        primarySession: { sessionKey: "primary:review", agentId: "main" },
        roleSessions: [],
        review: { status: "pending", reviewerKind: "agent", independent: true, reviewedSha: "abcdef1" },
      },
    });
    const store = memoryStore();
    const service = createFactorySchedulerService(deps({
      store,
      readCards: async () => [deliveryCard],
      readDeliveryPolicy: async () => ({
        status: "initialized",
        revision: "policy:review",
        defaultsApplied: [],
        unknownKeys: [],
        policy: {
          schemaVersion: 1,
          integrationMode: "direct_merge",
          targetBranch: "main",
          review: { required: true, reviewer: "agent", independent: true },
          cleanup: { afterIntegration: "manual" },
          integration: { execution: "linked_session_prompt", trigger: "automatic" },
        },
      }),
      reviewCapability: async () => true,
      readLinks: async () => new Map([["openclaw-factory\u0000ob-review", {
        key: "primary:review",
        link: {
          schemaVersion: 1 as const,
          workspaceId: "openclaw-factory",
          ticketId: "ob-review",
          launchSource: "manual" as const,
          startedAt: "2026-11-23T20:00:00Z",
        },
        hasActiveRun: false,
      }]]),
      runtime: { gateway: { isAvailable: async () => true, request: async (method, params) => {
        calls.push(method);
        if (method === "sessions.list") return { sessions: [] };
        if (method === "sessions.create") {
          expect(params?.label).toContain("review");
          return { sessionKey: "agent:main:review:one" };
        }
        return { ok: true };
      } } },
    }));
    await withService(service);
    await service.start({ workspaceId: "openclaw-factory", boardFilter: "" });
    const status = await service.tick();
    expect(status.delivery?.dispatches).toBe(1);
    expect(calls.filter((method) => method === "chat.send")).toHaveLength(1);
    expect(store.value).toMatchObject({
      deliveryReceipts: [{
        ticketId: "ob-review",
        phase: "review",
        role: "reviewer",
        sessionKey: "agent:main:review:one",
      }],
    });
  });

  it("sends exactly one recovery prompt for missing delivery evidence", async () => {
    const calls: Array<{ method: string; params?: unknown }> = [];
    const ticket = card({
      id: "ob-evidence",
      title: "Record delivery evidence",
      status: "ready_to_integrate",
      agentId: "main",
      delivery: {
        status: "valid",
        revision: "evidence:missing",
        repositoryId: "repo-1",
        targetBranch: "main",
        implementationSha: "abcdef1",
        headSha: "abcdef1",
        primarySession: { sessionKey: "primary:evidence", agentId: "main" },
        roleSessions: [],
      },
    });
    const store = memoryStore();
    let wakeUpEnabled: boolean | undefined = false;
    let clock = Date.parse("2026-11-25T12:00:00Z");
    const service = createFactorySchedulerService(deps({
      store,
      nudgeFor: (workspaceId) => withDashboardWakeUp(
        DEFAULT_NUDGE_POLICY, workspaceId === "openclaw-factory" ? wakeUpEnabled : undefined,
      ),
      now: () => clock,
      readCards: async () => [ticket],
      readDeliveryPolicy: async () => ({
        status: "initialized",
        revision: "policy:evidence",
        defaultsApplied: [],
        unknownKeys: [],
        policy: {
          schemaVersion: 1,
          integrationMode: "direct_merge",
          targetBranch: "main",
          review: { required: false, reviewer: "either", independent: false },
          cleanup: { afterIntegration: "manual" },
          integration: { execution: "linked_session_prompt", trigger: "automatic" },
        },
      }),
      readLinks: async () => new Map([["openclaw-factory\u0000ob-evidence", {
        key: "primary:evidence",
        link: {
          schemaVersion: 1 as const,
          workspaceId: "openclaw-factory",
          ticketId: "ob-evidence",
          launchSource: "manual" as const,
          startedAt: "2026-11-25T08:00:00Z",
        },
        hasActiveRun: false,
        lastActivityAt: Date.parse("2026-11-25T08:00:00Z"),
      }]]),
      runtime: { gateway: { isAvailable: async () => true, request: async (method, params) => {
        calls.push({ method, params });
        if (method === "factory.viewer.delivery.status") return { headSha: "abcdef1" };
        if (method === "sessions.list") return { sessions: [{
          key: "primary:evidence",
          hasActiveRun: false,
          pluginExtensions: [{
            pluginId: "factory",
            namespace: "ticket",
            value: {
              schemaVersion: 1,
              workspaceId: "openclaw-factory",
              ticketId: "ob-evidence",
              launchSource: "manual",
              role: "primary",
              startedAt: "2026-11-25T08:00:00Z",
            },
          }],
        }] };
        return { ok: true };
      } } },
    }));
    await withService(service);
    await service.start({ workspaceId: "openclaw-factory", boardFilter: "" });
    const disabled = await service.tick();
    expect(disabled.recovery).toMatchObject({ sends: 0 });
    expect(disabled.recovery?.plans).toContainEqual(expect.objectContaining({ reason: "recovery nudges are disabled" }));
    wakeUpEnabled = undefined;
    const first = await service.tick();
    const acceptedWrite = store.value as { updatedAt: string };
    expect(first.recovery).toMatchObject({ sends: 1 });
    // The accepted send is durable: the write carries no rejected value and
    // its timestamp matches the pass that recorded it.
    expect(first.persistError).toBeUndefined();
    expect(acceptedWrite.updatedAt).toBe(new Date(clock).toISOString());
    expect(store.value).toMatchObject({
      recoveryRecords: [{ ticketId: "ob-evidence", phase: "evidence", episode: "evidence@abcdef1" }],
    });
    clock += 60_000;
    const second = await service.tick();
    const sends = calls.filter((entry) => entry.method === "sessions.send" || entry.method === "chat.send");
    expect(second.recovery).toMatchObject({ sends: 0 });
    expect(second.persistError).toBeUndefined();
    expect((store.value as { updatedAt: string }).updatedAt).toBe(new Date(clock).toISOString());
    expect(sends).toHaveLength(1);
    expect(JSON.stringify(sends[0]?.params)).toContain("PROGRESS: CHECK:");
  });

  it("leaves an idle open ticket to scheduler admission instead of recovery", async () => {
    const token = "scheduler:test:token";
    const ticket = card({
      id: "ob-open-idle",
      title: "Continue accepted open dispatch",
      status: "open",
      agentId: "main",
      revision: "ticket:open:1",
      schedulerToken: token,
    });
    const sessionKey = "agent:main:factory:open-idle";
    const startedAt = Date.parse("2026-11-25T08:00:00Z");
    const store = memoryStore({
      ...trackedState([]),
      launchReceipts: [{
        id: `openclaw-factory:${ticket.id}:${sessionKey}`,
        sequence: 1,
        workspaceId: "openclaw-factory",
        ticketId: ticket.id,
        title: ticket.title,
        sessionKey,
        schedulerToken: token,
        acceptedAt: new Date(startedAt).toISOString(),
      }],
    });
    const calls: Array<{ method: string; params?: unknown }> = [];
    const linked = {
      key: sessionKey,
      link: {
        schemaVersion: 1 as const,
        workspaceId: "openclaw-factory",
        ticketId: ticket.id,
        launchSource: "scheduler" as const,
        role: "primary" as const,
        schedulerToken: token,
        schedulerRunId: "run:open-idle",
        startedAt: new Date(startedAt).toISOString(),
      },
      hasActiveRun: false,
      status: "completed",
      lastActivityAt: startedAt,
    };
    const comments: string[] = [];
    const service = createFactorySchedulerService(deps({
      store,
      now: () => Date.parse("2026-11-25T12:00:00Z"),
      readCards: async () => [ticket],
      readLinks: async () => new Map([[linkKey("openclaw-factory", ticket.id), linked]]),
      readDeliveryPolicy: async () => automaticIntegrationPolicy(),
      repository: {
        body: vi.fn(),
        write: async (_workspaceId, input) => {
          if (input.kind === "comment") comments.push(input.text);
          return { ok: true, value: undefined };
        },
      },
      runtime: { gateway: { isAvailable: async () => true, request: async (method, params) => {
        calls.push({ method, params });
        if (method === "sessions.list") return { sessions: [{
          key: sessionKey,
          hasActiveRun: false,
          status: "completed",
          pluginExtensions: [{
            pluginId: "factory",
            namespace: "ticket",
            value: linked.link,
          }],
        }] };
        return { ok: true };
      } } },
    }));
    await withService(service);

    const first = await service.tick();
    const second = await service.tick();
    const sends = calls.filter((entry) => entry.method === "sessions.send" || entry.method === "chat.send");
    expect(first.recovery).toMatchObject({ sends: 0, escalations: 0 });
    expect(second.recovery).toMatchObject({ sends: 0 });
    expect(sends).toHaveLength(0);
    expect(calls.some((entry) => entry.method === "factory.write.issue.scheduler")).toBe(false);
    expect(comments).toHaveLength(0);
  });

  it("does not turn an audit-only revision into a second open recovery episode", async () => {
    const token = "scheduler:test:token";
    const ticket = card({ id: "ob-open-revised", status: "open", agentId: "main", revision: "ticket:1" });
    const sessionKey = "agent:main:factory:open-revised";
    const startedAt = Date.parse("2026-11-25T08:00:00Z");
    const calls: Array<{ method: string; params?: unknown }> = [];
    let reads = 0;
    const service = createFactorySchedulerService(deps({
      store: memoryStore({
        ...trackedState([]),
        launchReceipts: [{
          id: `openclaw-factory:${ticket.id}:${sessionKey}`,
          sequence: 1,
          workspaceId: "openclaw-factory",
          ticketId: ticket.id,
          title: ticket.title,
          sessionKey,
          schedulerToken: token,
          acceptedAt: new Date(startedAt).toISOString(),
        }],
      }),
      now: () => Date.parse("2026-11-25T12:00:00Z"),
      readCards: async () => [{ ...ticket, ...(++reads > 1 ? { revision: "ticket:2" } : {}) }],
      readLinks: async () => new Map([[linkKey("openclaw-factory", ticket.id), {
        key: sessionKey,
        link: {
          schemaVersion: 1 as const,
          workspaceId: "openclaw-factory",
          ticketId: ticket.id,
          launchSource: "scheduler" as const,
          schedulerToken: token,
          startedAt: new Date(startedAt).toISOString(),
        },
        hasActiveRun: false,
        lastActivityAt: startedAt,
      }]]),
      readDeliveryPolicy: async () => automaticIntegrationPolicy(),
      runtime: { gateway: { isAvailable: async () => true, request: async (method, params) => {
        calls.push({ method, params });
        if (method === "sessions.list") return { sessions: [{
          key: sessionKey,
          sessionId: "open-revised:1",
          hasActiveRun: false,
          pluginExtensions: [{
            pluginId: "factory",
            namespace: "ticket",
            value: {
              schemaVersion: 1,
              workspaceId: "openclaw-factory",
              ticketId: ticket.id,
              launchSource: "scheduler",
              schedulerToken: token,
              startedAt: new Date(startedAt).toISOString(),
            },
          }],
        }] };
        return { ok: true };
      } } },
    }));
    await withService(service);

    const status = await service.tick();
    expect(status.recovery).toMatchObject({ sends: 0 });
    expect(calls.filter((entry) => entry.method === "sessions.send" || entry.method === "chat.send")).toHaveLength(0);
  });

  it("does not replay uncertain open sends through the recovery subsystem", async () => {
    const token = "scheduler:test:token";
    const ticket = card({ id: "ob-open-uncertain", status: "open", agentId: "main", revision: "ticket:1" });
    const sessionKey = "agent:main:factory:open-uncertain";
    const startedAt = Date.parse("2026-11-25T08:00:00Z");
    const store = memoryStore({
      ...trackedState([]),
      launchReceipts: [{
        id: `openclaw-factory:${ticket.id}:${sessionKey}`,
        sequence: 1,
        workspaceId: "openclaw-factory",
        ticketId: ticket.id,
        title: ticket.title,
        sessionKey,
        schedulerToken: token,
        acceptedAt: new Date(startedAt).toISOString(),
      }],
    });
    const sentKeys: string[] = [];
    const comments: string[] = [];
    let clock = Date.parse("2026-11-25T12:00:00Z");
    const linked = {
      key: sessionKey,
      link: {
        schemaVersion: 1 as const,
        workspaceId: "openclaw-factory",
        ticketId: ticket.id,
        launchSource: "scheduler" as const,
        schedulerToken: token,
        startedAt: new Date(startedAt).toISOString(),
      },
      hasActiveRun: false,
      lastActivityAt: startedAt,
    };
    const service = createFactorySchedulerService(deps({
      store,
      now: () => clock,
      readCards: async () => [ticket],
      readLinks: async () => new Map([[linkKey("openclaw-factory", ticket.id), linked]]),
      readDeliveryPolicy: async () => automaticIntegrationPolicy(),
      repository: {
        body: vi.fn(),
        write: async (_workspaceId, input) => {
          if (input.kind === "comment") comments.push(input.text);
          return { ok: true, value: undefined };
        },
      },
      runtime: { gateway: { isAvailable: async () => true, request: async (method, params) => {
        if (method === "sessions.list") return { sessions: [{
          key: sessionKey,
          hasActiveRun: false,
          pluginExtensions: [{ pluginId: "factory", namespace: "ticket", value: linked.link }],
        }] };
        if (method === "sessions.send") {
          sentKeys.push(String((params as { idempotencyKey: string }).idempotencyKey));
          if (sentKeys.length === 1) throw new Error("uncertain transport failure");
          return { ok: true };
        }
        return { ok: true };
      } } },
    }));
    await withService(service);
    const failed = await service.tick();
    expect(failed.recovery).toMatchObject({ sends: 0 });
    expect(comments).toHaveLength(0);

    clock += 31 * 60_000;
    const retried = await service.tick();
    expect(retried.recovery).toMatchObject({ sends: 0 });
    expect(sentKeys).toHaveLength(0);
    expect(comments).toHaveLength(0);
  });

  it("restores an archived linked session once and prompts it without changing ticket status", async () => {
    const calls: Array<{ method: string; params?: unknown }> = [];
    const store = memoryStore();
    const ticket = card({
      id: "ob-archived",
      title: "Restore archived session",
      status: "in_progress",
      agentId: "main",
    });
    let archived = true;
    const linkRow = () => ({
      key: "primary:archived",
      sessionId: "sid-archived",
      archived,
      hasActiveRun: false,
      link: {
        schemaVersion: 1 as const,
        workspaceId: "openclaw-factory",
        ticketId: "ob-archived",
        launchSource: "manual" as const,
        role: "primary" as const,
        startedAt: "2026-11-25T08:00:00Z",
      },
      lastActivityAt: Date.parse("2026-11-25T08:00:00Z"),
    });
    const service = createFactorySchedulerService(deps({
      store,
      now: () => Date.parse("2026-11-25T12:00:00Z"),
      readCards: async () => [ticket],
      readDeliveryPolicy: async () => automaticIntegrationPolicy(),
      readLinks: async () => new Map([["openclaw-factory\u0000ob-archived", linkRow()]]),
      runtime: { gateway: { isAvailable: async () => true, request: async (method, params) => {
        calls.push({ method, params });
        if (method === "sessions.patch") {
          archived = false;
          return { ok: true };
        }
        if (method === "sessions.list") return { sessions: [{
          key: "primary:archived",
          sessionId: "sid-archived",
          archived,
          hasActiveRun: false,
          pluginExtensions: [{
            pluginId: "factory", namespace: "ticket",
            value: {
              schemaVersion: 1, workspaceId: "openclaw-factory", ticketId: "ob-archived",
              launchSource: "manual", role: "primary", startedAt: "2026-11-25T08:00:00Z",
            },
          }],
        }] };
        return { ok: true };
      } } },
    }));
    await withService(service);
    await service.start({ workspaceId: "openclaw-factory", boardFilter: "" });
    const first = await service.tick();
    const second = await service.tick();
    const patches = calls.filter((entry) => entry.method === "sessions.patch");
    const sends = calls.filter((entry) => entry.method === "sessions.send" || entry.method === "chat.send");
    expect(first.recovery).toMatchObject({ sends: 1, escalations: 0 });
    expect(second.recovery).toMatchObject({ sends: 0 });
    expect(patches).toHaveLength(1);
    expect(patches[0]?.params).toMatchObject({
      key: "primary:archived",
      expectedSessionId: "sid-archived",
      archived: false,
    });
    expect(sends).toHaveLength(1);
    expect(JSON.stringify(sends[0]?.params)).toContain("PROGRESS: CHECK:");
    expect(calls.some((entry) => entry.method === "factory.write.issue.status")).toBe(false);
    expect(store.value).toMatchObject({
      recoveryRecords: [{
        ticketId: "ob-archived",
        phase: "evidence",
        accepted: [{ id: expect.stringContaining("accepted:") }],
      }],
    });
  });

  it("guard-blocks exhausted in-progress recovery and releases the slot on authoritative departure", async () => {
    let clock = Date.parse("2026-11-25T12:00:00Z");
    const calls: Array<{ method: string; params?: unknown }> = [];
    let ticket = card({
      id: "ob-exhausted",
      title: "Exhausted implementation",
      status: "in_progress",
      agentId: "main",
      delivery: {
        status: "valid",
        revision: "delivery:exhausted",
        repositoryId: "repo",
        targetBranch: "main",
        check: { sha: "abcdef1", result: "OK", text: "verified" },
        implementationSha: "abcdef1",
        headSha: "abcdef1",
      },
    });
    const store = memoryStore(trackedState([{ id: ticket.id, status: "in_progress" }]));
    const link: LinkedSession = {
      key: "primary:exhausted",
      hasActiveRun: false,
      lastActivityAt: Date.parse("2026-11-25T08:00:00Z"),
      link: {
        schemaVersion: 1,
        workspaceId: "openclaw-factory",
        ticketId: ticket.id,
        launchSource: "manual",
        role: "primary",
        startedAt: "2026-11-25T08:00:00Z",
      },
    };
    const service = createFactorySchedulerService(deps({
      config: {
        enabled: true,
        capacity: 1,
        pollIntervalMs: 30_000,
        nudge: { ...DEFAULT_NUDGE_POLICY, maxPerTicket: 1 },
        recovery: { autoBlockOnExhaustion: true },
      },
      store,
      now: () => clock,
      readCards: async () => [ticket],
      readLinks: async () => new Map([[linkKey("openclaw-factory", ticket.id, "primary"), link]]),
      readDeliveryPolicy: async () => automaticIntegrationPolicy(),
      runtime: { gateway: { isAvailable: async () => true, request: async (method, params) => {
        calls.push({ method, params });
        if (method === "factory.write.issue.status") {
          ticket = { ...ticket, status: "blocked" };
          return { ok: true };
        }
        if (method === "sessions.list") return { sessions: [{
          key: link.key,
          hasActiveRun: false,
          pluginExtensions: [{
            pluginId: "factory",
            namespace: "ticket",
            value: link.link,
          }],
        }] };
        return { ok: true };
      } } },
    }));
    await withService(service);
    await service.start({ workspaceId: "openclaw-factory", boardFilter: "" });
    const prompted = await service.tick();
    expect(prompted.recovery).toMatchObject({ sends: 1, escalations: 0 });
    clock += 31 * 60_000;
    const escalated = await service.tick();
    expect(escalated.recovery).toMatchObject({ sends: 0, escalations: 1 });
    expect(calls.find((entry) => entry.method === "factory.write.issue.status")?.params)
      .toMatchObject({ status: "blocked", expectedStatus: "in_progress" });
    expect(store.value).toMatchObject({
      recoveryRecords: [{
        ticketId: ticket.id,
        escalationReason: expect.stringContaining("exhausted"),
        escalatedStatus: "blocked",
      }],
    });
    const released = await service.tick();
    expect(released.availableSlots).toBe(1);
    expect(released.recovery?.summaries).toEqual([expect.objectContaining({
      ticketId: ticket.id, state: "exhausted", attempts: 1, limit: 1,
    })]);
  });

  it("escalates without retrying when the archived session cannot be restored", async () => {
    const calls: Array<{ method: string; params?: unknown }> = [];
    const store = memoryStore();
    const ticket = card({
      id: "ob-archived-fail",
      title: "Restore archived session",
      status: "in_progress",
      agentId: "main",
    });
    const service = createFactorySchedulerService(deps({
      store,
      now: () => Date.parse("2026-11-25T12:00:00Z"),
      readCards: async () => [ticket],
      readDeliveryPolicy: async () => automaticIntegrationPolicy(),
      readLinks: async () => new Map([["openclaw-factory\u0000ob-archived-fail", {
        key: "primary:archived-fail",
        sessionId: "sid-archived-fail",
        archived: true,
        hasActiveRun: false,
        link: {
          schemaVersion: 1 as const,
          workspaceId: "openclaw-factory",
          ticketId: "ob-archived-fail",
          launchSource: "manual" as const,
          role: "primary" as const,
          startedAt: "2026-11-25T08:00:00Z",
        },
        lastActivityAt: Date.parse("2026-11-25T08:00:00Z"),
      }]]),
      runtime: { gateway: { isAvailable: async () => true, request: async (method, params) => {
        calls.push({ method, params });
        if (method === "sessions.patch") throw new Error("restore refused by host");
        if (method === "sessions.list") return { sessions: [{
          key: "primary:archived-fail",
          sessionId: "sid-archived-fail",
          archived: true,
          hasActiveRun: false,
          pluginExtensions: [{
            pluginId: "factory", namespace: "ticket",
            value: {
              schemaVersion: 1, workspaceId: "openclaw-factory", ticketId: "ob-archived-fail",
              launchSource: "manual", role: "primary", startedAt: "2026-11-25T08:00:00Z",
            },
          }],
        }] };
        return { ok: true };
      } } },
    }));
    await withService(service);
    await service.start({ workspaceId: "openclaw-factory", boardFilter: "" });
    const first = await service.tick();
    const second = await service.tick();
    const patches = calls.filter((entry) => entry.method === "sessions.patch");
    const sends = calls.filter((entry) => entry.method === "sessions.send" || entry.method === "chat.send");
    expect(first.recovery).toMatchObject({ sends: 0, escalations: 1 });
    expect(first.recovery?.plans).toContainEqual(expect.objectContaining({
      reason: expect.stringContaining("restore failed"),
    }));
    expect(second.recovery).toMatchObject({ sends: 0, escalations: 0 });
    expect(patches).toHaveLength(1);
    expect(sends).toHaveLength(0);
    expect(calls.some((entry) => entry.method === "factory.write.issue.status")).toBe(false);
    expect(store.value).toMatchObject({
      recoveryRecords: [{ ticketId: "ob-archived-fail", escalatedAt: expect.any(String) }],
    });
  });

  it("sends exactly one prompt for an answered blocked-question episode", async () => {
    const calls: Array<{ method: string; params?: unknown }> = [];
    const ticket = card({
      id: "ob-blocked",
      title: "Resume answered blocker",
      status: "blocked",
      agentId: "main",
      delivery: {
        status: "valid",
        revision: "evidence:blocked",
        targetBranch: "main",
        implementationSha: "abcdef1",
        primarySession: { sessionKey: "primary:blocked", agentId: "main" },
        roleSessions: [],
      },
    });
    const service = createFactorySchedulerService(deps({
      now: () => Date.parse("2026-11-25T12:00:00Z"),
      readCards: async () => [ticket],
      readDeliveryPolicy: async () => ({
        status: "initialized",
        revision: "policy:blocked",
        defaultsApplied: [],
        unknownKeys: [],
        policy: {
          schemaVersion: 1,
          integrationMode: "direct_merge",
          targetBranch: "main",
          review: { required: false, reviewer: "either", independent: false },
          cleanup: { afterIntegration: "manual" },
          integration: { execution: "linked_session_prompt", trigger: "automatic" },
        },
      }),
      readLinks: async () => new Map([["openclaw-factory\u0000ob-blocked", {
        key: "primary:blocked",
        link: {
          schemaVersion: 1 as const,
          workspaceId: "openclaw-factory",
          ticketId: "ob-blocked",
          launchSource: "manual" as const,
          role: "primary" as const,
          startedAt: "2026-11-25T07:00:00Z",
        },
        hasActiveRun: false,
        lastActivityAt: Date.parse("2026-11-25T08:00:00Z"),
      }]]),
      repository: {
        body: vi.fn(),
        write: vi.fn(),
        comments: vi.fn(async () => ({
          ok: true,
          value: [
            { id: "question", text: "PROGRESS: BLOCKED: QUESTION: Which environment?", created_at: "2026-11-25T07:30:00Z" },
            { id: "answer", text: "PROGRESS: BLOCKED: ANSWER: 1: Use staging", created_at: "2026-11-25T08:00:00Z" },
          ],
          durationMs: 1,
        })),
      },
      runtime: { gateway: { isAvailable: async () => true, request: async (method, params) => {
        calls.push({ method, params });
        if (method === "sessions.list") return { sessions: [{
          key: "primary:blocked",
          hasActiveRun: false,
          pluginExtensions: [{
            pluginId: "factory", namespace: "ticket",
            value: {
              schemaVersion: 1, workspaceId: "openclaw-factory", ticketId: "ob-blocked",
              launchSource: "manual", role: "primary", startedAt: "2026-11-25T07:00:00Z",
            },
          }],
        }] };
        return { ok: true };
      } } },
    }));
    await withService(service);
    await service.start({ workspaceId: "openclaw-factory", boardFilter: "" });
    expect((await service.tick()).recovery).toMatchObject({ sends: 1 });
    expect((await service.tick()).recovery).toMatchObject({ sends: 0 });
    const sends = calls.filter((entry) => entry.method === "sessions.send" || entry.method === "chat.send");
    expect(sends).toHaveLength(1);
    expect(JSON.stringify(sends[0]?.params)).toContain("Wake-up check for ticket ob-blocked");
  });

  it("does not reprovision an ahead managed worktree for blocked-answer recovery", async () => {
    const root = await mkdtemp(join(tmpdir(), "factory-blocked-answer-"));
    const worktree = join(root, "retained");
    try {
      execFileSync("git", ["init", "-q", "-b", "main"], { cwd: root });
      execFileSync("git", ["config", "user.name", "Fixture"], { cwd: root });
      execFileSync("git", ["config", "user.email", "fixture@example.invalid"], { cwd: root });
      await writeFile(join(root, "README.md"), "base\n");
      execFileSync("git", ["add", "README.md"], { cwd: root });
      execFileSync("git", ["commit", "-qm", "base"], { cwd: root });
      execFileSync("git", ["worktree", "add", "-q", "-b", "openclaw/ob-managed", worktree, "main"], { cwd: root });
      await writeFile(join(worktree, "implementation.txt"), "retained\n");
      execFileSync("git", ["add", "implementation.txt"], { cwd: worktree });
      execFileSync("git", ["commit", "-qm", "retained implementation"], { cwd: worktree });

      const calls: Array<{ method: string; params?: unknown }> = [];
      const ticket = card({
        id: "ob-managed",
        title: "Retained managed checkout",
        status: "blocked",
        agentId: "main",
        repository: root,
        worktree,
        worktreeBranch: "openclaw/ob-managed",
        delivery: {
          status: "valid",
          revision: "evidence:managed",
          worktreePath: worktree,
          primarySession: { sessionKey: "agent:main:factory:managed", agentId: "main" },
          roleSessions: [],
        },
      });
      const service = createFactorySchedulerService(deps({
        now: () => Date.parse("2026-11-25T12:00:00Z"),
        readCards: async () => [ticket],
        readDeliveryPolicy: async () => automaticIntegrationPolicy(),
        readLinks: async () => new Map([["openclaw-factory\u0000ob-managed", {
          key: "agent:main:factory:managed",
          link: {
            schemaVersion: 1 as const,
            workspaceId: "openclaw-factory",
            ticketId: "ob-managed",
            launchSource: "manual" as const,
            role: "primary" as const,
            startedAt: "2026-11-25T07:00:00Z",
          },
          hasActiveRun: false,
          lastActivityAt: Date.parse("2026-11-25T08:00:00Z"),
        }]]),
        workspaceRoot: () => root,
        workspacePolicy: { mode: "required", baseRef: "main" },
        repository: {
          body: vi.fn(),
          write: vi.fn(),
          comments: vi.fn(async () => ({
            ok: true,
            value: [
              { id: "question", text: "PROGRESS: BLOCKED: QUESTION: Continue?", created_at: "2026-11-25T07:30:00Z" },
              { id: "answer", text: "PROGRESS: BLOCKED: ANSWER: 1: Yes", created_at: "2026-11-25T08:00:00Z" },
            ],
            durationMs: 1,
          })),
        },
        runtime: { gateway: { isAvailable: async () => true, request: async (method, params) => {
          calls.push({ method, params });
          if (method === "sessions.list") return { sessions: [{
            key: "agent:main:factory:managed",
            hasActiveRun: false,
            pluginExtensions: [{
              pluginId: "factory", namespace: "ticket", value: {
                schemaVersion: 1, workspaceId: "openclaw-factory", ticketId: "ob-managed",
                launchSource: "manual", role: "primary", startedAt: "2026-11-25T07:00:00Z",
              },
            }],
          }] };
          return { ok: true };
        } } },
      }));
      await withService(service);
      await service.start({ workspaceId: "openclaw-factory", boardFilter: "" });
      expect((await service.tick()).recovery).toMatchObject({ sends: 1 });
      const sends = calls.filter((entry) => entry.method === "sessions.send" || entry.method === "chat.send");
      expect(sends).toHaveLength(1);
      expect(execFileSync("git", ["branch", "--show-current"], { cwd: worktree, encoding: "utf8" }).trim())
        .toBe("openclaw/ob-managed");
      expect(execFileSync("git", ["rev-list", "--count", "main..HEAD"], { cwd: worktree, encoding: "utf8" }).trim())
        .toBe("1");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("creates, links and prompts exactly one session for an in-progress ticket with no link", async () => {
    const calls: Array<{ method: string; params?: Record<string, unknown> }> = [];
    const store = memoryStore();
    const ticket = card({
      id: "ob-missing",
      title: "Create its session",
      status: "in_progress",
      agentId: "main",
      worktreeMode: undefined,
      repository: "/srv/project",
    });
    const linkIndex = { value: new Map<string, LinkedSession>() };
    let created = 0;
    const service = createFactorySchedulerService(deps({
      store,
      now: () => Date.parse("2026-11-30T12:00:00Z"),
      readCards: async () => [ticket],
      readDeliveryStatus: async () => ({ headSha: "abcdef1" }),
      readDeliveryPolicy: async () => ({
        status: "initialized",
        revision: "policy:missing",
        defaultsApplied: [],
        unknownKeys: [],
        policy: {
          schemaVersion: 1,
          integrationMode: "direct_merge",
          targetBranch: "main",
          review: { required: false, reviewer: "either", independent: false },
          cleanup: { afterIntegration: "manual" },
          integration: { execution: "linked_session_prompt", trigger: "automatic" },
        },
      }),
      readLinks: async () => new Map(linkIndex.value),
      workspacePolicy: { mode: "off" },
      workspaceRoot: () => "/srv/project",
      repository: {
        body: async () => ({ show: { ok: true, value: [], durationMs: 0 } }),
        write: async () => ({ ok: true, value: {}, durationMs: 0 }),
      },
      runtime: { gateway: { isAvailable: async () => true, request: async (method, params) => {
        calls.push({ method, params: params as Record<string, unknown> | undefined });
        if (method === "sessions.list") {
          return {
            sessions: [...linkIndex.value.values()].map((row) => ({
              key: row.key,
              hasActiveRun: false,
              pluginExtensions: [{
                pluginId: "factory",
                namespace: "ticket",
                value: row.link,
              }],
            })),
          };
        }
        if (method === "sessions.create") {
          created += 1;
          return { sessionKey: "agent:main:factory:ob-missing" };
        }
        if (method === "sessions.pluginPatch") {
          const key = params?.key;
          const value = params?.value as LinkedSession["link"] | undefined;
          if (typeof key === "string" && value) {
            linkIndex.value.set(linkKey("openclaw-factory", "ob-missing"), {
              key,
              link: value,
              hasActiveRun: false,
              lastActivityAt: Date.parse("2026-11-30T12:00:00Z"),
            });
          }
          return { ok: true };
        }
        return { ok: true };
      } } },
    }));
    await withService(service);
    await service.start({ workspaceId: "openclaw-factory", boardFilter: "" });

    const first = await service.tick();
    expect(first.recovery).toMatchObject({ sends: 1 });
    expect(created).toBe(1);
    expect(linkIndex.value.size).toBe(1);
    const sends = calls.filter((entry) => entry.method === "sessions.send" || entry.method === "chat.send");
    expect(sends).toHaveLength(1);
    expect(JSON.stringify(sends[0]?.params)).toContain("Recovery for ticket ob-missing");
    expect(store.value).toMatchObject({
      tracked: [{ id: "ob-missing", sessionKey: "agent:main:factory:ob-missing" }],
      launchReceipts: [{ ticketId: "ob-missing", reason: "created the missing ticket session" }],
    });

    const second = await service.tick();
    // The created link is reused: no second session and no second creation.
    expect(created).toBe(1);
    expect(linkIndex.value.size).toBe(1);
    expect(second.recovery?.plans.every((entry) => entry.action !== "create")).toBe(true);
  });

  it("does not create a missing session when scheduler capacity is exhausted", async () => {
    const calls: string[] = [];
    const ticket = card({
      id: "ob-no-capacity",
      title: "Wait for capacity",
      status: "in_progress",
      agentId: "main",
      worktreeMode: undefined,
      repository: "/srv/project",
    });
    const service = createFactorySchedulerService(deps({
      now: () => Date.parse("2026-11-30T12:00:00Z"),
      capacityFor: () => 0,
      readCards: async () => [ticket],
      readDeliveryStatus: async () => ({ headSha: "abcdef1" }),
      readDeliveryPolicy: async () => ({
        status: "initialized",
        revision: "policy:no-capacity",
        defaultsApplied: [],
        unknownKeys: [],
        policy: {
          schemaVersion: 1,
          integrationMode: "direct_merge",
          targetBranch: "main",
          review: { required: false, reviewer: "either", independent: false },
          cleanup: { afterIntegration: "manual" },
          integration: { execution: "linked_session_prompt", trigger: "automatic" },
        },
      }),
      readLinks: async () => new Map(),
      workspacePolicy: { mode: "off" },
      workspaceRoot: () => "/srv/project",
      runtime: { gateway: { isAvailable: async () => true, request: async (method) => {
        calls.push(method);
        if (method === "sessions.list") return { sessions: [] };
        return { ok: true };
      } } },
    }));
    await withService(service);
    await service.start({ workspaceId: "openclaw-factory", boardFilter: "" });
    const status = await service.tick();
    expect(calls).not.toContain("sessions.create");
    expect(status.recovery?.sends).toBe(0);
    expect(status.recovery?.plans).toContainEqual(expect.objectContaining({
      ticketId: "ob-no-capacity",
      reason: "scheduler capacity is exhausted",
    }));
  });

  it("reports an unavailable checkout instead of creating a missing session", async () => {
    const calls: string[] = [];
    const ticket = card({
      id: "ob-no-checkout",
      title: "Needs an isolated checkout",
      status: "in_progress",
      agentId: "main",
      worktreeMode: "managed",
      repository: "/srv/project",
    });
    const service = createFactorySchedulerService(deps({
      now: () => Date.parse("2026-11-30T12:00:00Z"),
      readCards: async () => [ticket],
      readDeliveryStatus: async () => ({ headSha: "abcdef1" }),
      readDeliveryPolicy: async () => ({
        status: "initialized",
        revision: "policy:no-checkout",
        defaultsApplied: [],
        unknownKeys: [],
        policy: {
          schemaVersion: 1,
          integrationMode: "direct_merge",
          targetBranch: "main",
          review: { required: false, reviewer: "either", independent: false },
          cleanup: { afterIntegration: "manual" },
          integration: { execution: "linked_session_prompt", trigger: "automatic" },
        },
      }),
      readLinks: async () => new Map(),
      workspacePolicy: { mode: "required" },
      workspaceRoot: () => "/nonexistent-openclaw-checkout",
      repository: {
        body: async () => ({ show: { ok: true, value: [], durationMs: 0 } }),
        write: async () => ({ ok: true, value: {}, durationMs: 0 }),
      },
      runtime: { gateway: { isAvailable: async () => true, request: async (method) => {
        calls.push(method);
        if (method === "sessions.list") return { sessions: [] };
        return { ok: true };
      } } },
    }));
    await withService(service);
    await service.start({ workspaceId: "openclaw-factory", boardFilter: "" });
    const status = await service.tick();
    expect(calls).not.toContain("sessions.create");
    expect(status.recovery?.plans).toContainEqual(expect.objectContaining({
      ticketId: "ob-no-checkout",
      reason: expect.stringContaining("session creation failed"),
    }));
  });

  it("nudges a blocked ticket once when the delivery read reports a retryable blocker", async () => {
    const calls: Array<{ method: string; params?: unknown }> = [];
    const ticket = card({
      id: "ob-blocked-delivery",
      title: "Repair blocked delivery",
      status: "blocked",
      agentId: "main",
    });
    const service = createFactorySchedulerService(deps({
      now: () => Date.parse("2026-11-25T12:00:00Z"),
      readCards: async () => [ticket],
      readDeliveryPolicy: async () => ({
        status: "initialized",
        revision: "policy:blocked-delivery",
        defaultsApplied: [],
        unknownKeys: [],
        policy: {
          schemaVersion: 1,
          integrationMode: "direct_merge",
          targetBranch: "main",
          review: { required: false, reviewer: "either", independent: false },
          cleanup: { afterIntegration: "manual" },
          integration: { execution: "linked_session_prompt", trigger: "automatic" },
        },
      }),
      readLinks: async () => new Map([["openclaw-factory\u0000ob-blocked-delivery", {
        key: "primary:blocked-delivery",
        link: {
          schemaVersion: 1 as const,
          workspaceId: "openclaw-factory",
          ticketId: "ob-blocked-delivery",
          launchSource: "manual" as const,
          role: "primary" as const,
          startedAt: "2026-11-25T07:00:00Z",
        },
        hasActiveRun: false,
        lastActivityAt: Date.parse("2026-11-25T08:00:00Z"),
      }]]),
      repository: {
        body: vi.fn(),
        write: vi.fn(),
        comments: vi.fn(async () => ({
          ok: true,
          value: [{ id: "question", text: "PROGRESS: BLOCKED: QUESTION: still blocked", created_at: "2026-11-25T08:00:00Z" }],
          durationMs: 1,
        })),
      },
      runtime: { gateway: { isAvailable: async () => true, request: async (method, params) => {
        calls.push({ method, params });
        if (method === "factory.viewer.delivery.status") {
          return {
            headSha: "abcdef1",
            blockers: ["check_stale"],
            readinessRevision: "rev:blocked",
          };
        }
        if (method === "sessions.list") return { sessions: [{
          key: "primary:blocked-delivery",
          hasActiveRun: false,
          pluginExtensions: [{
            pluginId: "factory", namespace: "ticket",
            value: {
              schemaVersion: 1, workspaceId: "openclaw-factory",
              ticketId: "ob-blocked-delivery",
              launchSource: "manual", role: "primary", startedAt: "2026-11-25T07:00:00Z",
            },
          }],
        }] };
        return { ok: true };
      } } },
    }));
    await withService(service);
    await service.start({ workspaceId: "openclaw-factory", boardFilter: "" });
    expect((await service.tick()).recovery).toMatchObject({ sends: 1 });
    expect((await service.tick()).recovery).toMatchObject({ sends: 0 });
    const sends = calls.filter((entry) => entry.method === "sessions.send" || entry.method === "chat.send");
    expect(sends).toHaveLength(1);
    const message = JSON.stringify(sends[0]?.params);
    expect(message).toContain("check_stale");
    expect(message).toContain("Verification request");
    expect(message).toContain("PROGRESS: CHECK:");
  });

  it("does not derive blocked recovery until every question in the newest report is answered", async () => {
    const comments = [
      { id: "questions", text: [
        "PROGRESS: BLOCKED: QUESTION: first question",
        "PROGRESS: BLOCKED: QUESTION: second question",
      ].join("\n"), created_at: "2026-11-25T07:00:00Z" },
      { id: "answer-2", text: "PROGRESS: BLOCKED: ANSWER: 2: second answer", created_at: "2026-11-25T07:30:00Z" },
    ];
    const service = createFactorySchedulerService(deps({
      readCards: async () => [card({ id: "ob-blocked", status: "blocked", agentId: "main" })],
      readDeliveryPolicy: async () => ({
        status: "initialized", revision: "policy:blocked", defaultsApplied: [], unknownKeys: [],
        policy: {
          schemaVersion: 1, integrationMode: "direct_merge", targetBranch: "main",
          review: { required: false, reviewer: "either", independent: false },
          cleanup: { afterIntegration: "manual" },
          integration: { execution: "linked_session_prompt", trigger: "automatic" },
        },
      }),
      repository: {
        body: vi.fn(),
        write: vi.fn(),
        comments: vi.fn(async () => ({ ok: true, value: comments, durationMs: 1 })),
      },
    }));
    await withService(service);
    await service.start({ workspaceId: "openclaw-factory", boardFilter: "" });
    expect((await service.tick()).recovery?.plans[0]).toMatchObject({
      action: "pending",
      reason: "blocked ticket has no retryable delivery blocker",
    });
  });

  it("retries BUSY evidence reads and dispatches a verified quiet integration once", async () => {
    const calls: string[] = [];
    let evidenceReads = 0;
    const deliveryCard = card({
      id: "ob-integrate",
      title: "Integrate delivery",
      status: "ready_to_integrate",
      agentId: "main",
      delivery: {
        status: "valid",
        revision: "evidence:integration",
        repositoryId: "repo-1",
        targetBranch: "main",
        implementationSha: "abcdef1",
        worktreePath: "/worktrees/ob-integrate",
        primarySession: { sessionKey: "primary:integration", agentId: "main" },
        roleSessions: [],
      },
    });
    const store = memoryStore();
    const service = createFactorySchedulerService(deps({
      store,
      readCards: async () => [deliveryCard],
      readDeliveryPolicy: async () => ({
        status: "initialized",
        revision: "policy:integration",
        defaultsApplied: [],
        unknownKeys: [],
        policy: {
          schemaVersion: 1,
          integrationMode: "direct_merge",
          targetBranch: "main",
          review: { required: false, reviewer: "either", independent: false },
          cleanup: { afterIntegration: "manual" },
          integration: { execution: "linked_session_prompt", trigger: "automatic" },
        },
      }),
      readLinks: async () => new Map([["openclaw-factory\u0000ob-integrate", {
        key: "primary:integration",
        link: {
          schemaVersion: 1 as const,
          workspaceId: "openclaw-factory",
          ticketId: "ob-integrate",
          launchSource: "manual" as const,
          startedAt: "2026-11-23T20:00:00Z",
        },
        hasActiveRun: false,
      }], [linkKey("openclaw-factory", "ob-integrate", "integrator"), {
        key: "integrator:integration",
        parentSessionKey: "primary:integration",
        link: {
          schemaVersion: 1 as const,
          workspaceId: "openclaw-factory",
          ticketId: "ob-integrate",
          launchSource: "manual" as const,
          role: "integrator" as const,
          startedAt: "2026-11-23T20:00:00Z",
        },
        hasActiveRun: false,
      }]]),
      runtime: { gateway: { isAvailable: async () => true, request: async (method) => {
        calls.push(method);
        if (method === "factory.viewer.delivery.status") {
          evidenceReads += 1;
          if (evidenceReads <= 2) {
            throw Object.assign(new Error("The board is busy; retrying"), { code: "BUSY" });
          }
          return { headSha: "abcdef1", check: { sha: "abcdef1", result: "OK", text: "tests passed" } };
        }
        if (method === "sessions.list") return {
          sessions: ["primary", "integrator"].map((role) => ({
            key: `${role}:integration`,
            hasActiveRun: false,
            ...(role === "integrator" ? { parentSessionKey: "primary:integration" } : {}),
            pluginExtensions: [{
              pluginId: "factory",
              namespace: "ticket",
              value: {
                schemaVersion: 1,
                workspaceId: "openclaw-factory",
                ticketId: "ob-integrate",
                launchSource: "manual",
                role,
                startedAt: "2026-11-23T20:00:00Z",
              },
            }],
          })),
        };
        return { ok: true };
      } } },
    }));
    await withService(service);
    await service.start({ workspaceId: "openclaw-factory", boardFilter: "" });
    const status = await service.tick();
    expect(status.delivery?.dispatches).toBe(1);
    expect(status.delivery?.plans[0]).toMatchObject({ action: "pending", reason: "phase prompt accepted" });
    expect(evidenceReads).toBeGreaterThanOrEqual(3);
    expect(calls.filter((method) => method === "sessions.send")).toHaveLength(1);
    expect(store.value).toMatchObject({
      deliveryReceipts: [{ ticketId: "ob-integrate", phase: "integration", role: "integrator" }],
    });
  });

  it("launches a dedicated integrator session in the verified worktree", async () => {
    const calls: { method: string; params?: Record<string, unknown> }[] = [];
    const ticket = card({
      id: "ob-integrator",
      title: "Integrate with a dedicated agent",
      status: "ready_to_integrate",
      agentId: "main",
      delivery: {
        status: "valid",
        revision: "evidence:integrator",
        repositoryId: "repo-1",
        targetBranch: "main",
        implementationSha: "abcdef1",
        worktreePath: "/worktrees/ob-integrator",
        primarySession: { sessionKey: "primary:ob-integrator", agentId: "main" },
        roleSessions: [],
      },
    });
    const store = memoryStore();
    const service = createFactorySchedulerService(deps({
      store,
      agentIds: ["main", "integrator"],
      agentAccess: () => ({ filesystem: "write", exec: true }),
      readCards: async () => [ticket],
      readDeliveryPolicy: async () => ({
        status: "initialized",
        revision: "policy:integrator",
        defaultsApplied: [],
        unknownKeys: [],
        policy: {
          schemaVersion: 1,
          integrationMode: "direct_merge",
          targetBranch: "main",
          review: { required: false, reviewer: "either" as const, independent: false },
          cleanup: { afterIntegration: "manual" as const },
          integration: {
            execution: "linked_session_prompt" as const,
            trigger: "automatic" as const,
            handoff: "staged" as const,
            agent: "integrator",
          },
        },
      }),
      readLinks: async () => new Map([[linkKey("openclaw-factory", "ob-integrator"), {
        key: "primary:ob-integrator",
        link: {
          schemaVersion: 1 as const,
          workspaceId: "openclaw-factory",
          ticketId: "ob-integrator",
          launchSource: "manual" as const,
          role: "primary" as const,
          startedAt: "2026-11-23T20:00:00Z",
        },
        hasActiveRun: false,
      }]]),
      runtime: { gateway: { isAvailable: async () => true, request: async (method, params) => {
        calls.push({ method, params: params as Record<string, unknown> });
        if (method === "factory.viewer.delivery.status") {
          return { headSha: "abcdef1", check: { sha: "abcdef1", result: "OK", text: "tests passed" } };
        }
        if (method === "sessions.list") {
          return {
            sessions: [{
              key: "primary:ob-integrator",
              hasActiveRun: false,
              pluginExtensions: [{
                pluginId: "factory",
                namespace: "ticket",
                value: {
                  schemaVersion: 1,
                  workspaceId: "openclaw-factory",
                  ticketId: "ob-integrator",
                  launchSource: "manual",
                  role: "primary",
                  startedAt: "2026-11-23T20:00:00Z",
                },
              }],
            }],
          };
        }
        if (method === "sessions.create") return { sessionKey: "agent:integrator:one" };
        return { ok: true };
      } } },
    }));
    await withService(service);
    await service.start({ workspaceId: "openclaw-factory", boardFilter: "" });
    const status = await service.tick();
    expect(status.delivery?.dispatches).toBe(1);
    const created = calls.find((entry) => entry.method === "sessions.create");
    expect(created?.params).toMatchObject({
      agentId: "integrator",
      cwd: "/worktrees/ob-integrator",
      parentSessionKey: "primary:ob-integrator",
    });
    expect(String(created?.params?.label)).toContain("· integrate");
    const patch = calls.find((entry) => entry.method === "sessions.pluginPatch");
    expect((patch?.params?.value as Record<string, unknown> | undefined)?.role).toBe("integrator");
    expect(store.value).toMatchObject({
      deliveryReceipts: [{
        ticketId: "ob-integrator",
        phase: "integration",
        role: "integrator",
        sessionKey: "agent:integrator:one",
      }],
    });
  });

  it("dispatches one same-repository integration and releases the next after the first closes", async () => {
    const calls: { method: string; params?: Record<string, unknown> }[] = [];
    let pass = 1;
    const service = createFactorySchedulerService(deps({
      readCards: async () => pass === 1
        ? [integrationCard("ob-a", "aaaaaaa"), integrationCard("ob-b", "bbbbbbb")]
        : [
            card({ id: "ob-a", title: "ob-a", status: "closed", agentId: "main" }),
            integrationCard("ob-b", "bbbbbbb"),
          ],
      readLinks: async () => new Map([
        integrationLink("ob-a"), integrationLink("ob-a", "integrator"),
        integrationLink("ob-b"), integrationLink("ob-b", "integrator"),
      ]),
      readDeliveryPolicy: async () => automaticIntegrationPolicy(),
      runtime: { gateway: { isAvailable: async () => true, request: async (method, params) => {
        calls.push({ method, params: params as Record<string, unknown> });
        if (method === "factory.viewer.delivery.status") {
          const issueId = String((params as { issueId?: unknown }).issueId ?? "");
          const sha = issueId === "ob-a" ? "aaaaaaa" : pass === 1 ? "bbbbbbb" : "b2b2b2b";
          return { headSha: sha, check: { sha, result: "OK", text: "tests passed" } };
        }
        if (method === "sessions.list") {
          return { sessions: [
            integrationSessionRow("ob-a"), integrationSessionRow("ob-a", "integrator"),
            integrationSessionRow("ob-b"), integrationSessionRow("ob-b", "integrator"),
          ] };
        }
        return { ok: true };
      } } },
    }));
    await withService(service);
    await service.start({ workspaceId: "openclaw-factory", boardFilter: "" });

    const first = await service.tick();
    expect(first.delivery?.dispatches).toBe(1);
    expect(calls.filter((entry) => entry.method === "sessions.send")).toHaveLength(1);
    expect(first.delivery?.plans.find((plan) => plan.ticketId === "ob-b")).toMatchObject({
      action: "pending",
      reason: "integration for ob-a is already scheduled in this pass for this repository and target",
    });

    pass = 2;
    const second = await service.tick();
    expect(second.delivery?.dispatches).toBe(1);
    const sends = calls.filter((entry) => entry.method === "sessions.send");
    expect(sends).toHaveLength(2);
    expect(sends[1]?.params).toMatchObject({ key: "integrator:ob-b" });
    // The next attempt is built from freshly read evidence, not the first pass.
    expect(second.delivery?.plans.find((plan) => plan.ticketId === "ob-b")?.episode)
      .toBe("ready_to_integrate@policy:serialize@b2b2b2b");
  });

  it("keeps a persisted integration receipt blocking after a scheduler restart", async () => {
    const calls: { method: string; params?: Record<string, unknown> }[] = [];
    const store = memoryStore({
      version: 1,
      token: "scheduler:test:token",
      intent: null,
      tracked: [],
      reservations: [],
      deliveryReceipts: [{
        id: "delivery:openclaw-factory:ob-a:episode:1",
        workspaceId: "openclaw-factory",
        ticketId: "ob-a",
        phase: "integration",
        episode: "ready_to_integrate@policy:serialize@aaaaaaa",
        sessionKey: "integrator:ob-a",
        role: "integrator",
        sentAt: "2026-11-23T20:01:00Z",
      }],
      updatedAt: "2026-11-23T20:02:00Z",
    });
    const service = createFactorySchedulerService(deps({
      store,
      readCards: async () => [integrationCard("ob-a", "aaaaaaa"), integrationCard("ob-b", "bbbbbbb")],
      readLinks: async () => new Map([
        integrationLink("ob-a"), integrationLink("ob-a", "integrator"),
        integrationLink("ob-b"), integrationLink("ob-b", "integrator"),
      ]),
      readDeliveryPolicy: async () => automaticIntegrationPolicy(),
      runtime: { gateway: { isAvailable: async () => true, request: async (method, params) => {
        calls.push({ method, params: params as Record<string, unknown> });
        if (method === "factory.viewer.delivery.status") {
          const issueId = String((params as { issueId?: unknown }).issueId ?? "");
          const sha = issueId === "ob-a" ? "aaaaaaa" : "bbbbbbb";
          return { headSha: sha, check: { sha, result: "OK", text: "tests passed" } };
        }
        if (method === "sessions.list") {
          return { sessions: [
            integrationSessionRow("ob-a"), integrationSessionRow("ob-a", "integrator"),
            integrationSessionRow("ob-b"), integrationSessionRow("ob-b", "integrator"),
          ] };
        }
        return { ok: true };
      } } },
    }));
    await withService(service);
    await service.start({ workspaceId: "openclaw-factory", boardFilter: "" });

    const status = await service.tick();
    expect(status.delivery?.dispatches).toBe(0);
    expect(status.delivery?.plans.find((plan) => plan.ticketId === "ob-a")?.reason)
      .toBe("phase prompt was already accepted for this episode");
    expect(status.delivery?.plans.find((plan) => plan.ticketId === "ob-b")?.reason)
      .toBe("integration for ob-a is still in flight for this repository and target");
    expect(calls.filter((entry) => entry.method === "sessions.send")).toHaveLength(0);
  });

  it("reconciles an already-landed source once, including after restart, and refreshes a moved target", async () => {
    const sent: string[] = [];
    let targetSha = "bbbbbbb";
    let landed = false;
    const store = memoryStore();
    const makeService = () => createFactorySchedulerService(deps({
      store,
      readCards: async () => [integrationCard("ob-a", "aaaaaaa")],
      readLinks: async () => new Map([integrationLink("ob-a"), integrationLink("ob-a", "integrator")]),
      readDeliveryPolicy: async () => automaticIntegrationPolicy(),
      runtime: { gateway: { isAvailable: async () => true, request: async (method, params) => {
        if (method === "factory.viewer.delivery.status") return {
          headSha: "aaaaaaa",
          targetSha,
          check: { sha: "aaaaaaa", result: "OK", text: "tests passed" },
          blockers: landed ? ["nothing_to_integrate"] : [],
        };
        if (method === "sessions.list") return { sessions: [integrationSessionRow("ob-a"), integrationSessionRow("ob-a", "integrator")] };
        if (method === "sessions.send") sent.push(String((params as { message: string }).message));
        return { ok: true };
      } } },
    }));
    const first = makeService();
    await withService(first);
    await first.start({ workspaceId: "openclaw-factory", boardFilter: "" });
    expect((await first.tick()).delivery?.dispatches).toBe(1);
    targetSha = "ccccccc";
    landed = true;
    const restarted = makeService();
    await withService(restarted);
    await restarted.start({ workspaceId: "openclaw-factory", boardFilter: "" });
    const result = await restarted.tick();
    expect(result.delivery?.dispatches).toBe(1);
    expect(result.delivery?.plans[0]?.episode).toBe("ready_to_integrate@policy:serialize@aaaaaaa@ccccccc");
    expect(sent).toHaveLength(2);
    expect(sent[1]).toContain("close-only");
    expect(sent[1]).toContain("Do not merge");
    expect(sent[1]).not.toContain("perform the merge");
    expect((await restarted.tick()).delivery?.dispatches).toBe(0);
    expect(sent).toHaveLength(2);
    expect(store.value?.deliveryReceipts?.at(-1)).toMatchObject({ reconcileOnly: true });
  });

  it("persists the retry limit for failed integration sends across restart", async () => {
    let sends = 0;
    const store = memoryStore();
    const makeService = () => createFactorySchedulerService(deps({
      store,
      readCards: async () => [integrationCard("ob-a", "aaaaaaa")],
      readLinks: async () => new Map([integrationLink("ob-a"), integrationLink("ob-a", "integrator")]),
      readDeliveryPolicy: async () => automaticIntegrationPolicy(),
      runtime: { gateway: { isAvailable: async () => true, request: async (method) => {
        if (method === "factory.viewer.delivery.status") return {
          headSha: "aaaaaaa",
          targetSha: "bbbbbbb",
          check: { sha: "aaaaaaa", result: "OK", text: "tests passed" },
        };
        if (method === "sessions.list") return { sessions: [integrationSessionRow("ob-a"), integrationSessionRow("ob-a", "integrator")] };
        if (method === "sessions.send") {
          sends += 1;
          throw Object.assign(new Error("send rejected"), { code: "SEND_REJECTED" });
        }
        return { ok: true };
      } } },
    }));
    const first = makeService();
    await withService(first);
    await first.start({ workspaceId: "openclaw-factory", boardFilter: "" });
    await first.tick();
    await first.tick();
    expect(sends).toBe(2);
    expect(store.value?.deliveryReceipts).toEqual([
      expect.objectContaining({ failed: true, state: "failed", attempts: 2 }),
    ]);
    const restarted = makeService();
    await withService(restarted);
    await restarted.start({ workspaceId: "openclaw-factory", boardFilter: "" });
    const result = await restarted.tick();
    expect(result.delivery?.plans[0]).toMatchObject({
      action: "pending",
      reason: expect.stringContaining("integration attempt limit reached (2)"),
    });
    expect(sends).toBe(2);
  });

  it("bounds pre-session integration failures without blocking other selection or integration", async () => {
    let creates = 0;
    let integrationSends = 0;
    const store = memoryStore();
    const cards = [
      integrationCard("ob-a", "aaaaaaa", "repo-1"),
      integrationCard("ob-b", "bbbbbbb", "repo-2"),
      card({ id: "ob-next", status: "open", agentId: "main" }),
    ];
    const runtime = launcherRuntime();
    const run = runtime.subagent.run;
    runtime.subagent.run = async (params: { message: string }) => {
      if (params.message.includes("ob-a")) {
        creates += 1;
        throw new Error("The session link could not be verified");
      }
      return run(params);
    };
    runtime.gateway.request = async (method: string, params: Record<string, unknown>) => {
      if (method === "factory.viewer.delivery.status") {
        const issueId = String(params.issueId ?? "");
        const sha = issueId === "ob-a" ? "aaaaaaa" : "bbbbbbb";
        return { headSha: sha, targetSha: "ccccccc", check: { sha, result: "OK", text: "tests passed" } };
      }
      if (method === "sessions.list") {
        return { sessions: [
          integrationSessionRow("ob-a"),
          integrationSessionRow("ob-b"),
          integrationSessionRow("ob-b", "integrator"),
        ] };
      }
      if (method === "sessions.send") {
        integrationSends += 1;
        return { ok: true };
      }
      return { ok: true };
    };
    const makeService = () => createFactorySchedulerService(deps({
      store,
      readCards: async () => cards,
      readLinks: async () => new Map([
        integrationLink("ob-a"),
        integrationLink("ob-b"),
        integrationLink("ob-b", "integrator"),
      ]),
      readDeliveryPolicy: async () => automaticIntegrationPolicy(),
      workspaceRoot: () => process.cwd(),
      repository: {
        body: async () => ({ show: { ok: true, value: [], durationMs: 0 } }),
        write: async () => ({ ok: true, value: {}, durationMs: 0 }),
      } as any,
      runtime,
    }));

    const first = makeService();
    await withService(first);
    await first.start({ workspaceId: "openclaw-factory", boardFilter: "" });
    const firstPass = await first.tick();
    expect(firstPass.state).toBe("playing");
    expect(firstPass.delivery?.dispatches).toBe(1);
    expect(firstPass.pending).toBe(1);
    expect(firstPass.launches).toBe(1);
    expect(integrationSends).toBe(1);
    expect((store.value as PersistedSchedulerState).deliveryReceipts).toEqual(expect.arrayContaining([
      expect.objectContaining({ ticketId: "ob-a", failed: true }),
      expect.objectContaining({ ticketId: "ob-b", sessionKey: "integrator:ob-b" }),
    ]));
    expect((store.value as PersistedSchedulerState).deliveryReceipts
      ?.find((receipt) => receipt.ticketId === "ob-a")?.sessionKey).toBeUndefined();

    const secondPass = await first.tick();
    expect(creates).toBe(2);
    expect(secondPass.state).toBe("playing");
    expect(secondPass.failureBreakdown).toEqual([{
      reason: "ob-a: delivery integration dispatch failed: The session link could not be verified",
      count: 2,
    }]);
    const failed = (store.value as PersistedSchedulerState).deliveryReceipts
      ?.filter((receipt) => receipt.ticketId === "ob-a" && receipt.failed) ?? [];
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({ attempts: 2 });
    expect(failed.every((receipt) => receipt.sessionKey === undefined)).toBe(true);

    const restarted = makeService();
    await withService(restarted);
    await restarted.start({ workspaceId: "openclaw-factory", boardFilter: "" });
    const afterRestart = await restarted.tick();
    expect(afterRestart.state).toBe("playing");
    expect(afterRestart.delivery?.plans.find((plan) => plan.ticketId === "ob-a")).toMatchObject({
      action: "pending",
      reason: expect.stringContaining("integration attempt limit reached (2)"),
    });
    expect(creates).toBe(2);
    expect(integrationSends).toBe(1);
  });

  it("dispatches integrations for different repositories independently", async () => {
    const calls: { method: string; params?: Record<string, unknown> }[] = [];
    const service = createFactorySchedulerService(deps({
      readCards: async () => [
        integrationCard("ob-a", "aaaaaaa", "repo-1"),
        integrationCard("ob-b", "bbbbbbb", "repo-2"),
      ],
      readLinks: async () => new Map([
        integrationLink("ob-a"), integrationLink("ob-a", "integrator"),
        integrationLink("ob-b"), integrationLink("ob-b", "integrator"),
      ]),
      readDeliveryPolicy: async () => automaticIntegrationPolicy(),
      runtime: { gateway: { isAvailable: async () => true, request: async (method, params) => {
        calls.push({ method, params: params as Record<string, unknown> });
        if (method === "factory.viewer.delivery.status") {
          const issueId = String((params as { issueId?: unknown }).issueId ?? "");
          const sha = issueId === "ob-a" ? "aaaaaaa" : "bbbbbbb";
          return { headSha: sha, check: { sha, result: "OK", text: "tests passed" } };
        }
        if (method === "sessions.list") {
          return { sessions: [
            integrationSessionRow("ob-a"), integrationSessionRow("ob-a", "integrator"),
            integrationSessionRow("ob-b"), integrationSessionRow("ob-b", "integrator"),
          ] };
        }
        return { ok: true };
      } } },
    }));
    await withService(service);
    await service.start({ workspaceId: "openclaw-factory", boardFilter: "" });

    const status = await service.tick();
    expect(status.delivery?.dispatches).toBe(2);
    expect(calls.filter((entry) => entry.method === "sessions.send")).toHaveLength(2);
    expect(status.launchReceipts).toEqual(expect.arrayContaining([
      expect.objectContaining({ ticketId: "ob-a", kind: "integration" }),
      expect.objectContaining({ ticketId: "ob-b", kind: "integration" }),
    ]));
  });

  it("gates automatic integration and retains uncertain dispatch through the integrator session", async () => {
    let enabled = false;
    const calls: Array<Record<string, unknown>> = [];
    const store = memoryStore();
    const ticket = card({ id: "ob-auto", status: "ready_to_integrate", agentId: "main", delivery: {
      status: "valid", revision: "evidence:1", targetBranch: "main", implementationSha: "abcdef1",
      worktreePath: "/worktrees/ob-auto",
      primarySession: { sessionKey: "primary:auto", agentId: "main" }, roleSessions: [],
    } });
    const service = createFactorySchedulerService(deps({
      store, readCards: async () => [ticket], readAutoIntegrate: async () => enabled,
      readDeliveryPolicy: async () => ({ status: "initialized", revision: "policy:1", defaultsApplied: [], unknownKeys: [], policy: {
        schemaVersion: 1, integrationMode: "direct_merge", targetBranch: "main",
        review: { required: false, reviewer: "either", independent: false }, cleanup: { afterIntegration: "manual" },
        integration: { execution: "linked_session_prompt", trigger: "automatic" },
      } }),
      readLinks: async () => new Map([["openclaw-factory\u0000ob-auto", { key: "primary:auto", link: {
        schemaVersion: 1 as const, workspaceId: "openclaw-factory", ticketId: "ob-auto", launchSource: "manual" as const,
        startedAt: "2026-11-23T20:00:00Z",
      }, hasActiveRun: false }], [linkKey("openclaw-factory", "ob-auto", "integrator"), {
        key: "integrator:auto", parentSessionKey: "primary:auto", link: {
          schemaVersion: 1 as const, workspaceId: "openclaw-factory", ticketId: "ob-auto",
          launchSource: "manual" as const, role: "integrator" as const, startedAt: "2026-11-23T20:00:00Z",
        }, hasActiveRun: false,
      }]]),
      runtime: { gateway: { isAvailable: async () => true, request: async (method, params) => {
        if (method === "factory.viewer.delivery.status") return { headSha: "abcdef1", check: { sha: "abcdef1", result: "OK", text: "tests" } };
        if (method === "sessions.list") return { sessions: ["primary", "integrator"].map((role) => ({
          key: `${role}:auto`, hasActiveRun: false,
          ...(role === "integrator" ? { parentSessionKey: "primary:auto" } : {}),
          pluginExtensions: [{
            pluginId: "factory", namespace: "ticket", value: {
              schemaVersion: 1, workspaceId: "openclaw-factory", ticketId: "ob-auto",
              launchSource: "manual", role, startedAt: "2026-11-23T20:00:00Z",
            },
          }],
        })) };
        if (method === "sessions.send") {
          calls.push(params ?? {});
          if (calls.length === 1) throw new Error("uncertain");
        }
        return { ok: true };
      } } },
    }));
    await withService(service);
    await service.start({ workspaceId: "openclaw-factory", boardFilter: "" });
    await service.tick();
    expect(calls).toHaveLength(0);
    enabled = true;
    await service.tick();
    await service.tick();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ key: "integrator:auto" });
    expect(store.value).toMatchObject({ deliveryReceipts: [
      expect.objectContaining({ ticketId: "ob-auto", role: "integrator", state: "pending" }),
    ] });
    await service.tick();
    expect(calls).toHaveLength(1);
    enabled = false;
    await service.tick();
    expect(calls).toHaveLength(1);
  });

  it("never falls through to the in-process integration adapter for legacy manual policy", async () => {
    const store = memoryStore();
    const ticket = card({
      id: "ob-local",
      status: "ready_to_integrate",
      agentId: "main",
      delivery: {
        status: "valid",
        revision: "evidence:local",
        targetBranch: "main",
        implementationSha: "local123",
        primarySession: { sessionKey: "primary:local", agentId: "main" },
        roleSessions: [],
      },
    });
    const service = createFactorySchedulerService(deps({
      store,
      readCards: async () => [ticket],
      readAutoIntegrate: async () => true,
      readDeliveryPolicy: async () => ({
        status: "initialized", revision: "policy:local", defaultsApplied: [], unknownKeys: [],
        policy: {
          schemaVersion: 1, integrationMode: "direct_merge", targetBranch: "main",
          review: { required: false, reviewer: "either", independent: false },
          cleanup: { afterIntegration: "manual" },
          integration: { execution: "manual", trigger: "explicit" },
        },
      }),
      readDeliveryStatus: async () => ({
        headSha: "local123",
        check: { sha: "local123", result: "OK", text: "verified" },
      }),
      readLinks: async () => new Map([["openclaw-factory\u0000ob-local", {
        key: "primary:local",
        link: {
          schemaVersion: 1 as const, workspaceId: "openclaw-factory", ticketId: "ob-local",
          launchSource: "manual" as const, startedAt: "2026-11-23T20:00:00Z",
        },
        hasActiveRun: false,
      }]]),
      runtime: launcherRuntime(),
      repository: {
        body: async () => ({ show: { ok: true, value: [], durationMs: 0 } }),
        write: async () => ({ ok: true, value: {}, durationMs: 0 }),
      },
      workspaceRoot: () => process.cwd(),
    }));
    await withService(service);
    await service.start({ workspaceId: "openclaw-factory", boardFilter: "" });

    expect((await service.tick()).delivery?.dispatches).toBe(0);
    expect(store.value).not.toHaveProperty("integrationAttempts");
    expect((await service.tick()).delivery?.dispatches).toBe(0);
  });

  it("applies reconciler transitions with a per-pass cap and episode receipts", async () => {
    const sha = "a".repeat(40);
    const tickets = ["ob-a", "ob-b", "ob-c", "ob-d"].map((id) => card({
      id,
      status: "in_review",
      agentId: "main",
      delivery: { status: "valid", headSha: sha },
    }));
    const applied: string[] = [];
    const activation = { activatedAt: "2020-01-01T00:00:00.000Z" };
    const service = createFactorySchedulerService(deps({
      deliveryReconciler: { mode: "apply", maxTransitionsPerPass: 3 },
      reconcilerConfirmations: {
        readActivation: async () => activation,
        ensureActivation: async () => activation,
        isConfirmed: async () => false,
        confirm: async () => 0,
      },
      readCards: async () => tickets,
      readDeliveryPolicy: async () => ({
        status: "initialized", revision: "policy:reconcile", defaultsApplied: [], unknownKeys: [],
        policy: {
          schemaVersion: 2,
          integrationMode: "direct_merge",
          targetBranch: "main",
          review: { required: true, reviewer: "agent", independent: true, maxRounds: 5 },
          cleanup: { afterIntegration: "manual" },
          integration: { execution: "linked_session_prompt", trigger: "automatic", handoff: "staged", recovery: "agent" },
        },
      }),
      readDeliveryStatus: async (_workspaceId, ticketId) => ({
        headSha: sha,
        agentReview: {
          sha, result: "FAILED", text: "fix it", commentId: `review:${ticketId}`,
          createdAt: "2026-12-09T12:00:00.000Z",
        },
        effectiveReview: {
          sha, result: "FAILED", text: "fix it", commentId: `review:${ticketId}`,
          createdAt: "2026-12-09T12:00:00.000Z",
        },
        reviewRound: 1,
        reviewMaxRounds: 5,
        blockers: ["review_failed"],
        readinessRevision: `readiness:${ticketId}`,
      }),
      applyDeliveryReconciliation: async ({ ticketId, status, expectedHeadSha }) => {
        expect(status).toBe("in_progress");
        expect(expectedHeadSha).toBe(sha);
        const index = tickets.findIndex((entry) => entry.id === ticketId);
        tickets[index] = { ...tickets[index]!, status };
        applied.push(ticketId);
      },
    }));
    await withService(service);
    await service.start({ workspaceId: "openclaw-factory", boardFilter: "" });

    const first = await service.tick();
    expect(applied).toEqual(["ob-a", "ob-b", "ob-c"]);
    expect(first.reconcilerReceipts).toHaveLength(3);
    const second = await service.tick();
    expect(applied).toEqual(["ob-a", "ob-b", "ob-c", "ob-d"]);
    expect(second.reconcilerReceipts).toHaveLength(4);
    await service.tick();
    expect(applied).toHaveLength(4);
  });

  it("does not replay failed writes until the reconciler episode changes", async () => {
    const sha = "b".repeat(40);
    let readinessRevision = "readiness:1";
    let fail: "conflict" | "failed" | undefined = "conflict";
    let attempts = 0;
    const service = createFactorySchedulerService(deps({
      deliveryReconciler: { mode: "apply", maxTransitionsPerPass: 3 },
      reconcilerConfirmations: {
        readActivation: async () => ({ activatedAt: "2020-01-01T00:00:00.000Z" }),
        ensureActivation: async () => ({ activatedAt: "2020-01-01T00:00:00.000Z" }),
        isConfirmed: async () => false,
        confirm: async () => 0,
      },
      readCards: async () => [card({
        id: "ob-reconcile", status: "in_review", agentId: "main",
        delivery: { status: "valid", headSha: sha },
      })],
      readDeliveryPolicy: async () => ({
        status: "initialized", revision: "policy:reconcile", defaultsApplied: [], unknownKeys: [],
        policy: {
          schemaVersion: 2, integrationMode: "direct_merge", targetBranch: "main",
          review: { required: true, reviewer: "human", independent: true, maxRounds: 5 },
          cleanup: { afterIntegration: "manual" },
          integration: { execution: "linked_session_prompt", trigger: "automatic", handoff: "staged", recovery: "agent" },
        },
      }),
      readDeliveryStatus: async () => ({
        headSha: sha,
        humanReview: { sha, result: "FAILED", text: "fix it", commentId: "human:1" },
        effectiveReview: { sha, result: "FAILED", text: "fix it", commentId: "human:1" },
        reviewRound: 1, reviewMaxRounds: 5, blockers: ["review_failed"], readinessRevision,
      }),
      applyDeliveryReconciliation: async () => {
        attempts += 1;
        if (fail === "conflict") throw Object.assign(new Error("stale guard"), { code: "CONFLICT" });
        if (fail === "failed") throw new Error("write unavailable");
      },
    }));
    await withService(service);
    await service.start({ workspaceId: "openclaw-factory", boardFilter: "" });

    expect((await service.tick()).reconcilerReceipts).toBeUndefined();
    expect(attempts).toBe(1);
    fail = "failed";
    await service.tick();
    expect(attempts).toBe(2);
    expect((await service.tick()).reconcilerReceipts).toEqual([
      expect.objectContaining({ state: "failed", reviewedSha: sha, humanCommentId: "human:1" }),
    ]);
    expect(attempts).toBe(2);
    readinessRevision = "readiness:2";
    fail = undefined;
    expect((await service.tick()).reconcilerReceipts).toHaveLength(2);
    expect(attempts).toBe(3);
  });

  it("reports exhausted BUSY delivery reads as unavailable instead of invalid", async () => {
    const service = createFactorySchedulerService(deps({
      readCards: async () => [card({ id: "ob-busy", status: "ready_to_integrate", agentId: "main" })],
      readDeliveryPolicy: async () => ({
        status: "initialized",
        revision: "policy:integration",
        defaultsApplied: [],
        unknownKeys: [],
        policy: {
          schemaVersion: 1,
          integrationMode: "direct_merge",
          targetBranch: "main",
          review: { required: false, reviewer: "either", independent: false },
          cleanup: { afterIntegration: "manual" },
          integration: { execution: "linked_session_prompt", trigger: "automatic" },
        },
      }),
      readLinks: async () => new Map(),
      runtime: { gateway: { isAvailable: async () => true, request: async (method) => {
        if (method === "factory.viewer.delivery.status") {
          throw Object.assign(new Error("The board is busy; retrying"), { code: "BUSY" });
        }
        return { ok: true };
      } } },
    }));
    await withService(service);
    await service.start({ workspaceId: "openclaw-factory", boardFilter: "" });
    const status = await service.tick();
    expect(status.delivery?.plans[0]).toMatchObject({
      action: "pending",
      reason: "delivery status unavailable",
    });
  });

  it("reads delivery status in process and dispatches through the public runtime when the gateway request is denied", async () => {
    const sent: string[] = [];
    const service = createFactorySchedulerService(deps({
      readCards: async () => [integrationCard("ob-a", "aaaaaaa")],
      readDeliveryPolicy: async () => automaticIntegrationPolicy(),
      readLinks: async () => new Map([integrationLink("ob-a"), integrationLink("ob-a", "integrator")]),
      readDeliveryStatus: async () => ({
        headSha: "aaaaaaa",
        targetSha: "bbbbbbb",
        check: { sha: "aaaaaaa", result: "OK", text: "tests passed" },
        blockers: [],
        readinessRevision: "rev:1",
      }),
      repository: {
        body: async () => ({ show: { ok: true, value: [], durationMs: 0 } }),
        write: async () => ({ ok: true, value: {}, durationMs: 0 }),
      },
      workspaceRoot: () => process.cwd(),
      runtime: {
        gateway: {
          isAvailable: async () => true,
          request: async () => {
            throw new Error(
              'Gateway requests are only available to bundled or trusted official plugins. Plugin "factory" is neither.',
            );
          },
        },
        agent: { session: {
          listSessionEntries: () => ["primary", "integrator"].map((role) => ({
            sessionKey: `${role}:ob-a`,
            entry: {
              sessionId: "session-ob-a",
              ...(role === "integrator" ? { parentSessionKey: "primary:ob-a" } : {}),
              pluginExtensions: { factory: { ticket: {
                schemaVersion: 1,
                workspaceId: "openclaw-factory",
                ticketId: "ob-a",
                launchSource: "manual",
                role,
                startedAt: "2026-11-23T20:00:00Z",
              } } },
            },
          })),
          getSessionEntryAsync: async () => undefined,
          prepareSessionEntryPatch: async () => ({}),
        } },
        subagent: {
          run: async (input: { message: string }) => {
            sent.push(input.message);
            return { runId: "run-ob-a" };
          },
          waitForRun: async () => ({ status: "completed" }),
        },
        worktrees: {
          resolveCheckoutRoot: async () => process.cwd(),
          create: async () => ({ id: "wt-ob-a", path: process.cwd(), branch: "openclaw/ob-a" }),
        },
      } as any,
    }));
    await withService(service);
    await service.start({ workspaceId: "openclaw-factory", boardFilter: "" });
    const status = await service.tick();
    expect(status.delivery?.dispatches).toBe(1);
    expect(sent).toHaveLength(1);
  });

  it("counts a missing-owner conflict once and does not retry a parked ticket", async () => {
    let creates = 0;
    const store = memoryStore();
    const parkedCard = {
      ...card({ id: "ob-parked", agentId: "main" }),
      title: "Parked",
      repository: process.cwd(),
      worktreeMode: "managed" as const,
    };
    const service = createFactorySchedulerService(deps({
      store,
      readCards: async () => [parkedCard],
      workspaceRoot: () => process.cwd(),
      repository: {
        body: async () => ({ show: { ok: true, value: [], durationMs: 0 } }),
        write: async () => ({ ok: true, value: {}, durationMs: 0 }),
      },
      readWorktreeInventory: async () => [{
        id: "snapshot-id",
        name: "ob-parked",
        repoRoot: process.cwd(),
        branch: "openclaw/ob-parked",
        ownerKind: "session",
        ownerId: "agent:gone:session",
      }],
      inspectRetirement: async () => ({ redundant: false, reason: "not a removed snapshot" }),
      runtime: {
        gateway: { request: async () => { throw new Error("trusted official plugin required"); } },
        agent: { session: {
          listSessionEntries: () => [],
          getSessionEntryAsync: async () => undefined,
          prepareSessionEntryPatch: async () => ({}),
        } },
        subagent: {
          run: async () => ({ runId: "unexpected" }),
          waitForRun: async () => ({ status: "completed" }),
        },
        worktrees: {
          resolveCheckoutRoot: async () => process.cwd(),
          create: async () => {
            creates += 1;
            throw new Error(
              "worktree name is already in use by session agent:gone:session: ob-parked; no checkout created",
            );
          },
        },
      } as any,
    }));
    await withService(service);
    await service.start({ workspaceId: "openclaw-factory", boardFilter: "" });
    const first = await service.tick();
    expect(first.failures).toBe(1);
    expect(first.failureBreakdown).toHaveLength(1);
    expect(first.failureBreakdown?.[0]).toMatchObject({ count: 1 });
    expect(first.parked).toEqual([expect.objectContaining({ ticketId: "ob-parked" })]);
    const second = await service.tick();
    expect(second.failures).toBe(1);
    expect(second.availableSlots).toBe(2);
    expect(creates).toBe(1);
  });

  it("does not count or repeat a transient closed-ticket release during reload", async () => {
    let releases = 0;
    const closed = card({
      id: "ob-closed",
      status: "closed",
      agentId: "main",
      schedulerToken: "scheduler:test:token",
    });
    const service = createFactorySchedulerService(deps({
      readCards: async () => [closed],
      workspaceRoot: () => process.cwd(),
      repository: {
        body: async () => ({ show: { ok: true, value: [], durationMs: 0 } }),
        write: async (_workspaceId, request) => {
          if (request.kind === "scheduler" && request.token === "") releases += 1;
          return {
            ok: false,
            error: { code: "unavailable", message: "PluginInstanceUnavailableError during reload" },
            durationMs: 0,
          };
        },
      },
      runtime: {
        agent: { session: {
          listSessionEntries: () => [],
          getSessionEntryAsync: async () => undefined,
          prepareSessionEntryPatch: async () => ({}),
        } },
        subagent: {
          run: async () => ({ runId: "unexpected" }),
          waitForRun: async () => ({ status: "completed" }),
        },
        worktrees: {
          resolveCheckoutRoot: async () => process.cwd(),
          create: async () => ({ id: "unexpected", path: process.cwd(), branch: "unexpected" }),
        },
      } as any,
    }));
    await withService(service);
    await service.start({ workspaceId: "openclaw-factory", boardFilter: "" });
    const first = await service.tick();
    expect(first.failures).toBe(0);
    expect(first.failureBreakdown).toEqual([]);
    expect(first.reason).toContain("release failed: PluginInstanceUnavailableError during reload");
    const second = await service.tick();
    expect(second.failures).toBe(0);
    expect(releases).toBe(1);
  });

  it("reads the departure archive policy on every pass, not once at startup", async () => {
    const policies: boolean[] = [];
    const service = createFactorySchedulerService(
      deps({
        readCards: async () => [],
        workspaceRoot: () => process.cwd(),
        repository: {
          body: async () => ({ show: { ok: true, value: [], durationMs: 0 } }),
          write: async () => ({ ok: true, value: {}, durationMs: 0 }),
        },
        runtime: {
          agent: { session: { getSessionEntryAsync: async () => undefined, prepareSessionEntryPatch: async () => ({}) } },
          subagent: { run: async () => ({ runId: "r" }), waitForRun: async () => ({ status: "completed" }) },
          worktrees: { resolveCheckoutRoot: async () => process.cwd(), create: async () => ({ id: "i", path: process.cwd(), branch: "b" }) },
        } as any,
        archivePolicy: () => {
          policies.push(true);
          return { enabled: policies.length > 1, idleMs: 0 };
        },
      }),
    );
    await withService(service);
    await service.start({ workspaceId: "openclaw-factory", boardFilter: "" });
    await service.tick();
    expect(policies).toHaveLength(1);
    await service.tick();
    // The switch is read again for the next pass; no reload is involved.
    expect(policies).toHaveLength(2);
  });

  it("counts a tracked ticket and a link from another instance against capacity", async () => {
    const cards = [
      card({ id: "ob-1", agentId: "main" }),
      card({ id: "ob-2", agentId: "main" }),
      card({ id: "ob-3", agentId: "main" }),
    ];
    const links = new Map([
      [
        "openclaw-factory\u0000ob-1",
        {
          key: "agent:main:dashboard:one",
          link: {
            schemaVersion: 1 as const,
            workspaceId: "openclaw-factory",
            ticketId: "ob-1",
            launchSource: "scheduler" as const,
            schedulerToken: "scheduler:other:token",
            startedAt: "2026-11-19T00:00:00.000Z",
          },
        },
      ],
    ]);
    const service = createFactorySchedulerService(
      deps({
        config: { enabled: true, capacity: 1, pollIntervalMs: 30_000 },
        readCards: async () => cards,
        readLinks: async () => links as SessionLinkIndex,
        runtime: {
          gateway: {
            isAvailable: async () => true,
            request: async (method: string) => {
              if (method === "sessions.list") return { sessions: [] };
              throw new Error(
                'Gateway requests are only available to bundled or trusted official plugins. Plugin "factory" is neither.',
              );
            },
          },
        },
      }),
    );
    await withService(service);
    await service.start({ workspaceId: "openclaw-factory", boardFilter: "" });
    const status = await service.tick();
    expect(status.heldByOtherInstances).toBe(1);
    expect(status.availableSlots).toBe(0);
    expect(status.pending).toBe(0);
  });

  it("reports configured capacity separately from an exclusive direct episode", async () => {
    const repository = await mkdtemp(join(tmpdir(), "factory-exclusive-"));
    execFileSync("git", ["init", "-q"], { cwd: repository });
    execFileSync("git", ["config", "user.email", "fixture@example.invalid"], { cwd: repository });
    execFileSync("git", ["config", "user.name", "Fixture"], { cwd: repository });
    await writeFile(join(repository, "README.md"), "fixture\n");
    execFileSync("git", ["add", "README.md"], { cwd: repository });
    execFileSync("git", ["commit", "-qm", "fixture"], { cwd: repository });
    const service = createFactorySchedulerService(deps({
      config: { enabled: true, capacity: 3, pollIntervalMs: 30_000 },
      readCards: async () => [card({
        id: "ob-direct",
        agentId: "main",
        repository,
        worktreeMode: "none",
      })],
      workspaceRoot: () => repository,
      repository: {
        body: async () => ({ show: { ok: true, value: [], durationMs: 0 } }),
        write: async () => ({ ok: true, value: {}, durationMs: 0 }),
      },
      runtime: launcherRuntime(),
    }));
    await withService(service);
    await service.start({ workspaceId: "openclaw-factory", boardFilter: "" });
    try {
      const status = await service.tick();
      expect(status.capacity).toBe(3);
      expect(status.effectiveCapacity).toBe(1);
      expect(status.availableSlots).toBe(0);
      expect(status.tracked).toBe(1);
    } finally {
      await rm(repository, { recursive: true, force: true });
    }
  });

  it("reports free slots from in_progress usage, not the retained tracked set", async () => {
    const cards = [
      card({ id: "ob-live", status: "in_progress", agentId: "main" }),
      ...Array.from({ length: 34 }, (_, index) =>
        card({ id: `ob-retained-${index}`, status: "deferred", agentId: "main" })),
    ];
    const store = memoryStore(trackedState(cards.map((entry) => ({
      id: entry.id,
      status: entry.status,
    }))));
    const service = createFactorySchedulerService(deps({
      config: { enabled: true, capacity: 3, pollIntervalMs: 30_000 },
      store,
      readCards: async () => cards,
      workspaceRoot: () => process.cwd(),
      repository: {
        body: async () => ({ show: { ok: true, value: [], durationMs: 0 } }),
        write: async () => ({ ok: true, value: {}, durationMs: 0 }),
      },
      runtime: launcherRuntime(),
    }));
    await withService(service);
    await service.start({ workspaceId: "openclaw-factory", boardFilter: "" });
    const status = await service.tick();
    // A retained phantom entry holds no slot: only ob-live is in_progress.
    expect(status.tracked).toBe(1);
    expect(status.availableSlots).toBe(2);
    expect(status.pending).toBe(0);
  });

  it("converges board and scheduler projections after a ticket changes state", async () => {
    let generation = 1;
    let rows = [card({ id: "ob-changing", status: "in_progress", agentId: "main" })];
    const identity = () => ({
      workspaceId: "openclaw-factory",
      projectId: "project-1",
      schemaVersion: 1,
      doltMode: "server",
      generation,
      capturedAt: new Date(1_000_000 + generation).toISOString(),
      refreshedAt: new Date(1_000_000 + generation).toISOString(),
      source: "live" as const,
      health: "ok" as const,
      counts: {
        open: rows.filter((row) => row.status === "open").length,
        inProgress: rows.filter((row) => row.status === "in_progress").length,
      },
    });
    const service = createFactorySchedulerService(deps({
      config: { enabled: true, capacity: 2, pollIntervalMs: 30_000 },
      store: memoryStore(trackedState([{ id: "ob-changing", status: "in_progress" }])),
      readCards: async () => rows,
      readSnapshotIdentity: identity,
      workspaceRoot: () => process.cwd(),
      repository: {
        body: async () => ({ show: { ok: true, value: [], durationMs: 0 } }),
        write: async () => ({ ok: true, value: {}, durationMs: 0 }),
      },
      runtime: launcherRuntime(),
    }));
    await withService(service);
    await service.start({ workspaceId: "openclaw-factory", boardFilter: "" });
    const first = await service.tick();
    expect(first).toMatchObject({
      snapshot: { generation: 1, counts: { open: 0, inProgress: 1 } },
    });
    expect(first.tracked).toBe(1);

    generation = 2;
    rows = [card({ id: "ob-changing", status: "closed", agentId: "main" })];
    const second = await service.tick();
    expect(second.snapshot).toMatchObject({ generation: 2, counts: { open: 0, inProgress: 0 } });
    expect(second.tracked).toBe(0);
    expect(second.availableSlots).toBe(2);

    const dispatched = await service.reportScan({
      launched: [], failed: [], skipped: [],
      pending: 0,
      availableSlots: 2,
      tracked: 0,
      confirmedTracked: 0,
      unconfirmedTracked: 0,
      staleTracked: 0,
      reservations: 0,
      snapshot: identity(),
    });
    expect(dispatched).toMatchObject({
      tracked: 0,
      availableSlots: 2,
      snapshot: { generation: 2, counts: { open: 0, inProgress: 0 } },
    });
  });

  it("reports no free slots when in_progress work really fills the capacity", async () => {
    const cards = [1, 2, 3].map((index) =>
      card({ id: `ob-live-${index}`, status: "in_progress", agentId: "main" }));
    const store = memoryStore(trackedState(cards.map((entry) => ({
      id: entry.id,
      status: entry.status,
    }))));
    const service = createFactorySchedulerService(deps({
      config: { enabled: true, capacity: 3, pollIntervalMs: 30_000 },
      store,
      readCards: async () => cards,
      workspaceRoot: () => process.cwd(),
      repository: {
        body: async () => ({ show: { ok: true, value: [], durationMs: 0 } }),
        write: async () => ({ ok: true, value: {}, durationMs: 0 }),
      },
      runtime: launcherRuntime(),
    }));
    await withService(service);
    await service.start({ workspaceId: "openclaw-factory", boardFilter: "" });
    const status = await service.tick();
    expect(status.tracked).toBe(3);
    expect(status.availableSlots).toBe(0);
    expect(status.pending).toBe(0);
  });

  it("reports the selected count and the post-launch free slots from the pass", async () => {
    const cards = [
      card({ id: "ob-running", status: "in_progress", agentId: "main" }),
      card({ id: "ob-next", status: "open", agentId: "main" }),
    ];
    const service = createFactorySchedulerService(deps({
      config: { enabled: true, capacity: 2, pollIntervalMs: 30_000 },
      store: memoryStore(trackedState([{ id: "ob-running", status: "in_progress" }])),
      readCards: async () => cards,
      workspaceRoot: () => process.cwd(),
      repository: {
        body: async () => ({ show: { ok: true, value: [], durationMs: 0 } }),
        write: async () => ({ ok: true, value: {}, durationMs: 0 }),
      },
      runtime: launcherRuntime(),
    }));
    await withService(service);
    await service.start({ workspaceId: "openclaw-factory", boardFilter: "" });
    const status = await service.tick();
    expect(status.launches).toBe(1);
    // The pass had one eligible ticket and one free slot before launching.
    expect(status.pending).toBe(1);
    // After the launch both slots are in use.
    expect(status.availableSlots).toBe(0);
  });

  it("applies a per-store capacity while the plugin value stays the global cap", async () => {
    const cards = [
      card({ id: "ob-1", agentId: "main" }),
      card({ id: "ob-2", agentId: "main" }),
    ];
    const service = createFactorySchedulerService(
      deps({
        config: { enabled: true, capacity: 2, pollIntervalMs: 30_000 },
        workspaceIds: ["alpha", "beta"],
        capacityFor: (workspaceId) => (workspaceId === "alpha" ? 1 : 5),
        readCards: async () => cards,
        runtime: {
          gateway: {
            isAvailable: async () => true,
            request: async (method: string) => {
              if (method === "sessions.list") return { sessions: [] };
              throw new Error("launch is unavailable in this fixture");
            },
          },
        },
      }),
    );
    await withService(service);

    await service.start({ workspaceId: "alpha", boardFilter: "" });
    const narrowed = await service.tick();
    expect(narrowed.capacity).toBe(1);
    expect(narrowed.pending).toBe(1);

    // Beta asks for 5; the plugin value (2) still bounds it.
    await service.start({ workspaceId: "beta", boardFilter: "" });
    const capped = await service.tick();
    expect(capped.capacity).toBe(2);
  });

  it("restores the persisted token, intent and tracked factory after a restart", async () => {
    const store = memoryStore({
      version: 1,
      token: "scheduler:kept:token",
      updatedAt: "2026-11-19T00:00:00.000Z",
      intent: {
        state: "playing",
        workspaceId: "openclaw-factory",
        boardFilter: "alpha",
        allBoards: false,
        capturedAt: "2026-11-19T00:00:00.000Z",
      },
      tracked: [{ id: "ob-1", token: "scheduler:kept:token", status: "in_progress" }],
      reservations: [],
    });
    const service = createFactorySchedulerService(
      deps({
        store,
        readCards: async () => [card({ id: "ob-1", status: "in_progress", agentId: "main" })],
      }),
    );
    await service.startService({ scheduler: fakeTimer() });
    const status = service.status();
    expect(status.state).toBe("playing");
    expect(status.boardFilter).toBe("alpha");
    expect(status.tracked).toBe(1);
  });

  it("persists through the keyed-store adapter", async () => {
    const rows = new Map<string, unknown>();
    const store = createSchedulerStateStore({
      async lookup(key) {
        return rows.get(key);
      },
      async register(key, value) {
        rows.set(key, value);
      },
    });
    await store.write({
      version: 1,
      intent: null,
      token: "scheduler:a:b",
      tracked: [],
      reservations: [],
      updatedAt: "2026-11-19T00:00:00.000Z",
    });
    expect(await store.read()).toMatchObject({ token: "scheduler:a:b" });
  });

  it("persists a recovery record created by an accepted send through the store contract", async () => {
    const rows = new Map<string, unknown>();
    const store = createSchedulerStateStore({
      async lookup(key) {
        return rows.get(key);
      },
      async register(key, value) {
        // The Gateway keyed store validates before it writes; do the same.
        assertPluginStateValue(value);
        rows.set(key, value);
      },
    });
    const record = recordAcceptedRecoverySend({
      id: "alpha#ob-1#implementation#episode:1#primary#session:1",
      workspaceId: "alpha",
      ticketId: "ob-1",
      phase: "implementation",
      episode: "episode:1",
      role: "primary",
      sessionKey: "session:1",
      actionableAt: "2026-11-30T20:00:00.000Z",
      accepted: [],
      conflicts: 0,
    }, { id: "accepted:1", sentAt: "2026-11-30T21:00:00.000Z" });

    expect(Object.keys(record)).not.toContain("uncertainAt");
    await store.write({
      version: 1,
      intent: null,
      token: "scheduler:a:b",
      tracked: [],
      reservations: [],
      recoveryRecords: [record],
      updatedAt: "2026-11-30T21:00:00.000Z",
    });
    const raw = rows.get("intent");
    expect(readPersistedState(raw)?.recoveryRecords?.[0]).toMatchObject({
      id: record.id,
      lastAcceptedAt: "2026-11-30T21:00:00.000Z",
      accepted: [{ id: "accepted:1", sentAt: "2026-11-30T21:00:00.000Z" }],
    });
  });

  it("rejects the old own-undefined shape the keyed store refused", () => {
    const record: RecoveryEpisodeRecord = {
      id: "alpha#ob-1#implementation#episode:1#primary#session:1",
      workspaceId: "alpha",
      ticketId: "ob-1",
      phase: "implementation",
      episode: "episode:1",
      role: "primary",
      sessionKey: "session:1",
      actionableAt: "2026-11-30T20:00:00.000Z",
      accepted: [],
      conflicts: 0,
    };
    expect(() => assertPluginStateValue({ recoveryRecords: [{ ...record, uncertainAt: undefined }] }))
      .toThrow(/recoveryRecords\[0\]\.uncertainAt must be JSON-serializable/);
  });

  it("reports a failed state write instead of claiming the start is durable", async () => {
    const store = memoryStore();
    store.write = async () => {
      throw new Error("plugin state value at value.recoveryRecords[88].uncertainAt must be JSON-serializable");
    };
    const service = createFactorySchedulerService(deps({ store, readCards: async () => [] }));
    await withService(service);
    const started = await service.start({ workspaceId: "openclaw-factory", boardFilter: "" });
    expect(started.state).toBe("error");
    expect(started.reason).toContain("not durable");
    expect(started.persistError?.reason).toContain("must be JSON-serializable");
    expect(service.status().persistError?.reason).toContain("must be JSON-serializable");
  });
});

describe("readBackendSessionLinks", () => {
  it("normalizes historical additive replacement metadata without mutating the row", () => {
    const ticket = {
      schemaVersion: 1,
      workspaceId: "openclaw-factory",
      ticketId: "ob-legacy-additive",
      launchSource: "scheduler",
      role: "integrator",
      replacesSessionKey: "agent:main:factory:old-primary",
      replacementReason: "retained primary is missing",
      startedAt: "2026-11-19T00:00:00.000Z",
    };
    const index = readBackendSessionLinks({
      agent: { session: { listSessionEntries: () => [{
        sessionKey: "agent:main:factory:integrator",
        entry: { pluginExtensions: { factory: { ticket } } },
      }] } },
    }, ["main"]);
    const session = index.get("openclaw-factory\u0000ob-legacy-additive\u0000integrator");
    expect(session?.link).toMatchObject({ role: "integrator" });
    expect(session?.link).not.toHaveProperty("replacesSessionKey");
    expect(session?.link).not.toHaveProperty("replacementReason");
    expect(ticket).toHaveProperty("replacesSessionKey", "agent:main:factory:old-primary");
  });

  it("quarantines an unrelated malformed historical row in complete scans", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const valid = {
      schemaVersion: 1,
      workspaceId: "openclaw-factory",
      ticketId: "ob-valid",
      launchSource: "scheduler",
      startedAt: "2026-11-19T00:00:00.000Z",
    };
    const runtime = {
      agent: { session: { listSessionEntries: () => [
        {
          sessionKey: "agent:main:factory:invalid",
          entry: { pluginExtensions: { factory: { ticket: {
            ...valid,
            ticketId: "ob-invalid-quarantine",
            schemaVersion: 99,
          } } } },
        },
        {
          sessionKey: "agent:main:factory:valid",
          entry: { pluginExtensions: { factory: { ticket: valid } } },
        },
      ] } },
    };
    await expect(readBackendSessionLinksWithRunState(runtime, ["main"], true)).resolves.toEqual(
      expect.any(Map),
    );
    expect(readBackendSessionLinks(runtime, ["main"], true).get(
      "openclaw-factory\u0000ob-valid",
    )?.key).toBe("agent:main:factory:valid");
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      "[factory] invalid Factory session link quarantined",
      expect.objectContaining({ ticketId: "ob-invalid-quarantine" }),
    );
    warn.mockRestore();
  });

  it("retains duplicate live primary links as an active ambiguity", () => {
    const ticket = {
      schemaVersion: 1,
      workspaceId: "openclaw-factory",
      ticketId: "ob-duplicate",
      launchSource: "scheduler",
      schedulerToken: "scheduler:test:token",
      startedAt: "2026-11-19T00:00:00.000Z",
    };
    const index = readBackendSessionLinks({
      agent: {
        session: {
          listSessionEntries: () => [
            { sessionKey: "agent:main:factory:first", entry: { pluginExtensions: { factory: { ticket } } } },
            { sessionKey: "agent:main:factory:second", entry: { pluginExtensions: { factory: { ticket } } } },
          ],
        },
      },
    }, ["main"]);
    expect(index.get("openclaw-factory\u0000ob-duplicate")).toMatchObject({
      hasActiveRun: true,
      runStateError: expect.stringContaining("multiple live sessions"),
    });
  });

  it("hydrates the latest retained scheduler run as quiet", async () => {
    const ticket = {
      schemaVersion: 1,
      workspaceId: "openclaw-factory",
      ticketId: "ob-1",
      launchSource: "scheduler",
      schedulerRunId: "run:1",
      startedAt: "2026-11-19T00:00:00.000Z",
    };
    const index = await readBackendSessionLinksWithRunState({
      agent: {
        session: {
          listSessionEntries: () => [{
            sessionKey: "agent:main:factory:one",
            entry: { pluginExtensions: { factory: { ticket } } },
          }],
        },
      },
      subagent: { waitForRun: async () => ({ status: "completed" }) },
    }, ["main"]);
    expect(index.get("openclaw-factory\u0000ob-1")).toMatchObject({
      hasActiveRun: false,
      status: "completed",
    });
  });

  it.each(["missing-observer", "missing-run-id"])(
    "treats stale quiet state as unknown with %s",
    async (scenario) => {
      const ticket = {
        schemaVersion: 1,
        workspaceId: "openclaw-factory",
        ticketId: "ob-1",
        launchSource: "scheduler",
        ...(scenario === "missing-run-id" ? {} : { schedulerRunId: "run:1" }),
        startedAt: "2026-11-19T00:00:00.000Z",
      };
      const runtime = {
        agent: {
          session: {
            listSessionEntries: () => [{
              sessionKey: "agent:main:factory:one",
              entry: { hasActiveRun: false, pluginExtensions: { factory: { ticket } } },
            }],
          },
        },
        ...(scenario === "missing-observer"
          ? {}
          : { subagent: { waitForRun: async () => ({ status: "completed" }) } }),
      };
      const index = await readBackendSessionLinksWithRunState(runtime, ["main"]);
      const session = index.get("openclaw-factory\u0000ob-1");
      expect(session?.hasActiveRun).toBeUndefined();
      expect(session?.runStateError).toMatch(/unavailable|no scheduler run id/);
    },
  );

  it("resolves the managed checkout from the session, never the primary root", () => {
    const ticket = {
      schemaVersion: 1,
      workspaceId: "openclaw-factory",
      ticketId: "ob-3i5.191",
      launchSource: "scheduler",
      startedAt: "2026-11-26T00:00:00.000Z",
    };
    const index = readBackendSessionLinks({
      agent: {
        session: {
          listSessionEntries: () => [{
            sessionKey: "agent:programador:factory:one",
            entry: {
              pluginExtensions: { factory: { ticket } },
              spawnedCwd: "/srv/openclaw/worktrees/example/ob-3i5-191",
              worktree: {
                id: "8602ca74-46cc-4c81-9ee0-14ec64958e65",
                branch: "openclaw/ob-3i5-191",
                repoRoot: "/srv/code/openclaw-factory",
                canonicalWorkspaceDir: "/srv/code/openclaw-factory",
              },
            },
          }],
        },
      },
    }, ["programador"]);
    expect(index.get("openclaw-factory\u0000ob-3i5.191")).toMatchObject({
      worktreePath: "/srv/openclaw/worktrees/example/ob-3i5-191",
      worktreeBranch: "openclaw/ob-3i5-191",
    });
  });

  it("keeps a managed session without a checkout path unknown instead of using the primary root", () => {
    const ticket = {
      schemaVersion: 1,
      workspaceId: "openclaw-factory",
      ticketId: "ob-3i5.192",
      launchSource: "scheduler",
      startedAt: "2026-11-26T00:00:00.000Z",
    };
    const index = readBackendSessionLinks({
      agent: {
        session: {
          listSessionEntries: () => [{
            sessionKey: "agent:programador:factory:two",
            entry: {
              pluginExtensions: { factory: { ticket } },
              worktree: { repoRoot: "/srv/code/openclaw-factory" },
            },
          }],
        },
      },
    }, ["programador"]);
    expect(index.get("openclaw-factory\u0000ob-3i5.192")?.worktreePath).toBeUndefined();
  });

  it("retains the real reason when authoritative run state is unavailable", async () => {
    const ticket = {
      schemaVersion: 1,
      workspaceId: "openclaw-factory",
      ticketId: "ob-1",
      launchSource: "scheduler",
      schedulerRunId: "run:1",
      startedAt: "2026-11-19T00:00:00.000Z",
    };
    const index = await readBackendSessionLinksWithRunState({
      agent: {
        session: {
          listSessionEntries: () => [{
            sessionKey: "agent:main:factory:one",
            entry: { pluginExtensions: { factory: { ticket } } },
          }],
        },
      },
      subagent: { waitForRun: async () => { throw new Error("run registry unavailable"); } },
    }, ["main"]);
    expect(index.get("openclaw-factory\u0000ob-1")).toMatchObject({
      runStateError: "run registry unavailable",
    });
    expect(index.get("openclaw-factory\u0000ob-1")?.hasActiveRun).toBeUndefined();
  });

  it("keeps a cancelled run observation unknown and retryable", async () => {
    const ticket = {
      schemaVersion: 1,
      workspaceId: "openclaw-factory",
      ticketId: "ob-1",
      launchSource: "scheduler",
      schedulerRunId: "run:1",
      startedAt: "2026-11-19T00:00:00.000Z",
    };
    const index = await readBackendSessionLinksWithRunState({
      agent: {
        session: {
          listSessionEntries: () => [{
            sessionKey: "agent:main:factory:one",
            entry: { pluginExtensions: { factory: { ticket } } },
          }],
        },
      },
      subagent: { waitForRun: async () => { throw new Error("agent.wait observation cancelled"); } },
    }, ["main"]);
    const session = index.get("openclaw-factory\u0000ob-1");
    expect(session?.runStateError).toBe("run observation was cancelled; state is unknown and will be retried");
    expect(session?.hasActiveRun).toBeUndefined();
  });

  it("builds the same index from stored plugin extensions", () => {
    const index = readBackendSessionLinks(
      {
        agent: {
          session: {
            listSessionEntries: () => [
              {
                sessionKey: "agent:main:dashboard:abc",
                entry: {
                  sessionId: "s1",
                  pluginExtensions: {
                    factory: {
                      ticket: {
                        schemaVersion: 1,
                        workspaceId: "openclaw-factory",
                        ticketId: "ob-1",
                        launchSource: "scheduler",
                        schedulerToken: "scheduler:x:y",
                        startedAt: "2026-11-19T00:00:00.000Z",
                      },
                    },
                  },
                },
              },
              {
                sessionKey: "agent:main:dashboard:no-link",
                entry: { sessionId: "s2" },
              },
            ],
          },
        },
      },
      ["main"],
    );
    expect(index.get("openclaw-factory\u0000ob-1")?.key).toBe("agent:main:dashboard:abc");
  });

  it.each([
    [true, false],
    [false, true],
  ])("prefers the live link over an archived row (archived first: %s)", (archivedFirst) => {
    const ticket = {
      schemaVersion: 1,
      workspaceId: "openclaw-factory",
      ticketId: "ob-1",
      launchSource: "scheduler",
      schedulerToken: "scheduler:x:y",
      startedAt: "2026-11-19T00:00:00.000Z",
    };
    const archived = {
      sessionKey: "agent:main:dashboard:old",
      entry: { archivedAt: 1, pluginExtensions: { factory: { ticket } } },
    };
    const live = {
      sessionKey: "agent:main:dashboard:live",
      entry: { pluginExtensions: { factory: { ticket } } },
    };
    const rows = archivedFirst ? [archived, live] : [live, archived];
    const index = readBackendSessionLinks({
      agent: { session: { listSessionEntries: () => rows } },
    }, ["main"]);
    expect(index.get("openclaw-factory\u0000ob-1")?.key).toBe("agent:main:dashboard:live");
  });

  it("treats a failing store as unknown rather than empty", () => {
    const index = readBackendSessionLinks(
      {
        agent: {
          session: {
            listSessionEntries: () => {
              throw new Error("store unavailable");
            },
          },
        },
      },
      ["main"],
    );
    expect(index.size).toBe(0);
  });

  it("does not choose between ambiguous role links from separate agent stores", () => {
    const ticket = {
      schemaVersion: 1,
      workspaceId: "openclaw-factory",
      ticketId: "ob-1",
      launchSource: "scheduler",
      role: "reviewer",
      startedAt: "2026-11-19T00:00:00.000Z",
    };
    const listSessionEntries = (params?: { agentId?: string }) => [{
      sessionKey: `agent:${params?.agentId}:review`,
      entry: { pluginExtensions: { factory: { ticket } } },
    }];
    const index = readBackendSessionLinks({ agent: { session: { listSessionEntries } } }, ["main", "other"]);
    expect(index.get("openclaw-factory\u0000ob-1\u0000reviewer")).toMatchObject({
      hasActiveRun: true,
      runStateError: expect.stringContaining("multiple live sessions"),
    });
  });
});

describe("scheduled orphan-session cleanup", () => {
  const workspaceId = "openclaw-factory";
  function row(ticketId: string, extra = {}, workspace = workspaceId) {
    return {
      key: `agent:main:fixture:${ticketId}`,
      sessionId: `session-${ticketId}`,
      lifecycleRevision: "revision-1",
      updatedAt: 100,
      hasActiveRun: false,
      pluginExtensions: [{
        pluginId: "factory",
        namespace: "ticket",
        value: { schemaVersion: 1, workspaceId: workspace, ticketId },
      }],
      ...extra,
    };
  }

  it("runs the manual delete subset with no ready work, and stops when switched off", async () => {
    const gone = row("gone");
    const archived = row("archived", { archived: true });
    let rows = [
      gone, archived, row("exists"), row("unknown"),
      row("active", { hasActiveRun: true }), row("queued", { status: "queued" }),
      row("run-unknown", { hasActiveRun: undefined }), row("missing-id", { sessionId: undefined }),
      row("missing-revision", { lifecycleRevision: undefined }),
      row("other-workspace", {}, "other"),
      row("unlinked", { pluginExtensions: [] }),
    ];
    const deleted: string[] = [];
    const request = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "sessions.list") return { sessions: rows };
      if (method === "sessions.delete" && params?.key === " ") throw new Error("key required");
      expect(method).toBe("sessions.delete");
      const target = rows.find((entry) => entry.key === params?.key)!;
      expect(params).toMatchObject({
        expectedSessionId: target.sessionId,
        expectedLifecycleRevision: target.lifecycleRevision,
        expectedSessionUpdatedAt: target.updatedAt,
      });
      deleted.push(target.key);
      rows = rows.filter((entry) => entry !== target);
      return { deleted: true };
    });
    let enabled = false;
    const log = vi.fn();
    const service = await withService(createFactorySchedulerService(deps({
      runtime: { gateway: { request } },
      cleanupOrphanSessionsFor: () => enabled,
      resolveCleanupTicket: async (_, id) => id === "exists" ? { state: "exists" }
        : id === "unknown" ? { state: "unknown", reason: "unreadable" } : { state: "gone" },
      log,
    })));
    await service.start({ workspaceId, boardFilter: "__all__" });
    await service.tick();
    expect(request.mock.calls.filter(([method]) => method === "sessions.delete")).toHaveLength(0);
    enabled = true;
    await service.tick();
    expect(deleted).toEqual([gone.key, archived.key]);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("outcome: deleted=2"));
    await service.tick();
    expect(deleted).toHaveLength(2);
    enabled = false;
    rows.push(row("new-orphan"));
    await service.tick();
    expect(deleted).toHaveLength(2);
    await service.stopService();
  });

  it.each(["missing authority", "relinked", "running", "replacement", "restored ticket", "fence conflict"])(
    "skips or reports %s without interrupting the scheduler",
    async (scenario) => {
      const original = row("orphan");
      let scans = 0;
      let reads = 0;
      const log = vi.fn();
      const request = vi.fn(async (method: string, params?: Record<string, unknown>) => {
        if (method === "sessions.list") {
          if (params?.archived === "all") scans += 1;
          return { sessions: [scans === 1 ? original :
            scenario === "relinked" ? row("elsewhere", { key: original.key }, "other") :
            scenario === "running" ? { ...original, hasActiveRun: true } :
            scenario === "replacement" ? { ...original, sessionId: "replacement" } : original] };
        }
        if (params?.key === " ") throw new Error(scenario === "missing authority" ? "missing scope" : "key required");
        throw new Error("Session changed before deletion. Retry.");
      });
      const service = await withService(createFactorySchedulerService(deps({
        runtime: { gateway: { request } },
        cleanupOrphanSessionsFor: () => true,
        resolveCleanupTicket: async () => {
          reads += 1;
          return reads > 1 && scenario === "restored ticket" ? { state: "exists" } : { state: "gone" };
        },
        log,
      })));
      await service.start({ workspaceId, boardFilter: "__all__" });
      const status = await service.tick();
      expect(status.state).not.toBe("error");
      expect(request.mock.calls.filter(([method, params]) => method === "sessions.delete" && params?.key !== " "))
        .toHaveLength(scenario === "fence conflict" ? 1 : 0);
      expect(log).toHaveBeenCalledWith(expect.stringContaining(
        scenario === "missing authority" ? "guarded delete unavailable" : "conflicts=1",
      ));
      await service.stopService();
    },
  );
});

it("runs epic closure on empty dispatch passes, and never while paused", async () => {
  const closeCompletedEpics = vi.fn(async () => {});
  const service = await withService(createFactorySchedulerService(deps({ closeCompletedEpics })));
  await service.start({ workspaceId: "openclaw-factory", boardFilter: "selected" });
  await service.tick();
  expect(closeCompletedEpics).toHaveBeenCalledWith(
    "openclaw-factory", { allBoards: false, boardFilter: "selected" }, expect.any(Function),
  );
  await service.pause();
  const passes = closeCompletedEpics.mock.calls.length;
  await service.tick();
  expect(closeCompletedEpics).toHaveBeenCalledTimes(passes);
  await service.stopService();
});

it("runs dependency-unblock reconciliation once and exposes its pass counts", async () => {
  const row = {
    id: "ob-dependent",
    title: "dependent",
    issue_type: "task",
    status: "blocked",
    priority: 1,
    assignee: "programador",
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
    metadata: {},
  };
  const target = { ...row, id: "ob-blocker", status: "closed" };
  const write = vi.fn(async () => ({ ok: true as const, value: {}, durationMs: 1 }));
  const repository = {
    body: vi.fn(),
    comments: vi.fn(async () => ({ ok: true as const, value: [{
      id: "comment-1",
      text: "PROGRESS: BLOCKED: ON-TICKETS: ob-blocker",
      created_at: "2026-01-01T00:00:01.000Z",
    }], durationMs: 1 })),
    readFresh: vi.fn(async (_workspaceId, request) => ({ ok: true as const, value:
      request.command === "comments" ? [{
        id: "comment-1",
        text: "PROGRESS: BLOCKED: ON-TICKETS: ob-blocker",
        created_at: "2026-01-01T00:00:01.000Z",
      }] : request.command === "show" ? [row] : [row, target], durationMs: 1 })),
    write,
  };
  const service = await withService(createFactorySchedulerService(deps({
    readCards: async () => [card({ id: row.id, status: "blocked" })],
    repository: repository as never,
    unblockWhenDependenciesClosedFor: () => true,
  })));
  await service.start({ workspaceId: "openclaw-factory", boardFilter: "selected" });
  const status = await service.tick();
  expect(status.dependencyUnblock).toMatchObject({ planned: 1, released: 1, failed: 0 });
  expect(write).toHaveBeenCalledWith("openclaw-factory", expect.objectContaining({
    kind: "status", id: row.id, expectedStatus: "blocked", status: "open",
  }));
  await service.tick();
  expect(write.mock.calls.filter(([, request]) => request.kind === "status")).toHaveLength(1);
  await service.stopService();
});

it("does not overwrite scheduler state or unblock after a state-read failure", async () => {
  const store = memoryStore();
  store.read = async () => {
    throw new Error("state backend unavailable");
  };
  const service = await withService(createFactorySchedulerService(deps({
    store,
    unblockWhenDependenciesClosedFor: () => true,
  })));
  const status = await service.start({ workspaceId: "openclaw-factory", boardFilter: "selected" });
  expect(status.state).toBe("error");
  expect(status.reason).toContain("not durable");
  expect(store.writes).toBe(0);
  await service.tick();
  expect(store.writes).toBe(0);
  await service.stopService();
});

describe("last scan summary", () => {
  it("records a service scan, merges an automation report and survives restart", async () => {
    const store = memoryStore();
    const service = await withService(createFactorySchedulerService(deps({ store })));
    await service.start({ workspaceId: "openclaw-factory", boardFilter: "__all__" });
    const status = await service.tick();
    expect(status.lastScan).toMatchObject({ source: "service", started: 0, failed: 0 });
    expect(status.lastScan?.event).toBeDefined();

    const merged = await service.reportScan({
      launched: ["a", "b"],
      failed: [{ id: "c", reason: "x".repeat(300) }],
      skipped: [],
      pending: 2,
      availableSlots: 0,
      tracked: 3,
    });
    expect(merged.lastScan).toMatchObject({ source: "automation", started: 2, failed: 1 });
    expect(merged).toMatchObject({ pending: 2, availableSlots: 0, tracked: 3 });
    expect(merged.lastScan?.detail).toHaveLength(120);

    const restored = await withService(createFactorySchedulerService(deps({ store })));
    expect(restored.status().lastScan).toMatchObject({ source: "automation", started: 2 });
  });

  it("reports paused as the key event", async () => {
    const service = await withService(createFactorySchedulerService(deps()));
    await service.start({ workspaceId: "openclaw-factory", boardFilter: "__all__" });
    await service.pause();
    await service.tick();
    expect(service.status().lastScan?.event).toBe("paused");
  });
});

