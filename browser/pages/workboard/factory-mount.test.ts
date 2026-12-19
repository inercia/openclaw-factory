import "../../test/dom.setup.ts";
import { workboardCss as factoryCardSpinnerCss } from "../../styles/workboard.test-source.ts";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { ControlUiHost } from "openclaw/plugin-sdk/control-ui";

import { createSnapshotTransport } from "../../lib/factory/transport.ts";
import type { ViewerRow, ViewerSnapshot } from "../../lib/factory/types.ts";
import { createFactoryCapability } from "../../lib/workboard/capability.ts";
import { factoryTestHost } from "../../test/host.setup.ts";
import { createViewContext } from "../../test/host.ts";
import { afterFactoryUpdate as settle } from "../../test/settle.ts";
import { createFactoryPage } from "./workboard-page.tsx";
import type { FactoryStartupPreflightResult } from "../../../src/shared/startup-preflight.ts";

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

function row(id: string, overrides: Partial<ViewerRow> = {}): ViewerRow {
  return {
    id,
    title: `Ticket ${id}`,
    issueType: "task",
    status: "open",
    priority: 2,
    labels: [],
    dependencyCount: 0,
    dependentCount: 0,
    commentCount: 0,
    worktreeMode: "none",
    createdAt: "2026-11-16T10:00:00Z",
    updatedAt: "2026-11-17T10:00:00Z",
    ...overrides,
  };
}

function snapshot(
  options: {
    assigned?: boolean;
    /** Assignee of the first open ticket, when it is not the standard "programador". */
    assignee?: string;
    /** Extra rows added to the open column, so a refresh keeps them. */
    openRows?: readonly ViewerRow[];
    /** Extra rows added to the closed column, so a refresh keeps them. */
    closedRows?: readonly ViewerRow[];
    /** The in-progress fixture ticket is assigned and has no session link. */
    inProgressAssigned?: boolean;
    sessionKey?: string;
    workdir?: string;
    worktree?: string;
    worktreeBranch?: string;
    worktreeMode?: "managed";
    repository?: string;
    epic?: boolean;
    parentId?: string;
    /** Store timestamp of the first ticket; a refresh that changes it is an edit. */
    updatedAt?: string;
    /** Native status per ticket id; a refresh may move a ticket while its drawer is open. */
    status?: Record<string, string>;
    /** Extra rows the store lists, so a ticket can appear on the board mid-session. */
    extraRows?: readonly ViewerRow[];
    /** Keep every fixture column empty to exercise the board fallback. */
    noTickets?: boolean;
  } = {},
): ViewerSnapshot {
  return {
    schemaVersion: 1,
    workspaceId: "alpha",
    generation: 4,
    capturedAt: "2026-11-17T10:00:00Z",
    refreshedAt: "2026-11-17T10:00:00Z",
    health: "ok",
    boards: [
      {
        key: "board-a",
        epicId: "a0",
        columns: [
          {
            status: "open",
            issues: options.noTickets ? [] : [
              row("a1", {
                title: "Ready ticket",
                status: options.status?.a1 ?? "open",
                ...(options.epic ? { issueType: "epic" } : {}),
                labels: ["area:ui"],
                dependencyCount: 2,
                dependentCount: 1,
                commentCount: 3,
                ...(options.assigned || options.assignee
                  ? { assignee: options.assignee ?? "programador" }
                  : {}),
                ...(options.sessionKey ? { sessionKey: options.sessionKey } : {}),
                ...(options.workdir ? { workdir: options.workdir } : {}),
                ...(options.worktree ? { worktree: options.worktree } : {}),
                ...(options.worktreeBranch ? { worktreeBranch: options.worktreeBranch } : {}),
                ...(options.worktreeMode ? { worktreeMode: options.worktreeMode } : {}),
                ...(options.repository ? { repository: options.repository } : {}),
                ...(options.parentId ? { parentId: options.parentId } : {}),
                ...(options.updatedAt ? { updatedAt: options.updatedAt } : {}),
                ...(options.status?.a1 === "ready_to_integrate"
                  ? { delivery: { status: "valid" as const, revision: "ready" } }
                  : {}),
              }),
              ...(options.openRows ?? []),
              ...(options.extraRows ?? []),
            ],
          },
          {
            status: "in_progress",
            issues: options.noTickets ? [] : [
              row("a2", {
                title: "Running ticket",
                status: options.status?.a2 ?? "in_progress",
                priority: 0,
                ...(options.inProgressAssigned ? { assignee: "programador" } : {}),
              }),
            ],
          },
          {
            status: "closed",
            issues: options.noTickets ? [] : [
              row("a3", { title: "Done ticket", status: options.status?.a3 ?? "closed" }),
              ...(options.closedRows ?? []),
            ],
          },
          { status: "blocked", issues: [] },
        ],
      },
    ],
    unfiled: [],
    diagnostics: [],
    // The scheduler's blocker-aware read: a1 is the open ticket in this fixture.
    readyIds: ["a1"],
  };
}

/** A session row's registered ticket link, as the Gateway projects it. */
function ticketExtension(ticketId: string, workspaceId = "alpha") {
  return [
    {
      pluginId: "factory",
      namespace: "ticket",
      value: {
        schemaVersion: 1,
        workspaceId,
        ticketId,
        launchSource: "manual",
        startedAt: "",
      },
    },
  ];
}

/** A session row launched by a scheduler instance with its own token. */
function schedulerExtension(ticketId: string, token: string, workspaceId = "alpha") {
  return [
    {
      pluginId: "factory",
      namespace: "ticket",
      value: {
        schemaVersion: 1,
        workspaceId,
        ticketId,
        launchSource: "scheduler",
        schedulerToken: token,
        startedAt: "",
      },
    },
  ];
}

function installFactoryCardSpinnerStyles() {
  const style = document.createElement("style");
  style.textContent = factoryCardSpinnerCss;
  document.head.append(style);
  onTestFinished(() => style.remove());
  return style;
}

function stubSpinnerAnimations(requiresRunningStyle = false) {
  const prototype = Element.prototype;
  const original = Object.getOwnPropertyDescriptor(prototype, "getAnimations");
  const animations = new WeakMap<Element, Animation[]>();
  Object.defineProperty(prototype, "getAnimations", {
    configurable: true,
    value(this: Element) {
      if (!this.matches(".session-run-spinner")) return [];
      const style = getComputedStyle(this);
      if (
        requiresRunningStyle &&
        (!style.animationName.split(",").includes("btn-spinner-spin") ||
          style.animationPlayState.split(",").includes("paused"))
      ) {
        return [];
      }
      let current = animations.get(this);
      if (!current) {
        let currentTime = 0;
        let runningSince = performance.now();
        const animation = {
          get currentTime() {
            return this.playState === "running"
              ? currentTime + performance.now() - runningSince
              : currentTime;
          },
          set currentTime(value: number | CSSNumericValue | null) {
            currentTime = typeof value === "number" ? value : 0;
            runningSince = performance.now();
          },
          playState: "running",
          pause() {
            currentTime = this.currentTime as number;
            this.playState = "paused";
          },
        } as Animation;
        current = [animation];
        animations.set(this, current);
      }
      return current;
    },
  });
  onTestFinished(() => {
    if (original) Object.defineProperty(prototype, "getAnimations", original);
    else Reflect.deleteProperty(prototype, "getAnimations");
  });
}

/**
 * Mounts the reused page the way browser/index.ts does: the native snapshot
 * transport answers the ported loader, and writes are pinned off.
 */
function mountReusedPage(
  writes: { enabled: boolean; allowDelete?: boolean } = { enabled: false },
  options: {
    assigned?: boolean;
    /** Assignee of the first open ticket, when it is not the standard "programador". */
    assignee?: string;
    /** Extra rows added to the open column, so a refresh keeps them. */
    openRows?: readonly ViewerRow[];
    /** Extra rows added to the closed column, so a refresh keeps them. */
    closedRows?: readonly ViewerRow[];
    /** The in-progress fixture ticket is assigned and has no session link. */
    inProgressAssigned?: boolean;
    sessionKey?: string;
    autoCollapseEmpty?: boolean;
    emptyColumnMode?: "show" | "collapse" | "hide";
    noTickets?: boolean;
    noWorkspace?: boolean;
    snapshotPollIntervalMs?: number;
    startupPreflight?: {
      check(workspaceId: string, refresh: boolean): Promise<FactoryStartupPreflightResult>;
    };
    storeBootstrap?: {
      create(): Promise<import("../../../src/shared/store-bootstrap.ts").FactoryStoreBootstrapResult>;
      recovery?: import("../../lib/workboard/bootstrap-recovery.ts").BootstrapRecoveryOptions;
    };
    /** Working directory the ticket declares in its metadata. */
    workdir?: string;
    /** Recorded git worktree and its branch. */
    worktree?: string;
    worktreeBranch?: string;
    worktreeMode?: "managed";
    repository?: string;
    /** Answer for the worktree verifier; defaults to a usable checkout. */
    worktreeInspection?: { ok: boolean; detail?: string };
    worktreeInspectionError?: string;
    deliveryStatusError?: string;
    integrationPreviewError?: string;
    /** Make the first row an epic by native issue type. */
    epic?: boolean;
    /** Keep the second issue read pending, to observe the loading state. */
    holdIssuesRead?: boolean;
    /** Scheduler capability advertised by the workspace read. */
    scheduler?: { enabled: boolean; capacity: number; pollIntervalMs: number };
    /** Initial authoritative scheduler state, to simulate another client. */
    schedulerInitial?: Record<string, unknown>;
    /** Body text the issue read returns; changing it simulates new content. */
    description?: string;
    /** Native status per ticket id; mutating it between refreshes moves a ticket. */
    status?: Record<string, string>;
    /** Rows the store lists beyond the fixture; mutating it lists a ticket later. */
    extraRows?: readonly ViewerRow[];
    /** Native notes the issue read returns; append-only on write. */
    notes?: string;
    /** Epic breakdown the issue read returns; absent means a leaf ticket. */
    children?: readonly {
      id: string;
      title: string;
      status: string;
      issueType: string;
      priority: number;
    }[];
    /** Parent the first row declares, so the drawer offers a reference to it. */
    parentId?: string;
    /** Relations the issue read reports for the open ticket. */
    related?: readonly { id: string; title: string }[];
    /**
     * Factory the read can answer for, beyond the open one. This is how an off-board
     * relation or parent becomes real data instead of a guessed card.
     */
    linked?: Record<
      string,
      { title?: string; status?: string; issueType?: string; priority?: number }
    >;
    /** Factory the store refuses, to exercise the failed-link path. */
    missingIssues?: readonly string[];
    /**
     * Factory the read answers once and then reports as gone: a link can open the
     * row, but the drawer body finds the record removed meanwhile.
     */
    goneAfterFirstRead?: readonly string[];
    /** Factory whose body read stays pending until `releaseIssue` answers it. */
    holdIssueIds?: readonly string[];
    /**
     * Fail the children read with this code. Mutable on purpose: a test can make
     * the store recover without remounting the page.
     */
    childrenError?: string;
    promptActions?: readonly { icon?: string; title: string; text: string; confirm: boolean }[];
    promptActionsCapability?: readonly { icon?: string; title: string; text: string; confirm: boolean }[];
    /** A session-linked ticket the listing reports, with its live run state. */
    liveSession?: { hasActiveRun?: boolean; status?: string };
    /** Explicit session rows the listing returns, for the cleanup action. */
    sessionRows?: readonly Record<string, unknown>[];
    /** Session keys whose deletion the Gateway refuses, for partial failures. */
    failSessionDeletes?: readonly string[];
    /** Comment thread the comments read returns; defaults to the shared fixture. */
    comments?: readonly { id: string; author?: string; text: string; createdAt: string }[];
  } = {},
) {
  const fixture = factoryTestHost();
  const { host } = fixture;
  if (options.sessionRows) {
    host.sessions.observe.mockImplementation((_query, listener) => {
      listener({
        result: { sessions: options.sessionRows ?? [], hasMore: false },
        loading: false,
        error: null,
      });
      return { refresh: vi.fn(async () => undefined), dispose: vi.fn() };
    });
  }
  fixture.connection.connected = true;
  const calls: string[] = [];
  const reads: string[] = [];
  let workspaceListHold: Promise<void> | undefined;
  let releaseWorkspaceList: (() => void) | undefined;
  let unavailableWorkspaceReads = 0;
  // The departure archive guard re-reads the linked session (ob-3i5.95); this
  // map lets the fixture answer and reflect an archive like the Gateway does.
  const sessionRows = new Map<string, Record<string, unknown>>();
  const describedRow = (key: string) => {
    const existing = sessionRows.get(key);
    if (existing) return existing;
    const created = {
      key,
      sessionId: `sid-${key}`,
      archived: false,
      hasActiveRun: false,
      status: "done",
      lastActivityAt: 1,
    };
    sessionRows.set(key, created);
    return created;
  };
  // The Gateway-owned scheduler: intent lives here, not in the page loop.
  let schedulerState: Record<string, unknown> = {
    state: options.scheduler?.enabled === true ? "idle" : "disabled",
    reason: options.scheduler?.enabled === true ? "not started" : "scheduler.enabled is false",
    capacity: options.scheduler?.capacity ?? 2,
    tracked: 0,
    pending: 0,
    availableSlots: options.scheduler?.capacity ?? 2,
    heldByOtherInstances: 0,
    reservations: 0,
    launches: 0,
    failures: 0,
    ...(options.scheduler?.enabled === true
      ? { automation: { state: "declared", id: "sched", enabled: true } }
      : {}),
    ...options.schedulerInitial,
  };
  let issueReads = 0;
  const firstReads = new Set<string>();
  const heldReads = new Map<string, (payload: unknown) => void>();
  const issuePayload = (issueId: string, description?: string) => {
    const linked = options.linked?.[issueId];
    return {
      schemaVersion: 1,
      workspaceId: "alpha",
      issue: {
        ...row(issueId, {
          title: linked?.title ?? (issueId === "a1" ? "Ready ticket" : `Ticket ${issueId}`),
          ...(issueId === "a1" && options.status?.a1 ? { status: options.status.a1 } : {}),
          ...(linked?.status ? { status: linked.status } : {}),
          ...(linked?.issueType ? { issueType: linked.issueType } : {}),
          ...(linked?.priority !== undefined ? { priority: linked.priority } : {}),
          // The live row is what Start guards on: it must carry the assignment
          // and working directory the snapshot shows, not only the board copy.
          ...(options.assigned ? { assignee: "programador" } : {}),
          ...(issueId === "a2" && options.inProgressAssigned
            ? { assignee: "programador" }
            : {}),
          ...(issueId === "a2" ? { status: "in_progress" } : {}),
          ...(options.sessionKey ? { sessionKey: options.sessionKey } : {}),
          ...(options.workdir ? { workdir: options.workdir } : {}),
          ...(options.worktree ? { worktree: options.worktree } : {}),
          ...(options.worktreeBranch ? { worktreeBranch: options.worktreeBranch } : {}),
          ...(options.worktreeMode ? { worktreeMode: options.worktreeMode } : {}),
          ...(options.repository ? { repository: options.repository } : {}),
        }),
        description: description ?? options.description ?? "Ticket description from the store",
        acceptanceCriteria: "Ticket acceptance from the store",
        ...(options.notes !== undefined ? { notes: options.notes } : {}),
        related: options.related ?? [{ id: "ob-parent", title: "Parent ticket" }],
      },
    };
  };
  const commentList = [
    {
      id: "c1",
      author: "programador",
      text: "A comment from the store",
      createdAt: "2026-11-17T10:00:00Z",
    },
    {
      id: "c2",
      author: "programador",
      text: "PROGRESS: TEXT: parser done, tests green",
      createdAt: "2026-11-17T11:00:00Z",
    },
    {
      id: "c3",
      author: "programador",
      text: [
        "PROGRESS: BLOCKED: TEXT: no tengo acceso a Kubernetes",
        "PROGRESS: BLOCKED: QUESTION: archive kubeconfig a usar?",
      ].join("\n"),
      createdAt: "2026-11-17T12:00:00Z",
    },
  ];
  host.request = vi.fn(async (method: string, params?: unknown) => {
    calls.push(method);
    if (method === "factory.viewer.workspaces.list") {
      if (unavailableWorkspaceReads > 0) {
        unavailableWorkspaceReads -= 1;
        throw Object.assign(new Error("The plugin instance is unavailable while reloading"), {
          code: "UNAVAILABLE",
        });
      }
      const held = workspaceListHold;
      workspaceListHold = undefined;
      if (held) await held;
      return {
        schemaVersion: 1,
        workspaces: options.noWorkspace ? [] : [{ id: "alpha" }],
        writes: { enabled: writes.enabled, allowDelete: writes.allowDelete === true },
        ...(options.scheduler ? { scheduler: options.scheduler } : {}),
        ...(options.snapshotPollIntervalMs
          ? { snapshot: { pollIntervalMs: options.snapshotPollIntervalMs } }
          : {}),
        prompts: { actions: options.promptActionsCapability ?? [] },
      };
    }
    if (method === "factory.viewer.snapshot.read") return snapshot(options);
    if (method === "factory.viewer.snapshot.refresh") {
      return { schemaVersion: 1, workspaceId: "alpha" };
    }
    if (method === "factory.write.issue.update") {
      const patch = (params as { patch?: Record<string, unknown> } | undefined)?.patch ?? {};
      if (typeof patch.worktree === "string") {
        options.worktree = patch.worktree;
        options.worktreeBranch =
          patch.worktree === ""
            ? undefined
            : typeof patch.worktreeBranch === "string"
              ? patch.worktreeBranch
              : options.worktreeBranch;
      }
      return { schemaVersion: 1, result: null };
    }
    if (method === "factory.write.ticket.phaseDispatch") {
      const phase = (params as { phase?: unknown } | undefined)?.phase;
      const ticketId = (params as { ticketId?: unknown } | undefined)?.ticketId;
      const active = options.liveSession?.hasActiveRun === true ||
        options.sessionRows?.some((session) =>
          session.hasActiveRun === true &&
          (session.pluginExtensions as Array<{ value?: { ticketId?: string } }> | undefined)
            ?.some((extension) => extension.value?.ticketId === ticketId)
        );
      if (active) return {
        state: "failed", code: "SESSION_ACTIVE", reason: "The agent is still responding",
      };
      if (!(options.assigned || options.inProgressAssigned) && (phase === "action" || phase === "discussion")) {
        return { state: "failed", code: "UNASSIGNED", reason: `Assign the ticket first: ${String(ticketId)}` };
      }
      return { state: "accepted", sessionKey: options.liveSession ? "agent:programador:live" : "agent:new", resolution: "created" };
    }
    if (method.startsWith("factory.write.")) return { schemaVersion: 1, result: null };
    if (method === "factory.viewer.worktrees.source") {
      return { schemaVersion: 1, workspaceId: "alpha", cwd: options.repository ?? "/srv/project" };
    }
    if (method === "factory.viewer.worktrees.inspect") {
      if (options.worktreeInspectionError) {
        throw Object.assign(new Error(options.worktreeInspectionError), { code: "BUSY" });
      }
      return {
        schemaVersion: 1,
        workspaceId: "alpha",
        path: options.worktree ?? "",
        ...(options.worktreeInspection ?? { ok: true }),
      };
    }
    if (method === "factory.viewer.delivery.status") {
      if (options.deliveryStatusError) {
        throw Object.assign(new Error(options.deliveryStatusError), { code: "BUSY" });
      }
      return {
        schemaVersion: 1,
        workspaceId: "alpha",
        issueId: "a1",
        headSha: "1111111111111111111111111111111111111111",
        blockers: [],
        diagnostics: [],
        legacy: false,
      };
    }
    if (method === "factory.viewer.delivery.integration.preview") {
      if (options.integrationPreviewError) {
        throw Object.assign(new Error(options.integrationPreviewError), { code: "BUSY" });
      }
      return { implementationAlreadyPresent: false };
    }
    if (method === "factory.viewer.issues.comments") {
      return {
        schemaVersion: 1,
        workspaceId: "alpha",
        comments: options.comments ?? commentList,
      };
    }
    if (method === "factory.viewer.issues.children") {
      return {
        schemaVersion: 1,
        workspaceId: "alpha",
        children: options.children ?? [],
        ...(options.childrenError
          ? { childrenError: { code: options.childrenError, message: "refused" } }
          : {}),
      };
    }
    if (method === "factory.viewer.issues.read") {
      const issueId = (params as { issueId?: string } | undefined)?.issueId ?? "a1";
      reads.push(issueId);
      if (options.holdIssuesRead) {
        issueReads += 1;
        if (issueReads > 1) return new Promise(() => undefined);
      }
      if (options.holdIssueIds?.includes(issueId)) {
        return new Promise((resolve) => {
          heldReads.set(issueId, resolve);
        });
      }
      if (options.goneAfterFirstRead?.includes(issueId) && firstReads.has(issueId)) {
        throw Object.assign(new Error("Issue not found"), { code: "NOT_FOUND" });
      }
      firstReads.add(issueId);
      if (options.missingIssues?.includes(issueId)) {
        throw Object.assign(new Error("Issue not found"), { code: "NOT_FOUND" });
      }
      return issuePayload(issueId);
    }
    if (method === "sessions.list") {
      if (options.sessionRows) {
        return { sessions: options.sessionRows, hasMore: false };
      }
      if (options.liveSession) {
        return {
          sessions: [{
            key: "agent:programador:live",
            ...(options.liveSession.hasActiveRun !== undefined
              ? { hasActiveRun: options.liveSession.hasActiveRun }
              : {}),
            ...(options.liveSession.status ? { status: options.liveSession.status } : {}),
            pluginExtensions: [{
              pluginId: "factory",
              namespace: "ticket",
              value: {
                schemaVersion: 1,
                workspaceId: "alpha",
                ticketId: "a1",
                launchSource: "manual",
                startedAt: "",
              },
            }],
          }],
          hasMore: false,
        };
      }
      return { sessions: [], hasMore: false };
    }
    if (method === "sessions.create") return { sessionKey: "agent:new" };
    if (method === "sessions.send") return { ok: true };
    if (method === "sessions.pluginPatch") return { ok: true };
    if (method === "chat.send") return { ok: true };
    if (method === "sessions.describe") {
      const key = (params as { key?: string } | undefined)?.key ?? "";
      return { session: { ...describedRow(key) } };
    }
    if (method === "sessions.patch") {
      const patch = params as { key?: string; archived?: boolean };
      // Both the departure guard and the cleanup action reach this patch; the
      // fixture reflects an archive so a re-read can confirm it.
      if (patch.archived === true) describedRow(patch.key ?? "").archived = true;
      return { ok: true };
    }
    if (method === "sessions.delete") {
      const key = (params as { key?: string } | undefined)?.key ?? "";
      if (options.failSessionDeletes?.includes(key)) {
        throw new Error("the session changed before deletion");
      }
      return { ok: true, key, deleted: true, archived: [] };
    }
    if (method === "agents.list") {
      return { defaultId: "main", mainKey: "main", scope: "per-sender", agents: [{ id: "main" }, { id: "programador" }] };
    }
    if (method === "factory.scheduler.status") {
      return { schemaVersion: 1, workspaceId: "alpha", scheduler: schedulerState };
    }
    if (method === "factory.scheduler.start") {
      const fields = (params ?? {}) as Record<string, unknown>;
      schedulerState = {
        ...schedulerState,
        state: "blocked",
        reason: "api.runtime.gateway.request is restricted to trusted plugins",
        workspaceId: fields.workspaceId,
        boardFilter: fields.boardFilter,
      };
      return { schemaVersion: 1, workspaceId: "alpha", scheduler: schedulerState };
    }
    if (method === "factory.scheduler.pause") {
      schedulerState = { ...schedulerState, state: "paused", reason: "paused" };
      return { schemaVersion: 1, workspaceId: "alpha", scheduler: schedulerState };
    }
    throw new Error(`unexpected ${method}`);
  }) as typeof host.request;
  Object.assign(host.agents, { rows: [{ id: "programador" }], defaultId: "programador" });

  const transport = createSnapshotTransport({
    call: (method, params) =>
      (host as unknown as ControlUiHost).request(method, (params ?? {}) as Record<string, unknown>),
    ttlMs: 0,
  });
  const factory = createFactoryCapability();
  if (options.startupPreflight) factory.state.workspaceId = "alpha";
  const container = document.createElement("div");
  document.body.append(container);
  const context = createViewContext<Readonly<Record<string, string>>>(host, {}, true);
  const mounted = createFactoryPage(factory, vi.fn(), {
    requestTransport: transport,
    canWrite: writes.enabled,
    // Creation follows the capability, exactly like browser/index.ts.
    canCreate: writes.enabled,
    emptyColumnMode: options.emptyColumnMode ?? (options.autoCollapseEmpty ? "collapse" : "show"),
    snapshotPollIntervalMs: options.snapshotPollIntervalMs,
    ...(options.startupPreflight ? { startupPreflight: options.startupPreflight } : {}),
    ...(options.storeBootstrap ? { storeBootstrap: options.storeBootstrap } : {}),
    ...(options.noWorkspace !== undefined
      ? {
          stores: {
            list: (refresh?: boolean) => transport.workspaces({ refresh }),
            select: (workspaceId: string) => transport.selectWorkspace(workspaceId),
          },
        }
      : {}),
    promptActions: options.promptActionsCapability ?? [],
    ...(options.scheduler ? { scheduler: options.scheduler } : {}),
  })(container, context);

  onTestFinished(() => {
    mounted?.dispose?.();
    factory.dispose();
    container.remove();
  });

  const releaseIssue = (issueId: string, description: string) => {
    const resolve = heldReads.get(issueId);
    heldReads.delete(issueId);
    resolve?.(issuePayload(issueId, description));
  };

  return {
    container,
    factory,
    calls,
    reads,
    transport,
    fixture,
    releaseIssue,
    setSchedulerState(patch: Record<string, unknown>) {
      schedulerState = { ...schedulerState, ...patch };
    },
    configureWorkspace(unavailableReads = 0) {
      options.noWorkspace = false;
      unavailableWorkspaceReads = unavailableReads;
    },
    removeWorkspace() {
      options.noWorkspace = true;
    },
    holdNextWorkspaceList() {
      workspaceListHold = new Promise<void>((resolve) => {
        releaseWorkspaceList = resolve;
      });
    },
    releaseWorkspaceList() {
      releaseWorkspaceList?.();
      releaseWorkspaceList = undefined;
    },
    setConnected(connected: boolean) {
      fixture.connection.connected = connected;
      mounted.update?.(context);
    },
  };
}

describe("reused Workboard page over the factory transport", () => {
  it("shows setup guidance without a workspace and recovers on refresh", async () => {
    const check = vi.fn(async () => ({
      ok: true as const,
      workspaceId: "alpha",
      checkedAt: "2026-12-02T10:00:00.000Z",
      cached: false,
      bdVersion: "1.3.4",
      doltVersion: "2.6.0",
    }));
    const { container, calls, factory, configureWorkspace } = mountReusedPage(
      { enabled: false },
      { noWorkspace: true, startupPreflight: { check } },
    );

    await settle(() => expect(container.querySelector(".factory-preflight--failed")?.textContent)
      .toContain("No Factory workspace is configured"));
    expect(container.querySelector(".factory-preflight__settings")).not.toBeNull();
    expect(check).not.toHaveBeenCalled();
    expect(calls).not.toContain("factory.viewer.snapshot.read");

    configureWorkspace();
    (container.querySelector(".factory-refresh") as HTMLButtonElement).click();
    await settle(() => expect(factory.state.loaded).toBe(true));
    expect(check).toHaveBeenCalledWith("alpha", expect.any(Boolean));
    expect(container.querySelector(".factory-preflight--failed")).toBeNull();
    expect(container.textContent).toContain("Ready ticket");
  });

  it("preserves setup guidance across repeated empty workspace refreshes", async () => {
    const mounted = mountReusedPage({ enabled: false }, { noWorkspace: true });
    const setup = () => mounted.container.querySelector(".factory-preflight--failed");

    await settle(() => expect(setup()?.textContent).toContain("No Factory workspace is configured"));
    const firstRead = mounted.calls.filter(
      (method) => method === "factory.viewer.workspaces.list",
    ).length;

    for (let attempt = 1; attempt <= 2; attempt += 1) {
      (mounted.container.querySelector(".factory-refresh") as HTMLButtonElement).click();
      await settle(() => {
        expect(mounted.calls.filter(
          (method) => method === "factory.viewer.workspaces.list",
        ).length).toBeGreaterThanOrEqual(firstRead + attempt);
        expect(setup()?.textContent).toContain("No Factory workspace is configured");
      });
    }
  });

  it("keeps setup guidance visible while reconnect reconciliation is pending", async () => {
    const mounted = mountReusedPage({ enabled: false }, { noWorkspace: true });
    const setup = () => mounted.container.querySelector(".factory-preflight--failed");

    await settle(() => expect(setup()).not.toBeNull());
    mounted.holdNextWorkspaceList();
    mounted.setConnected(false);
    mounted.setConnected(true);

    await settle(() => expect(setup()?.textContent).toContain("No Factory workspace is configured"));

    mounted.releaseWorkspaceList();
    await settle(() => expect(setup()?.textContent).toContain("No Factory workspace is configured"));
  });

  it("reconciles a late empty workspace list to the setup diagnostic", async () => {
    const mounted = mountReusedPage({ enabled: false }, { noWorkspace: false });
    await settle(() => expect(mounted.factory.state.loaded).toBe(true));
    const snapshotReads = mounted.calls.filter(
      (method) => method === "factory.viewer.snapshot.read",
    ).length;

    mounted.removeWorkspace();
    (mounted.container.querySelector(".factory-refresh") as HTMLButtonElement).click();

    await settle(() => expect(
      mounted.container.querySelector(".factory-preflight--failed")?.textContent,
    ).toContain("No Factory workspace is configured"));
    expect(mounted.factory.state.loaded).toBe(false);
    expect(mounted.calls.filter(
      (method) => method === "factory.viewer.snapshot.read",
    )).toHaveLength(snapshotReads);
  });

  it("creates and loads the default store from the first-run setup action", async () => {
    const create = vi.fn(async () => ({
      ok: true as const,
      state: "created" as const,
      workspaceId: "default",
      boardReadable: true as const,
    }));
    const mounted = mountReusedPage(
      { enabled: false },
      { noWorkspace: true, storeBootstrap: { create } },
    );

    await settle(() => expect(mounted.container.querySelector(".factory-preflight__bootstrap"))
      .not.toBeNull());
    (mounted.container.querySelector(".factory-preflight__bootstrap") as HTMLButtonElement).click();

    // The config reload makes the authoritative list change; the test fixture
    // mirrors that boundary after the accepted Gateway operation.
    mounted.configureWorkspace();
    await settle(() => expect(mounted.factory.state.loaded).toBe(true));
    expect(create).toHaveBeenCalledOnce();
    expect(mounted.container.textContent).toContain("Ready ticket");
  });

  it("keeps a committed bootstrap recovering through delayed plugin reads", async () => {
    const create = vi.fn(async () => ({
      ok: true as const,
      state: "adopted" as const,
      workspaceId: "default",
      boardReadable: true as const,
    }));
    const mounted = mountReusedPage(
      { enabled: false },
      {
        noWorkspace: true,
        storeBootstrap: {
          create,
          recovery: { timeoutMs: 100, initialDelayMs: 1, maxDelayMs: 1 },
        },
      },
    );

    await settle(() => expect(mounted.container.querySelector(".factory-preflight__bootstrap"))
      .not.toBeNull());
    (mounted.container.querySelector(".factory-preflight__bootstrap") as HTMLButtonElement).click();
    await settle(() => expect(mounted.container.querySelector(".factory-preflight--checking")
      ?.textContent).toContain("The default store was created"));
    mounted.configureWorkspace(5);

    await vi.advanceTimersByTimeAsync(10);
    await settle(() => expect(mounted.factory.state.loaded).toBe(true));
    expect(create).toHaveBeenCalledOnce();
    expect(mounted.container.querySelector(".factory-preflight--failed")).toBeNull();
    expect(mounted.container.textContent).toContain("Ready ticket");
  });

  it("renders startup preflight progress before reading cards", async () => {
    let resolve!: (result: FactoryStartupPreflightResult) => void;
    const check = vi.fn(() => new Promise<FactoryStartupPreflightResult>((next) => {
      resolve = next;
    }));
    const { container, calls, factory } = mountReusedPage(
      { enabled: false },
      { startupPreflight: { check } },
    );
    await settle(() => expect(container.querySelector(".factory-preflight--checking")).not.toBeNull());
    expect(calls).not.toContain("factory.viewer.snapshot.read");
    resolve({
      ok: true,
      workspaceId: "alpha",
      checkedAt: "2026-12-02T10:00:00.000Z",
      cached: false,
      bdVersion: "1.3.4",
      doltVersion: "2.6.0",
    });
    await settle(() => expect(factory.state.loaded).toBe(true));
  });

  it("shows actionable startup failures before the first snapshot read", async () => {
    const check = vi.fn()
      .mockResolvedValueOnce({
      ok: false,
      workspaceId: "alpha",
      checkedAt: "2026-12-02T10:00:00.000Z",
      error: {
        code: "dolt_missing",
        message: "Dolt is not installed. Please download it from https://docs.dolthub.com/introduction/installation",
        helpUrl: "https://docs.dolthub.com/introduction/installation",
      },
    })
      .mockResolvedValue({
        ok: true,
        workspaceId: "alpha",
        checkedAt: "2026-12-02T10:00:01.000Z",
        cached: false,
        bdVersion: "1.3.4",
        doltVersion: "2.6.0",
      });
    const { container, calls, factory } = mountReusedPage(
      { enabled: false },
      { startupPreflight: { check } },
    );
    await settle(() => expect(container.querySelector(".factory-preflight--failed")).not.toBeNull());
    const failure = container.querySelector(".factory-preflight--failed");
    expect(failure?.textContent).toContain("Dolt is not installed");
    expect(failure?.textContent).toContain("https://docs.dolthub.com/introduction/installation");
    expect(failure?.querySelector("a")?.getAttribute("href")).toBe(
      "https://docs.dolthub.com/introduction/installation",
    );
    expect(failure?.querySelector<HTMLAnchorElement>(".factory-preflight__settings")?.getAttribute("href"))
      .toBe("/settings/plugins/factory?view=settings");
    expect(failure?.querySelector(".factory-preflight__settings")?.textContent)
      .toContain("Plugin settings");
    expect(failure?.textContent).not.toContain("After fixing the problem");
    expect(calls).not.toContain("factory.viewer.snapshot.read");
    expect(check).toHaveBeenCalledTimes(1);
    (container.querySelector(".factory-refresh") as HTMLButtonElement).click();
    await settle(() => expect(factory.state.loaded).toBe(true));
    expect(check).toHaveBeenCalledTimes(2);
    expect(container.querySelector(".factory-preflight--failed")).toBeNull();
  });

  it("reuses successful preflight on focus and repeats it only for manual refresh", async () => {
    const check = vi.fn(async () => ({
      ok: true as const,
      workspaceId: "alpha",
      checkedAt: "2026-12-02T10:00:00.000Z",
      cached: false,
      bdVersion: "1.3.4",
      doltVersion: "2.6.0",
    }));
    const { container, factory } = mountReusedPage(
      { enabled: false },
      { startupPreflight: { check } },
    );
    await settle(() => expect(factory.state.loaded).toBe(true));
    window.dispatchEvent(new Event("focus"));
    await settle(() => expect(check).toHaveBeenCalledTimes(1));
    (container.querySelector(".factory-refresh") as HTMLButtonElement).click();
    await settle(() => expect(check).toHaveBeenCalledTimes(2));
    expect(check).toHaveBeenLastCalledWith("alpha", true);
  });

  it("keeps one non-flow refresh indicator active through preflight and card refresh", async () => {
    const preflight = Promise.withResolvers<FactoryStartupPreflightResult>();
    const ready: FactoryStartupPreflightResult = {
      ok: true,
      workspaceId: "alpha",
      checkedAt: "2026-12-02T10:00:00.000Z",
      cached: false,
      bdVersion: "1.3.4",
      doltVersion: "2.6.0",
    };
    const check = vi.fn()
      .mockResolvedValueOnce(ready)
      .mockImplementationOnce(() => preflight.promise);
    const { container, factory, fixture } = mountReusedPage(
      { enabled: false },
      { startupPreflight: { check } },
    );
    await settle(() => expect(factory.state.loaded).toBe(true));

    const request = vi.mocked(fixture.host.request);
    const originalRequest = request.getMockImplementation()!;
    const cardRead = Promise.withResolvers<unknown>();
    let holdCardRead = false;
    request.mockImplementation(async (method, params) => {
      if (holdCardRead && method === "factory.viewer.snapshot.read") {
        await cardRead.promise;
      }
      return originalRequest(method, params);
    });

    const board = container.querySelector(".factory-board");
    expect(board).not.toBeNull();
    const refresh = container.querySelector<HTMLButtonElement>(".factory-refresh")!;
    holdCardRead = true;
    refresh.click();

    await settle(() => expect(container.querySelector(".factory-refresh-progress")).not.toBeNull());
    expect(container.querySelector(".factory-preflight--checking")).toBeNull();
    expect(container.querySelector(".factory-board")).toBe(board);
    expect(container.querySelector(".factory-refresh-progress")?.closest(".factory-sticky-controls"))
      .not.toBeNull();
    expect(refresh.disabled).toBe(true);
    expect(refresh.getAttribute("aria-busy")).toBe("true");
    expect(container.querySelector(".factory-board-viewport")?.getAttribute("aria-busy")).toBe("true");

    preflight.resolve(ready);
    await settle(() => expect(factory.state.loading).toBe(true));
    expect(container.querySelector(".factory-refresh-progress")).not.toBeNull();
    expect(container.querySelector(".factory-preflight--checking")).toBeNull();

    cardRead.resolve(undefined);
    await settle(() => expect(factory.state.refreshing).toBe(false));
    expect(container.querySelector(".factory-refresh-progress")).toBeNull();
    expect(refresh.disabled).toBe(false);
  });

  it("keeps loaded cards visible and toasts a refresh preflight failure", async () => {
    const check = vi.fn()
      .mockResolvedValueOnce({
        ok: true,
        workspaceId: "alpha",
        checkedAt: "2026-12-02T10:00:00.000Z",
        cached: false,
        bdVersion: "1.3.4",
        doltVersion: "2.6.0",
      })
      .mockResolvedValueOnce({
        ok: false,
        workspaceId: "alpha",
        checkedAt: "2026-12-02T10:00:01.000Z",
        error: { code: "dolt_missing", message: "Dolt is temporarily unavailable" },
      });
    const { container, factory } = mountReusedPage(
      { enabled: false },
      { startupPreflight: { check } },
    );
    await settle(() => expect(factory.state.loaded).toBe(true));

    (container.querySelector(".factory-refresh") as HTMLButtonElement).click();
    await settle(() => expect(container.querySelector(".toast--error")?.textContent)
      .toContain("Dolt is temporarily unavailable"));

    expect(factory.state.loaded).toBe(true);
    expect(container.querySelector(".factory-board")).not.toBeNull();
    expect(container.querySelector(".factory-preflight--checking")).toBeNull();
    expect(container.querySelector(".factory-preflight--failed")).toBeNull();
    expect(container.querySelector(".factory-refresh-progress")).toBeNull();
  });

  it("renders ticket cards in the mapped columns", async () => {
    const { container, factory } = mountReusedPage();

    await settle(() => expect(factory.state.loaded).toBe(true));

    expect(container.textContent).toContain("Ready ticket");
    expect(container.textContent).toContain("Running ticket");
    expect(container.textContent).toContain("Done ticket");
    // Columns come from the presentation vocabulary, not from bd status names.
    expect(container.textContent).not.toContain("in_progress");
  });

  it("periodically reconciles the mounted board without a change event", async () => {
    const options = {
      snapshotPollIntervalMs: 5_000,
      status: { a1: "open" } as Record<string, string>,
    };
    const { container, factory, calls } = mountReusedPage({ enabled: false }, options);
    await settle(() => expect(factory.state.loaded).toBe(true));
    options.status.a1 = "blocked";

    await vi.advanceTimersByTimeAsync(5_000);
    await settle(() => expect(container.querySelector('.factory-column--blocked [data-card-id="a1"]'))
      .not.toBeNull());

    expect(
      container.querySelector(".factory-column--blocked .factory-column__count")?.textContent,
    ).toBe("1");
    expect(container.querySelector('.factory-column--open [data-card-id="a1"]')).toBeNull();
    expect(calls.filter((method) => method === "factory.viewer.snapshot.read").length)
      .toBeGreaterThan(1);
    expect(calls).not.toContain("factory.viewer.snapshot.refresh");
  });

  it("moves a stale ticket to Closed on the accepted manual refresh", async () => {
    const options = {
      status: { a1: "ready_to_integrate" } as Record<string, string>,
    };
    const { container, factory, calls } = mountReusedPage({ enabled: false }, options);
    await settle(() => expect(factory.state.loaded).toBe(true));
    expect(
      container.querySelector('.factory-column--ready_to_integrate [data-card-id="a1"]'),
    ).not.toBeNull();

    options.status.a1 = "closed";
    (container.querySelector(".factory-refresh") as HTMLElement).click();
    await settle(() =>
      expect(container.querySelector('.factory-column--closed [data-card-id="a1"]')).not.toBeNull(),
    );

    expect(
      container.querySelector('.factory-column--ready_to_integrate [data-card-id="a1"]'),
    ).toBeNull();
    expect(calls).toContain("factory.viewer.snapshot.refresh");
  });

  it.each(["running", "done"])("keeps the focused %s session off unrelated board cards", async (status) => {
    const { container, factory, fixture } = mountReusedPage({ enabled: false }, {
      assigned: true,
      inProgressAssigned: true,
    });
    await settle(() => expect(factory.state.loaded).toBe(true));
    const session = {
      key: "agent:programador:focused",
      displayName: "a1 · Focused session",
      status,
      hasActiveRun: status === "running",
      pluginExtensions: ticketExtension("a1", "alpha"),
    };
    fixture.host.sessions.observe.mockImplementation((_query, listener) => {
      listener({
        result: { sessions: [session], hasMore: false, totalCount: 1 },
        loading: false,
        error: null,
      });
      return { refresh: vi.fn(async () => {}), dispose: vi.fn() };
    });
    (container.querySelector(".factory-card") as HTMLElement).click();
    await settle(() =>
      expect(container.querySelector(".factory-card__session-name")?.textContent)
        .toContain(session.displayName),
    );
    const names = [...container.querySelectorAll(".factory-card__session-name")];
    expect(names.filter((node) => node.textContent?.includes(session.displayName))).toHaveLength(1);
  });

  it("reads only through the viewer surface", async () => {
    const { factory, calls } = mountReusedPage();
    await settle(() => expect(factory.state.loaded).toBe(true));

    expect(calls).toContain("factory.viewer.workspaces.list");
    expect(calls).toContain("factory.viewer.snapshot.read");
    const factoryCalls = calls.filter((method) => method.startsWith("factory."));
    expect(factoryCalls.every((method) => method.startsWith("factory.viewer."))).toBe(true);
    expect(factoryCalls).not.toContain("factory.cards.list");
  });

  it("renders no write affordance while the surface is read-only", async () => {
    const { container, factory } = mountReusedPage();
    await settle(() => expect(factory.state.loaded).toBe(true));

    const labels = [...container.querySelectorAll("button")].map((button) =>
      (button.getAttribute("aria-label") ?? button.textContent ?? "").toLowerCase(),
    );
    for (const forbidden of ["new card", "start agents", "delete", "archive"]) {
      expect(labels.some((label) => label.includes(forbidden))).toBe(false);
    }
  });


  it("renders the reference toolbar and filter bar with ticket vocabulary", async () => {
    const { container, factory } = mountReusedPage();
    await settle(() => expect(factory.state.loaded).toBe(true));

    expect(container.querySelector(".factory-toolbar")).not.toBeNull();
    // The search starts collapsed as a trigger and expands into the field.
    expect(container.querySelector(".factory-search-control")).not.toBeNull();
    expect(container.querySelector(".factory-search-trigger")).not.toBeNull();

    const tabs = [...container.querySelectorAll(".factory-status-tabs button")].map((tab) =>
      (tab.textContent ?? "").trim(),
    );
    expect(tabs.join(" ")).toMatch(/All/);
    expect(tabs.join(" ")).toMatch(/Open/);
    expect(tabs.join(" ")).toMatch(/In progress/);
    expect(tabs.join(" ")).toMatch(/Closed/);
    // Never the native status names.
    // The tab labels are the human status names, never the raw identifiers.
    expect(tabs.join(" ")).not.toMatch(/in_progress|deferred|pinned|hooked/);

    // Every tab is a real, focusable button inside a named group.
    const buttons = [...container.querySelectorAll<HTMLButtonElement>(".factory-status-tabs button")];
    expect(buttons.length).toBeGreaterThan(0);
    for (const button of buttons) {
      expect(button.tagName).toBe("BUTTON");
      button.focus();
      expect(document.activeElement).toBe(button);
    }
    expect(container.querySelector(".factory-status-tabs")?.getAttribute("aria-label")).toBeTruthy();
  });


  it("filters the board when a status tab is selected", async () => {
    const { container, factory } = mountReusedPage();
    await settle(() => expect(factory.state.loaded).toBe(true));
    expect(container.textContent).toContain("Ready ticket");

    const doneTab = [...container.querySelectorAll<HTMLButtonElement>(".factory-status-tabs button")].find(
      (tab) => (tab.textContent ?? "").trim().startsWith("Closed"),
    );
    expect(doneTab, "Closed tab").toBeDefined();
    doneTab!.click();
    await settle(() => expect(factory.state.loaded).toBe(true));

    expect(container.textContent).toContain("Done ticket");
    expect(container.textContent).not.toContain("Ready ticket");
  });

  it("refreshes the board through the refresh control", async () => {
    const { container, factory, calls } = mountReusedPage();
    await settle(() => expect(factory.state.loaded).toBe(true));

    const readsBefore = calls.filter((method) => method === "factory.viewer.snapshot.read").length;
    const refresh = container.querySelector<HTMLButtonElement>(".factory-refresh");
    expect(refresh, "refresh control").not.toBeNull();
    refresh!.click();
    await settle(() => expect(factory.state.loaded).toBe(true));

    expect(calls.filter((method) => method === "factory.viewer.snapshot.read").length)
      .toBeGreaterThan(readsBefore);
  });






  it("exposes editable fields in the drawer when writes are enabled", async () => {
    const { container, factory } = mountReusedPage({ enabled: true });
    await settle(() => expect(factory.state.loaded).toBe(true));

    (container.querySelector(".factory-card") as HTMLElement).click();
    await settle(() => expect(container.querySelector(".factory-detail")).not.toBeNull());

    // The ported editors are inputs/textarea only when the card is writable.
    const editable = container.querySelectorAll(".factory-detail input, .factory-detail textarea");
    expect(editable.length).toBeGreaterThan(0);
  });

  it("orders ticket detail tabs and preserves the selected tab", async () => {
    const { container, factory } = mountReusedPage({ enabled: false });
    await settle(() => expect(factory.state.loaded).toBe(true));
    (container.querySelector(".factory-card") as HTMLElement).click();
    await settle(() => expect(container.querySelector(".factory-detail")).not.toBeNull());

    const tabs = [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
    expect(tabs.map((tab) => tab.textContent?.trim())).toEqual([
      "Summary",
      "Progress",
      "Comments",
      "Details",
    ]);
    expect(tabs[0]?.getAttribute("aria-selected")).toBe("true");

    tabs[1]!.click();
    await settle(() => expect(factory.state.detailTab).toBe("progress"));
    expect(tabs[1]?.getAttribute("aria-selected")).toBe("true");
  });

  it("edits a loaded description through accessible tabs without losing its draft", async () => {
    const { container, factory, fixture } = mountReusedPage(
      { enabled: true },
      { description: "First line\n\nMarkdown body" },
    );
    await settle(() => expect(factory.state.loaded).toBe(true));

    (container.querySelector<HTMLButtonElement>(".factory-card__menu-trigger")!).click();
    await settle(() =>
      expect(
        container.querySelector<HTMLButtonElement>('button[aria-label="Edit ticket"]'),
      ).not.toBeNull(),
    );
    container.querySelector<HTMLButtonElement>('button[aria-label="Edit ticket"]')!.click();
    await settle(() =>
      expect(container.querySelector<HTMLTextAreaElement>(".factory-draft__description")?.value).toBe(
        "First line\n\nMarkdown body",
      ),
    );
    expect(
      fixture.host.request.mock.calls.filter(([method]) => method === "factory.viewer.issues.read"),
    ).toHaveLength(1);

    expect(container.querySelectorAll('[role="tab"]')).toHaveLength(4);
    const description = container.querySelector<HTMLTextAreaElement>(".factory-draft__description")!;
    description.value = "Updated Markdown body";
    description.dispatchEvent(new InputEvent("input", { bubbles: true }));
    container.querySelector<HTMLButtonElement>("#factory-card-editor-tab-properties")!.click();
    container.querySelector<HTMLButtonElement>("#factory-card-editor-tab-content")!.click();
    expect(container.querySelector<HTMLTextAreaElement>(".factory-draft__description")?.value).toBe(
      "Updated Markdown body",
    );

    container
      .querySelector<HTMLFormElement>(".factory-card-draft")!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await settle(() => expect(container.querySelector(".factory-card-draft")).toBeNull());
    const update = fixture.host.request.mock.calls.find(
      ([method]) => method === "factory.write.issue.update",
    );
    expect(update?.[1]).toMatchObject({
      workspaceId: "alpha",
      issueId: "a1",
      patch: { description: "Updated Markdown body" },
    });
  });

  it("sets and clears a ticket worktree from the editor and updates the open drawer", async () => {
    const { container, factory, fixture } = mountReusedPage({ enabled: true });
    await settle(() => expect(factory.state.loaded).toBe(true));
    (container.querySelector(".factory-card") as HTMLElement).click();
    await settle(() => expect(container.querySelector(".factory-detail")).not.toBeNull());
    container.querySelector<HTMLButtonElement>("#factory-detail-tab-details")!.click();

    const openEditor = async () => {
      container.querySelector<HTMLButtonElement>(".factory-card__menu-trigger")!.click();
      await settle(() =>
        expect(
          container.querySelector<HTMLButtonElement>('button[aria-label="Edit ticket"]'),
        ).not.toBeNull(),
      );
      container.querySelector<HTMLButtonElement>('button[aria-label="Edit ticket"]')!.click();
      await settle(() =>
        expect(container.querySelector(".factory-card-draft")).not.toBeNull(),
      );
      container.querySelector<HTMLButtonElement>("#factory-card-editor-tab-properties")!.click();
    };
    const submit = () =>
      container
        .querySelector<HTMLFormElement>(".factory-card-draft")!
        .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    const updates = () =>
      fixture.host.request.mock.calls.filter(
        ([method]) => method === "factory.write.issue.update",
      );

    await openEditor();
    const path = container.querySelector<HTMLInputElement>(".factory-draft__worktree")!;
    path.value = "/srv/worktrees/a1";
    path.dispatchEvent(new InputEvent("input", { bubbles: true }));
    const branch = container.querySelector<HTMLInputElement>(".factory-draft__worktree-branch")!;
    branch.value = "ticket/a1";
    branch.dispatchEvent(new InputEvent("input", { bubbles: true }));
    submit();
    await settle(() => expect(container.querySelector(".factory-card-draft")).toBeNull());

    // The editor verified the path through the same Gateway check Start uses.
    const inspection = fixture.host.request.mock.calls.filter(
      ([method]) => method === "factory.viewer.worktrees.inspect",
    );
    expect(inspection.at(-1)?.[1]).toMatchObject({
      workspaceId: "alpha",
      worktree: "/srv/worktrees/a1",
      branch: "ticket/a1",
    });
    expect(updates().at(-1)?.[1]).toMatchObject({
      workspaceId: "alpha",
      issueId: "a1",
      patch: { worktree: "/srv/worktrees/a1", worktreeBranch: "ticket/a1" },
    });
    // The drawer was open behind the editor and updates without reopening.
    await settle(() =>
      expect(container.querySelector("#factory-detail-panel-details")?.textContent).toContain(
        "/srv/worktrees/a1",
      ),
    );
    expect(container.querySelector("#factory-detail-panel-details")?.textContent).toContain("ticket/a1");
    expect(container.querySelector(".factory-card .factory-worktree-chip")).not.toBeNull();

    // Clearing the path clears both keys and the drawer row disappears.
    await openEditor();
    const clear = container.querySelector<HTMLInputElement>(".factory-draft__worktree")!;
    expect(clear.value).toBe("/srv/worktrees/a1");
    clear.value = "";
    clear.dispatchEvent(new InputEvent("input", { bubbles: true }));
    submit();
    await settle(() => expect(container.querySelector(".factory-card-draft")).toBeNull());
    expect(updates().at(-1)?.[1]).toMatchObject({
      patch: { worktree: "", worktreeBranch: "" },
    });
    await settle(() => expect(container.querySelector(".factory-detail__worktree")).toBeNull());
    expect(container.querySelector(".factory-card .factory-worktree-chip")).toBeNull();
  });

  it("refuses an invalid worktree path without writing", async () => {
    const { container, factory, fixture } = mountReusedPage({ enabled: true });
    await settle(() => expect(factory.state.loaded).toBe(true));
    (container.querySelector(".factory-card") as HTMLElement).click();
    await settle(() => expect(container.querySelector(".factory-detail")).not.toBeNull());
    container.querySelector<HTMLButtonElement>(".factory-card__menu-trigger")!.click();
    await settle(() =>
      expect(
        container.querySelector<HTMLButtonElement>('button[aria-label="Edit ticket"]'),
      ).not.toBeNull(),
    );
    container.querySelector<HTMLButtonElement>('button[aria-label="Edit ticket"]')!.click();
    await settle(() => expect(container.querySelector(".factory-card-draft")).not.toBeNull());
    container.querySelector<HTMLButtonElement>("#factory-card-editor-tab-properties")!.click();
    const path = container.querySelector<HTMLInputElement>(".factory-draft__worktree")!;
    path.value = "relative/path";
    path.dispatchEvent(new InputEvent("input", { bubbles: true }));
    container
      .querySelector<HTMLFormElement>(".factory-card-draft")!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await settle(() =>
      expect(container.querySelector(".factory-draft__worktree-error")?.textContent).toContain(
        "absolute path",
      ),
    );
    expect(container.querySelector(".factory-card-draft")).not.toBeNull();
    expect(
      fixture.host.request.mock.calls.filter(
        ([method]) => method === "factory.write.issue.update",
      ),
    ).toHaveLength(0);
  });

  it("shows the agent row for unassigned factory, with a picker when writable", async () => {
    const readOnly = mountReusedPage({ enabled: false });
    await settle(() => expect(readOnly.factory.state.loaded).toBe(true));
    (readOnly.container.querySelector(".factory-card") as HTMLElement).click();
    await settle(() => expect(readOnly.container.querySelector(".factory-detail")).not.toBeNull());
    // Nothing to assign with on a read-only surface, and nothing invented.
    expect(readOnly.container.querySelector(".factory-detail__agent-picker")).toBeNull();
    readOnly.container.remove();

    const writable = mountReusedPage({ enabled: true });
    await settle(() => expect(writable.factory.state.loaded).toBe(true));
    (writable.container.querySelector(".factory-card") as HTMLElement).click();
    await settle(() => expect(writable.container.querySelector(".factory-detail")).not.toBeNull());
    expect(writable.container.querySelector(".factory-detail__agent-picker")).not.toBeNull();
    writable.container.remove();
  });

  it("places native notes last in Overview and not in Details", async () => {
    const { container, factory } = mountReusedPage({ enabled: true }, { notes: "Existing note" });
    await settle(() => expect(factory.state.loaded).toBe(true));
    (container.querySelector(".factory-card") as HTMLElement).click();
    await settle(() => expect(container.querySelector(".factory-detail")).not.toBeNull());

    const overview = container.querySelector<HTMLElement>("#factory-detail-panel-overview")!;
    await settle(() =>
      expect(overview.querySelector(".factory-detail__text-trigger--notes")).not.toBeNull(),
    );

    const details = container.querySelector<HTMLElement>("#factory-detail-panel-details")!;
    expect(details.querySelector(".factory-detail__notes")).toBeNull();

    // Notes closes the Overview content: description, children, relations and
    // dependencies all come first.
    const content = overview.querySelector<HTMLElement>(".factory-detail__content")!;
    const notes = content.querySelector<HTMLElement>(".factory-detail__notes")!;
    expect(content.lastElementChild).toBe(notes);
    expect(notes.querySelector("h3")?.textContent?.trim()).toBe("Notes");
    const trigger = notes.querySelector<HTMLElement>(".factory-detail__text-trigger--notes")!;
    expect(trigger.textContent?.trim()).toBe("Existing note");
    expect(trigger.getAttribute("aria-label")).toBe("Add note");

    trigger.click();
    const input = await settle(() => {
      const found = notes.querySelector<HTMLTextAreaElement>(
        ".factory-detail__text-editor--notes textarea",
      );
      expect(found).not.toBeNull();
      return found!;
    });
    expect(input.value).toBe("");
    expect(input.placeholder).toBe("Add a note…");
    expect(input.getAttribute("aria-label")).toBe("Notes");
  });

  it("offers an empty note editor at the bottom of Overview", async () => {
    const { container, factory } = mountReusedPage({ enabled: true });
    await settle(() => expect(factory.state.loaded).toBe(true));
    (container.querySelector(".factory-card") as HTMLElement).click();
    await settle(() => expect(container.querySelector(".factory-detail")).not.toBeNull());

    const overview = container.querySelector<HTMLElement>("#factory-detail-panel-overview")!;
    const content = overview.querySelector<HTMLElement>(".factory-detail__content")!;
    const notes = await settle(() => {
      const found = content.querySelector<HTMLElement>(".factory-detail__notes");
      expect(found).not.toBeNull();
      return found!;
    });
    expect(content.lastElementChild).toBe(notes);
    const trigger = notes.querySelector<HTMLElement>(".factory-detail__text-trigger--notes")!;
    expect(trigger.textContent?.trim()).toBe("Add a note…");
    expect(trigger.getAttribute("aria-label")).toBe("Add note");

    trigger.click();
    const input = await settle(() => {
      const found = notes.querySelector<HTMLTextAreaElement>(
        ".factory-detail__text-editor--notes textarea",
      );
      expect(found).not.toBeNull();
      return found!;
    });
    expect(input.value).toBe("");
    expect(input.placeholder).toBe("Add a note…");
  });

  it("appends only the new note and reloads the stored notes", async () => {
    const options = { notes: "Stored note" };
    const { container, factory, fixture } = mountReusedPage({ enabled: true }, options);
    await settle(() => expect(factory.state.loaded).toBe(true));
    (container.querySelector(".factory-card") as HTMLElement).click();
    await settle(() => expect(container.querySelector(".factory-detail")).not.toBeNull());
    const overview = container.querySelector<HTMLElement>("#factory-detail-panel-overview")!;
    await settle(() =>
      expect(overview.querySelector(".factory-detail__text-trigger--notes")).not.toBeNull(),
    );
    overview.querySelector<HTMLElement>(".factory-detail__text-trigger--notes")!.click();
    const input = await settle(() => {
      const found = overview.querySelector<HTMLTextAreaElement>(
        ".factory-detail__text-editor--notes textarea",
      );
      expect(found).not.toBeNull();
      return found!;
    });
    input.value = "New note";
    input.dispatchEvent(new InputEvent("input", { bubbles: true }));
    const save = [...overview.querySelectorAll<HTMLButtonElement>("button")].find(
      (button) => button.textContent?.trim() === "Save",
    )!;
    await settle(() => expect(save.disabled).toBe(false));
    // The store now holds the appended text; the drawer's re-read must show it.
    options.notes = "Stored note\n\nNew note";
    save.click();

    await settle(() =>
      expect(
        fixture.host.request.mock.calls.some(
          ([method, params]) =>
            method === "factory.write.issue.update" &&
            (params as { patch?: { notes?: string } }).patch?.notes === "New note",
        ),
      ).toBe(true),
    );
    const update = fixture.host.request.mock.calls.find(
      ([method]) => method === "factory.write.issue.update",
    )!;
    expect((update[1] as { patch: unknown }).patch).toEqual({ notes: "New note" });
    await settle(() => expect(overview.textContent).toContain("New note"));
    expect(overview.textContent).toContain("Stored note");
    expect(container.textContent).toContain("Ticket description from the store");
  });

  it("shows stored notes without an editor on a read-only surface", async () => {
    const { container, factory } = mountReusedPage({ enabled: false }, { notes: "Stored note" });
    await settle(() => expect(factory.state.loaded).toBe(true));
    (container.querySelector(".factory-card") as HTMLElement).click();
    await settle(() => expect(container.querySelector(".factory-detail")).not.toBeNull());
    const overview = container.querySelector<HTMLElement>("#factory-detail-panel-overview")!;
    await settle(() => expect(overview.textContent).toContain("Stored note"));
    const notes = overview.querySelector<HTMLElement>(".factory-detail__notes")!;
    expect(notes.querySelector("h3")?.textContent?.trim()).toBe("Notes");
    expect(notes.querySelector(".factory-detail__text-trigger--notes")).toBeNull();
    expect(notes.querySelector("textarea")).toBeNull();
  });

  it("keeps the card menu for every card and offers only what it can do", async () => {
    const readOnly = mountReusedPage({ enabled: false });
    await settle(() => expect(readOnly.factory.state.loaded).toBe(true));
    const readOnlyTrigger = readOnly.container.querySelector(".factory-card__menu-trigger");
    expect(readOnlyTrigger, "menu trigger on a read-only surface").not.toBeNull();
    (readOnlyTrigger as HTMLElement).click();
    await settle(() =>
      expect(readOnly.container.querySelector(".factory-card__action-menu-panel")).not.toBeNull(),
    );
    const readOnlyText = readOnly.container.querySelector(".factory-card__action-menu-panel")!.textContent ?? "";
    expect(readOnlyText).toContain("View details");
    for (const forbidden of ["Delete", "Archive", "Edit"]) {
      expect(readOnlyText).not.toContain(forbidden);
    }
    readOnly.container.remove();

    const writable = mountReusedPage({ enabled: true, allowDelete: true });
    await settle(() => expect(writable.factory.state.loaded).toBe(true));
    const trigger = writable.container.querySelector(".factory-card__menu-trigger");
    expect(trigger, "card action trigger").not.toBeNull();
    (trigger as HTMLElement).click();
    await settle(() =>
      expect(writable.container.querySelector(".factory-card__action-menu-panel")).not.toBeNull(),
    );
    const writableText = writable.container.querySelector(".factory-card__action-menu-panel")!.textContent ?? "";
    expect(writableText).toContain("View details");
    expect(writableText).toContain("Delete");
    writable.container.remove();
  });


  it("renders column shells with names, counts and an empty state", async () => {
    const { container, factory } = mountReusedPage();
    await settle(() => expect(factory.state.loaded).toBe(true));

    const columns = [...container.querySelectorAll(".factory-column")];
    // Pinned and Hooked are hidden while empty by default; the other six always
    // keep a shell even when empty.
    expect(columns).toHaveLength(6);

    const texts = columns.map((column) =>
      (column.querySelector(".factory-column__heading")?.textContent ?? "").replace(/\s+/g, " ").trim(),
    );
    expect(texts.some((text) => text.includes("Open") && text.includes("1"))).toBe(true);
    expect(texts.some((text) => text.includes("Closed") && text.includes("1"))).toBe(true);
    expect(texts.some((text) => text.includes("Ready to integrate") && text.includes("0"))).toBe(true);
    expect(texts.some((text) => text.includes("Pinned"))).toBe(false);
    expect(texts.some((text) => text.includes("Hooked"))).toBe(false);

    // An empty status keeps a shell with an empty state instead of vanishing.
    const empty = columns.find((column) =>
      (column.textContent ?? "").includes("Blocked"),
    );
    expect(empty, "blocked column").toBeDefined();
    expect(empty!.querySelector(".factory-column__empty")).not.toBeNull();
  });

  it("collapses a column into its rail", async () => {
    const { container, factory } = mountReusedPage();
    await settle(() => expect(factory.state.loaded).toBe(true));

    const collapse = container.querySelector<HTMLElement>(".factory-column__collapse");
    expect(collapse, "collapse control").not.toBeNull();
    collapse!.click();
    await settle(() => expect(container.querySelector(".factory-column__rail")).not.toBeNull());
  });

  it("remembers a collapse and a later expand made through the controls", async () => {
    // The store notification, not the test, has to carry the change: the
    // regression only re-rendered the page and never wrote the saved view.
    window.localStorage.clear();
    const { container, factory } = mountReusedPage();
    await settle(() => expect(factory.state.loaded).toBe(true));

    const savedViews = () =>
      Object.keys(window.localStorage)
        .filter((key) => key.startsWith("factory.view:"))
        .map((key) => window.localStorage.getItem(key) ?? "");

    container.querySelector<HTMLElement>(".factory-column__collapse")!.click();
    await settle(() => expect(container.querySelector(".factory-column__rail")).not.toBeNull());
    await vi.advanceTimersByTimeAsync(400);
    expect(savedViews().some((view) => view.includes('"collapsedColumns":["open"]'))).toBe(true);

    container.querySelector<HTMLElement>(".factory-column__rail")!.click();
    await settle(() => expect(container.querySelector(".factory-column__rail")).toBeNull());
    await vi.advanceTimersByTimeAsync(400);
    expect(savedViews().every((view) => !view.includes('"collapsedColumns"'))).toBe(true);
    expect([...factory.state.collapsedStatuses]).toEqual([]);
  });

  it("offers the column plus and New ticket only when creation is enabled", async () => {
    const readOnly = mountReusedPage({ enabled: false });
    await settle(() => expect(readOnly.factory.state.loaded).toBe(true));
    expect(readOnly.container.querySelector(".factory-column__add")).toBeNull();
    readOnly.container.remove();

    const writable = mountReusedPage({ enabled: true });
    await settle(() => expect(writable.factory.state.loaded).toBe(true));
    expect(writable.container.querySelector(".factory-column__add")).not.toBeNull();
    expect(
      [...writable.container.querySelectorAll("button")].some((button) =>
        (button.getAttribute("aria-label") ?? "").includes("New ticket"),
      ),
    ).toBe(true);
    writable.container.remove();
  });


  it("moves a card between columns on drop and ignores a same-column drop", async () => {
    const { container, factory, calls } = mountReusedPage({ enabled: true });
    await settle(() => expect(factory.state.loaded).toBe(true));

    const card = container.querySelector<HTMLElement>(".factory-card")!;
    const drop = (target: Element) => {
      const event = new MouseEvent("drop", { bubbles: true, cancelable: true });
      Object.defineProperty(event, "dataTransfer", {
        value: { getData: () => "a1", types: ["text/plain"] },
      });
      target.dispatchEvent(event);
    };

    // Dropping into the column the card already sits in is not an operation.
    const openColumn = [...container.querySelectorAll(".factory-column")].find((column) =>
      (column.textContent ?? "").includes("Open"),
    )!;
    drop(openColumn);
    await settle(() => expect(factory.state.loaded).toBe(true));
    expect(calls.filter((method) => method === "factory.write.issue.status")).toHaveLength(0);

    // Dropping into another column moves the ticket through the guarded status write.
    const closedColumn = [...container.querySelectorAll(".factory-column")].find((column) =>
      (column.textContent ?? "").includes("Closed"),
    )!;
    drop(closedColumn);
    await settle(() => expect(factory.state.loaded).toBe(true));

    // A drop is exactly one status write: no position, no peer shifts.
    const writes = calls.filter((method) => method.startsWith("factory.write."));
    expect(writes).toEqual(["factory.write.issue.status"]);
    expect(calls).not.toContain("factory.cards.update");
    expect(calls).not.toContain("factory.write.issue.position");
    void card;
  });

  it("moves a ticket from the Move to submenu through one status write", async () => {
    const { container, factory, calls } = mountReusedPage({ enabled: true });
    await settle(() => expect(factory.state.loaded).toBe(true));
    (container.querySelector(".factory-card__menu-trigger") as HTMLElement).click();
    const panel = await settle(() => {
      const found = container.querySelector<HTMLElement>(".factory-card__action-menu-panel");
      expect(found).not.toBeNull();
      return found!;
    });
    const move = [...panel.querySelectorAll<HTMLElement>("summary")].find((node) =>
      (node.textContent ?? "").includes("Move to"),
    )!;
    (move.parentElement as HTMLDetailsElement).open = true;
    const target = [...panel.querySelectorAll<HTMLButtonElement>("[role='menuitemradio']")].find(
      (button) => (button.textContent ?? "").trim() === "Closed",
    )!;
    target.click();
    await settle(() =>
      expect(calls.filter((method) => method === "factory.write.issue.status")).toHaveLength(1),
    );
  });

  it("shows an epic's children with their state and opens a child that is off the board", async () => {
    const { container, factory } = mountReusedPage(
      { enabled: false },
      {
        epic: true,
        children: [
          { id: "a2", title: "Running ticket", status: "in_progress", issueType: "task", priority: 0 },
          { id: "x9", title: "Child elsewhere", status: "blocked", issueType: "bug", priority: 1 },
        ],
      },
    );
    await settle(() => expect(factory.state.loaded).toBe(true));
    (container.querySelector(".factory-card") as HTMLElement).click();
    const rows = () => [
      ...container.querySelectorAll<HTMLButtonElement>(".factory-detail__children .factory-detail__child"),
    ];
    await settle(() => expect(rows()).toHaveLength(2));
    // The state is part of the row: a label and a colour class per native status.
    expect(rows()[0]!.querySelector(".factory-detail__child-status")?.textContent?.trim()).toBe(
      "In progress",
    );
    expect(rows()[0]!.querySelector(".factory-detail__child-status--in_progress")).not.toBeNull();
    expect(rows()[1]!.querySelector(".factory-detail__child-status--blocked")).not.toBeNull();
    // The accessible name carries the state, not just the title.
    expect(rows()[1]!.getAttribute("aria-label")).toBe("Child elsewhere — Blocked");

    // A child the board carries opens through the normal detail path.
    rows()[0]!.click();
    await settle(() => expect(factory.state.detailCardId).toBe("a2"));
    expect(factory.state.detailFallbackCard).toBeNull();
    await settle(() => expect(container.querySelector(".factory-detail")).not.toBeNull());

    // A child the board does not carry still opens, so the link never dead-ends.
    (container.querySelector(".factory-card") as HTMLElement).click();
    await settle(() => expect(rows()).toHaveLength(2));
    rows()[1]!.click();
    await settle(() => expect(factory.state.detailCardId).toBe("x9"));
    expect(factory.state.detailFallbackCard?.id).toBe("x9");
    expect(factory.state.detailFallbackCard?.status).toBe("blocked");
    await settle(() =>
      expect(container.querySelector("#factory-card-detail-title")?.textContent).toContain(
        "Child elsewhere",
      ),
    );
  });

  it("keeps the children section out of a leaf ticket", async () => {
    const { container, factory } = mountReusedPage({ enabled: false });
    await settle(() => expect(factory.state.loaded).toBe(true));
    (container.querySelector(".factory-card") as HTMLElement).click();
    await settle(() => expect(container.querySelector(".factory-detail")).not.toBeNull());
    expect(container.querySelector(".factory-detail__children .factory-detail__child")).toBeNull();
    expect(container.querySelector(".factory-detail")?.textContent).not.toContain("Children");
    // Relations are still listed: the breakdown is an addition, not a replacement.
    expect(container.querySelector(".factory-detail")?.textContent).toContain("Parent ticket");
  });

  it("shows a failed breakdown as an error with a retry, never as a leaf epic", async () => {
    const options = {
      epic: true,
      childrenError: "command_failed" as string | undefined,
      children: undefined as
        | readonly { id: string; title: string; status: string; issueType: string; priority: number }[]
        | undefined,
    };
    const { container, factory } = mountReusedPage({ enabled: false }, options);
    await settle(() => expect(factory.state.loaded).toBe(true));
    (container.querySelector(".factory-card") as HTMLElement).click();
    await settle(() => expect(container.querySelector(".factory-detail")).not.toBeNull());

    // The section is there and says what happened: the epic is not presented as
    // one without children.
    const section = container.querySelector(".factory-detail__children");
    expect(section).not.toBeNull();
    expect(section?.textContent).toContain("could not be read");
    expect(section?.querySelector(".factory-detail__child")).toBeNull();

    // The retry re-reads, and the rows appear once the store answers.
    options.childrenError = undefined;
    options.children = [
      { id: "a2", title: "Running ticket", status: "in_progress", issueType: "task", priority: 0 },
    ];
    const retry = [...(section as HTMLElement).querySelectorAll("button")].find(
      (button) => (button.textContent ?? "").trim() === "Retry",
    );
    expect(retry).not.toBeUndefined();
    retry!.click();
    await settle(() =>
      expect(container.querySelectorAll(".factory-detail__children .factory-detail__child")).toHaveLength(1),
    );
    expect(container.querySelector(".factory-detail__children")?.textContent).not.toContain(
      "could not be read",
    );
  });

  it("opens a relation the board does not carry with the real store row", async () => {
    const { container, factory, reads } = mountReusedPage(
      { enabled: false },
      {
        related: [{ id: "ob-parent", title: "Parent ticket" }],
        linked: {
          "ob-parent": {
            title: "Parent ticket",
            status: "in_progress",
            issueType: "epic",
            priority: 0,
          },
        },
      },
    );
    await settle(() => expect(factory.state.loaded).toBe(true));
    (container.querySelector(".factory-card") as HTMLElement).click();
    await settle(() => expect(container.querySelector(".factory-detail")).not.toBeNull());

    const link = container.querySelector<HTMLButtonElement>(
      ".factory-detail__relations .factory-detail__child",
    );
    expect(link).not.toBeNull();
    // The row is the one a child uses, and its pill comes from the read: the
    // relation itself only carries id and title here (ob-3i5.42). A payload
    // without a kind must say so instead of guessing one (ob-3i5.76).
    await settle(() =>
      expect(link!.querySelector(".factory-detail__child-status")?.textContent?.trim()).toBe(
        "In progress",
      ),
    );
    expect(link!.querySelector(".factory-detail__child-status--in_progress")).not.toBeNull();
    expect(link!.getAttribute("aria-label")).toBe(
      "Related to this ticket (kind: unknown) — Parent ticket — In progress",
    );
    const kind = link!.querySelector(".factory-detail__child-relation");
    expect(kind?.classList.contains("factory-detail__child-relation--unknown")).toBe(true);
    expect(kind?.getAttribute("title")).toBe("Related to this ticket (kind: unknown)");
    expect(link!.querySelector(".factory-detail__child-title")?.textContent).toBe("Parent ticket");
    expect(link!.querySelector(".factory-detail__child-id")?.textContent).toBe("ob-parent");

    link!.click();
    await settle(() => expect(factory.state.detailCardId).toBe("ob-parent"));
    // Every field comes from the read: a relation row only knows id and title.
    expect(factory.state.detailFallbackCard).toMatchObject({
      id: "ob-parent",
      title: "Parent ticket",
      status: "in_progress",
      priority: "urgent",
      priorityValue: 0,
    });
    expect(reads).toContain("ob-parent");
    await settle(() =>
      expect(container.querySelector("#factory-card-detail-title")?.textContent).toContain(
        "Parent ticket",
      ),
    );
  });

  it("opens the parent reference the same way", async () => {
    const { container, factory } = mountReusedPage(
      { enabled: false },
      {
        parentId: "ob-root",
        linked: { "ob-root": { title: "Root epic", status: "open", issueType: "epic" } },
      },
    );
    await settle(() => expect(factory.state.loaded).toBe(true));
    (container.querySelector(".factory-card") as HTMLElement).click();
    await settle(() => expect(container.querySelector(".factory-detail")).not.toBeNull());

    const parent = container.querySelector<HTMLButtonElement>(".factory-detail__ticket-link--inline");
    expect(parent).not.toBeNull();
    expect(parent!.tagName).toBe("BUTTON");
    expect(parent!.getAttribute("aria-label")).toBe("Open ticket ob-root");
    // The drawer names the parent by id; the read supplies the title.
    expect(parent!.textContent?.trim()).toBe("ob-root");

    parent!.click();
    await settle(() => expect(factory.state.detailCardId).toBe("ob-root"));
    expect(factory.state.detailFallbackCard?.title).toBe("Root epic");
  });

  it("opens a relation the board already carries without reading it again", async () => {
    const { container, factory } = mountReusedPage(
      { enabled: false },
      { related: [{ id: "a2", title: "Running ticket" }] },
    );
    await settle(() => expect(factory.state.loaded).toBe(true));
    (container.querySelector(".factory-card") as HTMLElement).click();
    await settle(() => expect(container.querySelector(".factory-detail")).not.toBeNull());

    const row = container.querySelector<HTMLButtonElement>(
      ".factory-detail__relations .factory-detail__child",
    )!;
    // The snapshot already knows the state, so the pill needs no read.
    await settle(() =>
      expect(row.querySelector(".factory-detail__child-status--in_progress")).not.toBeNull(),
    );
    row.click();
    await settle(() => expect(factory.state.detailCardId).toBe("a2"));
    // The snapshot card wins: no fallback, and the drawer shows the board's title
    // rather than whatever another read would return.
    expect(factory.state.detailFallbackCard).toBeNull();
    await settle(() =>
      expect(container.querySelector("#factory-card-detail-title")?.textContent).toContain(
        "Running ticket",
      ),
    );
  });

  it("reports a reference it cannot read and keeps the open ticket", async () => {
    const { container, factory } = mountReusedPage(
      { enabled: false },
      {
        related: [{ id: "ob-gone", title: "Deleted ticket" }],
        missingIssues: ["ob-gone"],
      },
    );
    await settle(() => expect(factory.state.loaded).toBe(true));
    (container.querySelector(".factory-card") as HTMLElement).click();
    await settle(() => expect(container.querySelector(".factory-detail")).not.toBeNull());

    const row = container.querySelector<HTMLButtonElement>(
      ".factory-detail__relations .factory-detail__child",
    )!;
    // The status could not be read, so the row shows none: no guessed state.
    await settle(() => expect(factory.state.error ?? "").toBe(""));
    expect(row.querySelector(".factory-detail__child-status")).toBeNull();
    row.click();
    await settle(() => expect(factory.state.error).toContain("Issue not found"));
    // The reader keeps the ticket they were on instead of facing an empty drawer.
    expect(factory.state.detailCardId).toBe("a1");
    expect(factory.state.detailFallbackCard).toBeNull();
    expect(container.querySelector("#factory-card-detail-title")?.textContent).toContain(
      "Ready ticket",
    );
  });

  it("keeps the reference rows reachable by keyboard", async () => {
    const { container, factory } = mountReusedPage(
      { enabled: false },
      { parentId: "ob-root", related: [{ id: "ob-parent", title: "Parent ticket" }] },
    );
    await settle(() => expect(factory.state.loaded).toBe(true));
    (container.querySelector(".factory-card") as HTMLElement).click();
    await settle(() => expect(container.querySelector(".factory-detail")).not.toBeNull());

    const links = [
      ...container.querySelectorAll<HTMLButtonElement>(
        ".factory-detail__relations .factory-detail__child, .factory-detail__ticket-link--inline",
      ),
    ];
    expect(links).toHaveLength(2);
    for (const link of links) {
      // Native buttons: Tab reaches them and Enter/Space activate them.
      expect(link.tagName).toBe("BUTTON");
      expect(link.type).toBe("button");
      expect(link.disabled).toBe(false);
      link.focus();
      expect(document.activeElement).toBe(link);
      expect(link.getAttribute("aria-label")?.trim()).toBeTruthy();
    }
  });

  it("keeps an unsaved edit before following a reference", async () => {
    const { container, factory } = mountReusedPage(
      { enabled: true },
      {
        related: [{ id: "ob-parent", title: "Parent ticket" }],
        linked: { "ob-parent": { title: "Parent ticket", status: "open" } },
      },
    );
    await settle(() => expect(factory.state.loaded).toBe(true));
    (container.querySelector(".factory-card") as HTMLElement).click();
    await settle(() => expect(container.querySelector(".factory-detail")).not.toBeNull());

    const trigger = container.querySelector<HTMLButtonElement>(
      ".factory-detail__text-trigger--notes",
    )!;
    trigger.click();
    const input = await settle(() => {
      const found = container.querySelector<HTMLTextAreaElement>(
        ".factory-detail__text-editor--notes textarea",
      );
      expect(found).not.toBeNull();
      return found!;
    });
    input.value = "Unsaved notes";
    input.dispatchEvent(new InputEvent("input", { bubbles: true }));

    const relationRow = () =>
      container.querySelector<HTMLButtonElement>(".factory-detail__relations .factory-detail__child")!;
    relationRow().click();
    await settle(() => expect(container.querySelector(".factory-discard")).not.toBeNull());
    // Nothing moved while the edit is undecided.
    expect(factory.state.detailCardId).toBe("a1");

    const dialogButton = (label: string) => {
      const buttons = [
        ...(container.querySelector(".factory-discard") as HTMLElement).querySelectorAll<HTMLButtonElement>(
          "button",
        ),
      ];
      const found = buttons.find((button) => (button.textContent ?? "").trim() === label);
      expect(found, label).not.toBeUndefined();
      return found!;
    };
    dialogButton("Keep editing").click();
    await settle(() => expect(container.querySelector(".factory-discard")).toBeNull());
    expect(factory.state.detailCardId).toBe("a1");
    expect(
      container.querySelector<HTMLTextAreaElement>(".factory-detail__text-editor--notes textarea")
        ?.value,
    ).toBe("Unsaved notes");

    relationRow().click();
    await settle(() => expect(container.querySelector(".factory-discard")).not.toBeNull());
    dialogButton("Discard").click();
    await settle(() => expect(factory.state.detailCardId).toBe("ob-parent"));
  });

  it("copies only the ticket id from the compact header control", async () => {
    const writeText = vi.fn(async () => undefined);
    const clipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    onTestFinished(() => {
      if (clipboardDescriptor) {
        Object.defineProperty(navigator, "clipboard", clipboardDescriptor);
      } else {
        Reflect.deleteProperty(navigator, "clipboard");
      }
    });
    const { container, factory } = mountReusedPage({ enabled: false });
    await settle(() => expect(factory.state.loaded).toBe(true));
    (container.querySelector(".factory-card") as HTMLElement).click();
    await settle(() => expect(container.querySelector(".factory-detail")).not.toBeNull());

    const id = container.querySelector<HTMLButtonElement>(".factory-detail__ticket-id");
    expect(id?.tagName).toBe("BUTTON");
    expect(id?.type).toBe("button");
    expect(id?.getAttribute("aria-label")).toBe("Copy ticket id a1");
    expect(id?.textContent?.trim()).toBe("a1");
    expect(id?.textContent).not.toContain("Copy");
    expect(container.querySelector(".factory-detail__ticket-link")).toBeNull();
    expect(container.textContent).not.toContain("Copy link");
    const idRule = factoryCardSpinnerCss.match(/\.factory-detail__ticket-id\s*\{([^}]*)\}/)?.[1];
    expect(idRule).toContain("justify-self: start");
    expect(idRule).toContain("padding: 0");
    expect(idRule).toContain("background: transparent");
    expect(idRule).toContain("cursor: pointer");
    expect(factoryCardSpinnerCss).toContain(".factory-detail__ticket-id:focus-visible");

    id!.click();
    await settle(() => expect(writeText).toHaveBeenCalledWith("a1"));
    expect(writeText).not.toHaveBeenCalledWith(expect.stringContaining("http"));
    expect(container.querySelector(".factory-detail__copy-status")?.textContent).toBe("Copied");

    // A keyboard activation produces the same native button click with detail 0.
    id!.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 0 }));
    await settle(() => expect(writeText).toHaveBeenCalledTimes(2));
    expect(writeText).toHaveBeenLastCalledWith("a1");
  });

  it("keeps the viewer usable when copying the ticket id fails", async () => {
    const writeText = vi.fn(async () => {
      throw new Error("clipboard denied");
    });
    const clipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    onTestFinished(() => {
      if (clipboardDescriptor) {
        Object.defineProperty(navigator, "clipboard", clipboardDescriptor);
      } else {
        Reflect.deleteProperty(navigator, "clipboard");
      }
    });
    const { container, factory } = mountReusedPage({ enabled: false });
    await settle(() => expect(factory.state.loaded).toBe(true));
    (container.querySelector(".factory-card") as HTMLElement).click();
    await settle(() => expect(container.querySelector(".factory-detail")).not.toBeNull());

    container.querySelector<HTMLButtonElement>(".factory-detail__ticket-id")!.click();
    await settle(() =>
      expect(container.querySelector(".factory-detail__copy-status")?.textContent).toBe(
        "Select and copy the id",
      ),
    );
    expect(factory.state.error ?? "").toBe("");
    expect(container.querySelector(".factory-detail")).not.toBeNull();
  });

  it("shows the legacy working directory only when the repository is unset", async () => {
    const withDir = mountReusedPage({ enabled: false }, { workdir: "/srv/one" });
    await settle(() => expect(withDir.factory.state.loaded).toBe(true));
    (withDir.container.querySelector(".factory-card") as HTMLElement).click();
    await settle(() => expect(withDir.container.querySelector(".factory-detail")).not.toBeNull());
    expect(withDir.container.querySelector(".factory-detail")?.textContent).toContain("/srv/one");
    withDir.container.remove();

    const without = mountReusedPage({ enabled: false });
    await settle(() => expect(without.factory.state.loaded).toBe(true));
    (without.container.querySelector(".factory-card") as HTMLElement).click();
    await settle(() => expect(without.container.querySelector(".factory-detail")).not.toBeNull());
    expect(without.container.querySelector(".factory-detail")?.textContent).toContain(
      "RepositoryUnset",
    );
  });

  it("shows a recorded worktree with its branch on the card and in the drawer", async () => {
    const { container, factory } = mountReusedPage(
      { enabled: false },
      { worktree: "/srv/worktrees/a1", worktreeBranch: "ticket/a1" },
    );
    await settle(() => expect(factory.state.loaded).toBe(true));

    const chip = container.querySelector(".factory-card .factory-worktree-chip");
    expect(chip, "card worktree indicator").not.toBeNull();
    expect(chip?.getAttribute("title")).toBe("/srv/worktrees/a1");
    expect(chip?.textContent).toContain("ticket/a1");

    (container.querySelector(".factory-card") as HTMLElement).click();
    await settle(() => expect(container.querySelector(".factory-detail")).not.toBeNull());
    container.querySelector<HTMLButtonElement>("#factory-detail-tab-details")!.click();
    const details = container.querySelector("#factory-detail-panel-details");
    expect(details?.textContent).toContain("/srv/worktrees/a1");
    expect(details?.textContent).toContain("ticket/a1");
    expect(chip?.textContent).toContain("Legacy");
    expect(details?.textContent).toContain("Legacy worktree");
  });

  it("prefers the linked session's managed checkout and retains legacy metadata as readable", async () => {
    const { container, factory, calls, fixture } = mountReusedPage(
      { enabled: false },
      {
        sessionKey: "agent:programador:managed",
        sessionRows: [
          {
            key: "agent:programador:managed",
            status: "idle",
            worktree: {
              id: "ticket-a1",
              branch: "openclaw/ticket-a1",
              repoRoot: "/srv/managed/a1",
            },
          },
        ],
        worktreeMode: "managed",
        worktree: "/srv/legacy/a1",
        worktreeBranch: "ticket/a1",
        worktreeInspection: { ok: true },
      },
    );
    await settle(() => expect(factory.state.loaded).toBe(true));
    expect(fixture.host.sessions.observe).toHaveBeenCalled();

    await settle(() =>
      expect(container.querySelector(".factory-card .factory-worktree-chip")?.getAttribute("title"))
        .toBe("/srv/managed/a1"),
    );
    const chip = container.querySelector(".factory-card .factory-worktree-chip");
    expect(chip?.textContent).toContain("openclaw/ticket-a1");
    expect(chip?.textContent).not.toContain("Legacy");

    (container.querySelector(".factory-card") as HTMLElement).click();
    await settle(() => expect(container.querySelector(".factory-detail")).not.toBeNull());
    container.querySelector<HTMLButtonElement>("#factory-detail-tab-details")!.click();
    const managed = container.querySelector(".factory-detail__worktree--managed");
    const details = container.querySelector("#factory-detail-panel-details");
    expect(managed?.textContent).toContain("/srv/managed/a1");
    expect(managed?.textContent).toContain("openclaw/ticket-a1");
    expect(managed?.querySelector(".factory-detail__worktree-warning")).toBeNull();
    expect(details?.textContent).toContain("Legacy worktree");
    expect(details?.textContent).toContain("/srv/legacy/a1");
    expect(details?.textContent).toContain("Legacy, ignored");

    // Session/presentation updates rebuild the page props. A fresh wrapper
    // function must not turn each render into another worktree verification.
    for (let index = 0; index < 6; index += 1) factory.notify();
    await settle(() => expect(details).not.toBeNull());
    expect(calls.filter((method) => method === "factory.viewer.worktrees.inspect")).toHaveLength(1);
  });

  it("does not repeat delivery reads when presentation updates rebuild page props", async () => {
    const { container, factory, calls } = mountReusedPage(
      { enabled: false },
      { status: { a1: "in_progress" } },
    );
    await settle(() => expect(factory.state.loaded).toBe(true));
    const card = Array.from(container.querySelectorAll<HTMLElement>(".factory-card"))
      .find((entry) => entry.textContent?.includes("Running ticket"));
    expect(card).toBeDefined();
    card!.click();
    await settle(() =>
      expect(calls.filter((method) => method === "factory.viewer.delivery.status")).toHaveLength(1),
    );

    for (let index = 0; index < 8; index += 1) factory.notify();
    await Promise.resolve();
    expect(calls.filter((method) => method === "factory.viewer.delivery.status")).toHaveLength(1);
  });

  it("bounds rejected delivery and worktree reads during one second of presentation churn", async () => {
    const options = {
      worktree: "/srv/legacy/a1",
      worktreeBranch: "ticket/a1",
      deliveryStatusError: undefined as string | undefined,
      worktreeInspectionError: undefined as string | undefined,
    };
    const { container, factory, calls } = mountReusedPage(
      { enabled: false },
      { ...options, status: { a1: "in_progress" } },
    );
    await settle(() => expect(factory.state.loaded).toBe(true));
    (container.querySelector(".factory-card") as HTMLElement).click();
    await settle(() => expect(container.querySelector(".factory-detail")).not.toBeNull());
    container.querySelector<HTMLButtonElement>("#factory-detail-tab-details")!.click();
    await settle(() =>
      expect(calls.filter((method) => method === "factory.viewer.worktrees.inspect")).toHaveLength(1),
    );
    const deliveryBefore = calls.filter((method) => method === "factory.viewer.delivery.status").length;
    const worktreeBefore = calls.filter((method) => method === "factory.viewer.worktrees.inspect").length;

    vi.useFakeTimers();
    try {
      options.deliveryStatusError = "The board is busy; retrying";
      options.worktreeInspectionError = "The board is busy; retrying";
      const card = factory.state.cards[0]!;
      card.updatedAt += 1;
      (card.metadata!.tickets as { worktree: string }).worktree = "/srv/legacy/b1";
      factory.notify();

      for (let index = 0; index < 100; index += 1) {
        factory.notify();
        await Promise.resolve();
      }
      await vi.advanceTimersByTimeAsync(1_000);

      // A BUSY delivery read gets one backoff retry, never 10-12/s. A worktree
      // rejection remains one inspection keyed by its changed primitive input.
      expect(calls.filter((method) => method === "factory.viewer.delivery.status").length - deliveryBefore)
        .toBeLessThanOrEqual(2);
      expect(calls.filter((method) => method === "factory.viewer.worktrees.inspect").length - worktreeBefore)
        .toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("bounds rejected integration previews across presentation churn and remounts", async () => {
    const { container, factory, calls } = mountReusedPage(
      { enabled: false },
      {
        status: { a1: "ready_to_integrate" },
        integrationPreviewError: "The board is busy; retrying",
      },
    );
    await settle(() => expect(factory.state.loaded).toBe(true));
    (container.querySelector(".factory-card") as HTMLElement).click();
    await settle(() => expect(container.querySelector(".factory-detail")).not.toBeNull());

    const previewCalls = () =>
      calls.filter((method) => method === "factory.viewer.delivery.integration.preview").length;
    const cardId = factory.state.cards[0]!.id;
    let previous = previewCalls();
    for (let second = 0; second < 3; second += 1) {
      for (let index = 0; index < 20; index += 1) {
        factory.notify();
        if (index % 5 === 0) {
          factory.state.detailCardId = null;
          factory.notify();
          await Promise.resolve();
          factory.state.detailCardId = cardId;
          factory.notify();
        }
        await Promise.resolve();
      }
      await vi.advanceTimersByTimeAsync(1_000);
      expect(previewCalls() - previous).toBeLessThanOrEqual(2);
      previous = previewCalls();
    }
    expect(previewCalls()).toBeLessThanOrEqual(6);
  });

  it("shows managed intent read-only and hides legacy worktree inputs", async () => {
    const { container, factory } = mountReusedPage(
      { enabled: true },
      {
        sessionKey: "agent:programador:managed",
        sessionRows: [
          {
            key: "agent:programador:managed",
            status: "idle",
            worktree: {
              branch: "openclaw/ticket-a1",
              repoRoot: "/srv/managed/a1",
            },
          },
        ],
        worktreeMode: "managed",
        worktree: "/srv/legacy/a1",
        worktreeBranch: "ticket/a1",
      },
    );
    await settle(() => expect(factory.state.loaded).toBe(true));
    (container.querySelector(".factory-card") as HTMLElement).click();
    container.querySelector<HTMLButtonElement>(".factory-card__menu-trigger")!.click();
    await settle(() =>
      expect(container.querySelector('button[aria-label="Edit ticket"]')).not.toBeNull(),
    );
    container.querySelector<HTMLButtonElement>('button[aria-label="Edit ticket"]')!.click();
    await settle(() => expect(container.querySelector(".factory-card-draft")).not.toBeNull());
    container.querySelector<HTMLButtonElement>("#factory-card-editor-tab-properties")!.click();
    await settle(() => {
      expect(container.querySelector(".factory-draft__worktree")).toBeNull();
      expect(container.querySelector(".factory-draft__worktree-branch")).toBeNull();
      expect(container.querySelector(".factory-draft__managed-worktree")?.textContent).toContain(
        "OpenClaw provisions this checkout",
      );
      expect(container.querySelector(".factory-draft__legacy-worktree")?.textContent).toContain(
        "Legacy, ignored",
      );
    });
  });

  it("clears both legacy worktree values through one explicit managed-ticket action", async () => {
    const { container, factory, fixture } = mountReusedPage(
      { enabled: true },
      {
        worktreeMode: "managed",
        worktree: "/srv/legacy/a1",
        worktreeBranch: "ticket/a1",
      },
    );
    await settle(() => expect(factory.state.loaded).toBe(true));
    expect(container.querySelector(".factory-card .factory-worktree-chip")?.textContent).toContain(
      "Ignored",
    );
    container.querySelector<HTMLElement>(".factory-card")!.click();
    container.querySelector<HTMLButtonElement>(".factory-card__menu-trigger")!.click();
    await settle(() =>
      expect(container.querySelector('button[aria-label="Edit ticket"]')).not.toBeNull(),
    );
    container.querySelector<HTMLButtonElement>('button[aria-label="Edit ticket"]')!.click();
    await settle(() => expect(container.querySelector(".factory-card-draft")).not.toBeNull());
    container.querySelector<HTMLButtonElement>("#factory-card-editor-tab-properties")!.click();
    container
      .querySelector<HTMLButtonElement>(".factory-draft__clear-legacy-worktree")!
      .click();
    container
      .querySelector<HTMLFormElement>(".factory-card-draft")!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await settle(() => expect(container.querySelector(".factory-card-draft")).toBeNull());
    const updates = fixture.host.request.mock.calls.filter(
      ([method]) => method === "factory.write.issue.update",
    );
    expect(updates.at(-1)?.[1]).toMatchObject({
      patch: { worktree: "", worktreeBranch: "" },
    });
  });

  it("names the problem when a recorded worktree cannot be used", async () => {
    const { container, factory } = mountReusedPage(
      { enabled: false },
      {
        worktree: "/srv/gone",
        worktreeBranch: "ticket/a1",
        worktreeInspection: { ok: false, detail: "the recorded path does not exist" },
      },
    );
    await settle(() => expect(factory.state.loaded).toBe(true));
    // The ticket still declares it, so the card indicator stays.
    expect(container.querySelector(".factory-card .factory-worktree-chip")).not.toBeNull();
    (container.querySelector(".factory-card") as HTMLElement).click();
    await settle(() => expect(container.querySelector(".factory-detail")).not.toBeNull());
    container.querySelector<HTMLButtonElement>("#factory-detail-tab-details")!.click();
    const details = container.querySelector("#factory-detail-panel-details");
    expect(details?.textContent).toContain("/srv/gone");
    expect(details?.textContent).toContain("the recorded path does not exist");
  });

  it("omits the worktree row and card indicator when none is recorded", async () => {
    const { container, factory } = mountReusedPage({ enabled: false });
    await settle(() => expect(factory.state.loaded).toBe(true));
    expect(container.querySelector(".factory-card .factory-worktree-chip")).toBeNull();
    (container.querySelector(".factory-card") as HTMLElement).click();
    await settle(() => expect(container.querySelector(".factory-detail")).not.toBeNull());
    expect(container.querySelector(".factory-detail__worktree")).toBeNull();
  });

  it("merges the native facts into the properties panel without duplicates", async () => {
    const { container, factory } = mountReusedPage(
      { enabled: false },
      {
        assigned: true,
        workdir: "/srv/one",
        parentId: "ob-root",
        related: [{ id: "ob-parent", title: "Parent ticket" }],
      },
    );
    await settle(() => expect(factory.state.loaded).toBe(true));
    (container.querySelector(".factory-card") as HTMLElement).click();
    await settle(() => expect(container.querySelector(".factory-detail")).not.toBeNull());
    container.querySelector<HTMLButtonElement>("#factory-detail-tab-details")!.click();

    const drawer = container.querySelector(".factory-detail")!;
    const properties = drawer.querySelector(".factory-detail__properties")!;
    const rows = (label: string) =>
      [...properties.querySelectorAll<HTMLElement>(".factory-detail__row")].filter(
        (row) => row.firstElementChild?.textContent?.trim() === label,
      );

    // Each fact appears exactly once, in the top presentation (ob-3i5.89).
    for (const label of [
      "Status",
      "Priority",
      "Agent",
      "Type",
      "Parent",
      "Relations",
    ]) {
      expect(rows(label), label).toHaveLength(1);
    }

    expect(rows("Type")[0]!.textContent).toContain("task");
    const parent = rows("Parent")[0]!.querySelector<HTMLButtonElement>(
      ".factory-detail__ticket-link--inline",
    );
    expect(parent?.textContent).toBe("ob-root");
    expect(parent?.getAttribute("aria-label")).toBe("Open ticket ob-root");
    expect(drawer.textContent).toContain("Working directory/srv/one");
    expect(rows("Relations")[0]!.textContent).toContain(
      "2 dependencies · 1 dependents · 3 comments",
    );

    // The old section, its heading and its second format are gone.
    expect(drawer.querySelector(".factory-detail__ticket")).toBeNull();
    expect(drawer.textContent).not.toContain("Store status");
    expect(drawer.textContent).not.toMatch(/\bP[0-4]\b/);
    const headings = [...drawer.querySelectorAll("h3")].map((heading) =>
      (heading.textContent ?? "").trim(),
    );
    expect(headings).not.toContain("Ticket");
    expect(headings).toContain("Description");
    expect(headings).toContain("Acceptance criteria");
  });

  it("marks an epic with a word and an accent, on the card and in the drawer", async () => {
    const epic = mountReusedPage({ enabled: true }, { epic: true });
    await settle(() => expect(epic.factory.state.loaded).toBe(true));

    const card = epic.container.querySelector(".factory-card")!;
    expect(card.classList.contains("factory-card--epic")).toBe(true);
    const chip = card.querySelector(".factory-epic-chip");
    // The word is the cue that survives a colour-blind reader or a theme change.
    expect(chip?.textContent?.trim()).toBe("Epic");
    expect(chip?.querySelector('[aria-hidden="true"]')).not.toBeNull();
    // The badge has its own row, so it can never overlap the title.
    expect(chip?.closest(".factory-card__title")).toBeNull();
    expect(chip?.closest(".factory-card__epic-row")).not.toBeNull();
    const title = card.querySelector(".factory-card__title h3");
    expect(
      chip!.compareDocumentPosition(title!) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    (card as HTMLElement).click();
    await settle(() => expect(epic.container.querySelector(".factory-detail")).not.toBeNull());
    expect(epic.container.querySelector(".factory-detail .factory-epic-chip")?.textContent?.trim()).toBe(
      "Epic",
    );
    epic.container.remove();

    const regular = mountReusedPage({ enabled: false });
    await settle(() => expect(regular.factory.state.loaded).toBe(true));
    expect(regular.container.querySelector(".factory-card--epic")).toBeNull();
    expect(regular.container.querySelector(".factory-epic-chip")).toBeNull();
    (regular.container.querySelector(".factory-card") as HTMLElement).click();
    await settle(() => expect(regular.container.querySelector(".factory-detail")).not.toBeNull());
    expect(regular.container.querySelector(".factory-detail .factory-epic-chip")).toBeNull();
  });

  it("identifies an empty epic, and never promotes a ticket that merely has children", async () => {
    // The issue type decides: an epic with no children is still an epic.
    const empty = mountReusedPage({ enabled: false }, { epic: true });
    await settle(() => expect(empty.factory.state.loaded).toBe(true));
    expect(empty.container.querySelector(".factory-epic-chip")).not.toBeNull();
    empty.container.remove();

    // A task with children stays a task.
    const parent = mountReusedPage(
      { enabled: false },
      { children: [{ id: "a2", title: "Child", status: "open", issueType: "task", priority: 2 }] },
    );
    await settle(() => expect(parent.factory.state.loaded).toBe(true));
    expect(parent.container.querySelector(".factory-epic-chip")).toBeNull();
    expect(parent.container.querySelector(".factory-card--epic")).toBeNull();
  });

  it("renders Markdown from the description read path", async () => {
    const source = "# Description\n\n- **Stored** with `code`";
    const { container, factory } = mountReusedPage({ enabled: false }, { description: source });
    await settle(() => expect(factory.state.loaded).toBe(true));
    (container.querySelector(".factory-card") as HTMLElement).click();
    await settle(() => expect(container.querySelector(".factory-description h1")?.textContent).toBe("Description"));
    expect(container.querySelector(".factory-description li strong")?.textContent).toBe("Stored");
    expect(container.querySelector(".factory-description code")?.textContent).toBe("code");
  });

  it("keeps the open drawer and its content nodes across a background refresh", async () => {
    const { container, factory, calls } = mountReusedPage({ enabled: false });
    await settle(() => expect(factory.state.loaded).toBe(true));
    (container.querySelector(".factory-card") as HTMLElement).click();
    await settle(() => expect(container.querySelector(".factory-detail")).not.toBeNull());

    const reads = () =>
      calls.filter((method) => method === "factory.viewer.snapshot.read").length;
    const readsBefore = reads();
    const drawer = container.querySelector(".factory-detail");
    const body = container.querySelector(".factory-detail__body");
    const description = container.querySelector(".factory-detail__text");
    expect(description?.textContent ?? "").toContain("Ticket description from the store");

    // The same content served again: nothing is remounted, nothing is cleared.
    (container.querySelector(".factory-refresh") as HTMLElement).click();
    await settle(() => expect(reads()).toBeGreaterThan(readsBefore));
    expect(container.querySelector(".factory-detail")).toBe(drawer);
    expect(container.querySelector(".factory-detail__body")).toBe(body);
    expect(container.querySelector(".factory-detail__text")).toBe(description);
    expect(description?.textContent ?? "").toContain("Ticket description from the store");
  });

  it("updates changed content in place instead of remounting the panel", async () => {
    const options = { description: "First read" };
    const { container, factory, calls } = mountReusedPage({ enabled: false }, options);
    await settle(() => expect(factory.state.loaded).toBe(true));
    (container.querySelector(".factory-card") as HTMLElement).click();
    await settle(() =>
      expect(container.querySelector(".factory-detail__text")?.textContent ?? "").toContain(
        "First read",
      ),
    );

    const text = container.querySelector(".factory-detail__text");
    const body = container.querySelector(".factory-detail__body");
    const reads = () => calls.filter((method) => method === "factory.viewer.issues.read").length;
    const readsBefore = reads();

    // The store grew a paragraph; the panel updates where it stands.
    options.description = "Second read with more text";
    options.updatedAt = "2026-11-18T10:00:00Z";
    (container.querySelector(".factory-refresh") as HTMLElement).click();
    await settle(() => expect(reads()).toBeGreaterThan(readsBefore));
    await settle(() =>
      expect(container.querySelector(".factory-detail__text")?.textContent ?? "").toContain(
        "Second read with more text",
      ),
    );
    expect(container.querySelector(".factory-detail__text")).toBe(text);
    expect(container.querySelector(".factory-detail__body")).toBe(body);
    expect(container.querySelector(".factory-detail")).not.toBeNull();
  });

  it("follows the snapshot when the open ticket closes and offers Reopen", async () => {
    const options: Parameters<typeof mountReusedPage>[1] = {
      assigned: true,
      status: { a1: "open" },
    };
    const { container, factory } = mountReusedPage({ enabled: true }, options);
    await settle(() => expect(factory.state.loaded).toBe(true));

    (container.querySelector(".factory-card") as HTMLElement).click();
    await settle(() => expect(container.querySelector(".factory-detail")).not.toBeNull());
    const start = () =>
      container.querySelector<HTMLButtonElement>(
        ".factory-detail__header-execution .factory-action",
      );
    expect(start()?.disabled).toBe(false);

    // The store closed the ticket while its drawer stayed open.
    options.status = { a1: "closed" };
    options.updatedAt = "2026-11-18T10:00:00Z";
    (container.querySelector(".factory-refresh") as HTMLElement).click();
    await settle(() =>
      expect(container.querySelector(".factory-detail__properties")?.textContent ?? "").toContain(
        "Closed",
      ),
    );
    expect(container.querySelector<HTMLButtonElement>('[aria-label="Reopen"]')?.disabled).toBe(false);
    expect(container.querySelector('[aria-label="Start work"]')).toBeNull();
  });

  it("enables Start again when the open ticket returns to open", async () => {
    const options: Parameters<typeof mountReusedPage>[1] = {
      assigned: true,
      status: { a1: "closed" },
    };
    const { container, factory } = mountReusedPage({ enabled: true }, options);
    await settle(() => expect(factory.state.loaded).toBe(true));

    // The card is in the Closed column while the ticket is closed.
    const readyCard = () =>
      [...container.querySelectorAll<HTMLElement>(".factory-card")].find((card) =>
        card.textContent?.includes("Ready ticket"),
      )!;
    readyCard().click();
    await settle(() => expect(factory.state.detailCardId).toBe("a1"));
    const start = () =>
      container.querySelector<HTMLButtonElement>(
        ".factory-detail__header-execution .factory-action",
      );
    expect(container.querySelector<HTMLButtonElement>('[aria-label="Reopen"]')?.disabled).toBe(false);
    expect(start()?.getAttribute("aria-label")).toBe("Reopen");

    // The store reopened the ticket while its drawer stayed open.
    options.status = { a1: "open" };
    options.updatedAt = "2026-11-18T10:00:00Z";
    (container.querySelector(".factory-refresh") as HTMLElement).click();
    await settle(() =>
      expect(container.querySelector(".factory-detail__properties")?.textContent ?? "").toContain(
        "Open",
      ),
    );
    expect(start()?.disabled).toBe(false);
  });

  it("names the current status when Start is refused and brings the drawer along", async () => {
    const options: Parameters<typeof mountReusedPage>[1] = {
      assigned: true,
      status: { a1: "open" },
    };
    const { container, factory } = mountReusedPage({ enabled: true }, options);
    await settle(() => expect(factory.state.loaded).toBe(true));

    (container.querySelector(".factory-card") as HTMLElement).click();
    await settle(() => expect(container.querySelector(".factory-detail")).not.toBeNull());

    // The store moved on, but the page still renders the older copy the click
    // started from: the write is refused by the row the store has now.
    options.status = { a1: "closed" };
    options.updatedAt = "2026-11-18T10:00:00Z";
    (
      container.querySelector(".factory-detail__header-execution .factory-action") as HTMLElement
    ).click();
    await settle(() => expect(factory.state.error).toBe("a1 is closed now"));
    await settle(() =>
      expect(container.querySelector(".factory-detail__properties")?.textContent ?? "").toContain(
        "Closed",
      ),
    );
    const start = container.querySelector<HTMLButtonElement>(
      ".factory-detail__header-execution .factory-action",
    );
    expect(start?.getAttribute("aria-label")).toBe("Reopen");
    expect(start?.disabled).toBe(false);
  });

  it("replaces a linked fallback card as soon as the snapshot lists it", async () => {
    const options: Parameters<typeof mountReusedPage>[1] = {
      related: [{ id: "ob-parent", title: "Parent ticket" }],
      linked: {
        "ob-parent": { title: "Parent ticket", status: "in_progress", issueType: "epic" },
      },
    };
    const { container, factory } = mountReusedPage({ enabled: false }, options);
    await settle(() => expect(factory.state.loaded).toBe(true));

    (container.querySelector(".factory-card") as HTMLElement).click();
    await settle(() => expect(container.querySelector(".factory-detail")).not.toBeNull());
    const relation = container.querySelector<HTMLButtonElement>(
      ".factory-detail__relations .factory-detail__child",
    )!;
    relation.click();
    await settle(() => expect(factory.state.detailCardId).toBe("ob-parent"));
    expect(factory.state.detailFallbackCard?.id).toBe("ob-parent");
    await settle(() =>
      expect(container.querySelector("#factory-card-detail-title")?.textContent).toContain(
        "Parent ticket",
      ),
    );

    // The store now lists the ticket: the drawer reads the snapshot row, not the
    // older card the link produced.
    options.extraRows = [
      row("ob-parent", { title: "Parent on the board", status: "in_progress" }),
    ];
    (container.querySelector(".factory-refresh") as HTMLElement).click();
    await settle(() => expect(factory.state.detailFallbackCard).toBeNull());
    await settle(() =>
      expect(container.querySelector("#factory-card-detail-title")?.textContent).toContain(
        "Parent on the board",
      ),
    );
  });

  it("offers the drawer menu the same actions as the card menu", async () => {
    const { container, factory } = mountReusedPage({ enabled: true });
    await settle(() => expect(factory.state.loaded).toBe(true));

    // The board card menu: the reference ordering and labels.
    (container.querySelector(".factory-card__menu-trigger") as HTMLElement).click();
    await settle(() => expect(container.querySelector(".factory-card__action-menu-panel")).not.toBeNull());
    const cardActions = [
      ...container.querySelectorAll<HTMLButtonElement>(
        ".factory-card__action-menu-panel button, .factory-card__action-menu-panel summary",
      ),
    ].map((node) => (node.textContent ?? "").trim());
    expect(cardActions[0]).toBe("View details");

    // The drawer menu for the same ticket: everything except opening itself.
    (container.querySelector(".factory-card") as HTMLElement).click();
    await settle(() => expect(container.querySelector(".factory-detail")).not.toBeNull());
    (container.querySelector(".factory-detail__icon") as HTMLElement).click();
    await settle(() => expect(container.querySelector(".factory-detail__menu")).not.toBeNull());
    const drawer = container.querySelector(".factory-detail__menu")!;
    const drawerActions = [...drawer.querySelectorAll<HTMLButtonElement>("button, summary")].map(
      (node) => (node.textContent ?? "").trim(),
    );

    expect(drawerActions).not.toContain("View details");
    const shared = cardActions.slice(1).filter((label) => label !== "Start" && label !== "Session");
    // Same actions, same order: the drawer is the card menu without its own
    // entry point (it is already open).
    expect(drawerActions.filter((label) => shared.includes(label))).toEqual(shared);
  });

  it("offers one creation control with ticket and board entries", async () => {
    const { container, factory } = mountReusedPage({ enabled: true });
    await settle(() => expect(factory.state.loaded).toBe(true));

    // One icon-only trigger, not two labelled buttons.
    const triggers = container.querySelectorAll(".factory-heading__actions .factory-create");
    expect(triggers).toHaveLength(1);
    expect(container.querySelector(".factory-new-board")).toBeNull();
    const trigger = triggers[0] as HTMLButtonElement;
    expect(trigger.getAttribute("aria-label")).toBe("New");
    expect(trigger.getAttribute("title")).toBe("New");
    // Wide layouts show the word; compact ones hide it with the action label.
    expect(trigger.querySelector(".factory-action-label")?.textContent).toBe("New");

    trigger.click();
    const items = () =>
      [
        ...container.querySelectorAll<HTMLButtonElement>(
          '.factory-create-menu:not(.factory-cleanup-menu) [role="menuitem"]',
        ),
      ];
    await settle(() => expect(items()).toHaveLength(2));
    expect(items().map((item) => (item.textContent ?? "").trim())).toEqual(["New ticket", "New board"]);

    // Ticket opens the same draft the old button opened.
    items()[0]!.click();
    await settle(() => expect(factory.state.draftOpen).toBe(true));
  });

  it("keeps the board entry wired to the existing board flow", async () => {
    const { container, factory } = mountReusedPage({ enabled: true });
    await settle(() => expect(factory.state.loaded).toBe(true));
    (container.querySelector(".factory-create") as HTMLElement).click();
    const board = [...container.querySelectorAll<HTMLButtonElement>('.factory-create-menu [role="menuitem"]')].find(
      (item) => (item.textContent ?? "").includes("New board"),
    );
    await settle(() => expect(board).not.toBeUndefined());
    board!.click();
    // The board draft is the page's own, and it opened.
    await settle(() => expect(container.querySelector(".factory-board-draft")).not.toBeNull());
  });

  it("deletes completed factory from the cleanup menu, and cancelling writes nothing", async () => {
    // Cleanup deletes; the store must allow deletes for the write surface to run.
    const { container, factory, calls } = mountReusedPage({ enabled: true, allowDelete: true });
    await settle(() => expect(factory.state.loaded).toBe(true));
    // The fixture already carries one completed ticket (a3) and open ones.
    const completed = factory.state.cards.filter((card) => card.status === "closed");
    expect(completed).toHaveLength(1);

    (container.querySelector(".factory-cleanup") as HTMLElement).click();
    await settle(() => expect(container.querySelector('.factory-cleanup-menu [role="menuitem"]')).not.toBeNull());
    const item = container.querySelector<HTMLButtonElement>('.factory-cleanup-menu [role="menuitem"]')!;
    expect(item.textContent).toContain("Delete completed");
    item.click();

    // The confirmation names the scope and the count before anything happens.
    await settle(() => expect(container.querySelector(".factory-cleanup-confirm")).not.toBeNull());
    const confirm = () => container.querySelector(".factory-cleanup-confirm")!;
    expect(confirm().textContent).toContain("every board");
    expect(confirm().textContent).toContain("1 completed tickets");

    // Cancel writes nothing.
    const cancel = [...confirm().querySelectorAll("button")].find((button) =>
      (button.textContent ?? "").includes("Cancel"),
    )!;
    cancel.click();
    await settle(() => expect(container.querySelector(".factory-cleanup-confirm")).toBeNull());
    expect(calls.filter((method) => method === "factory.write.issue.delete")).toHaveLength(0);

    // Reopen and confirm: only the completed ticket is deleted.
    (container.querySelector(".factory-cleanup") as HTMLElement).click();
    (container.querySelector('.factory-cleanup-menu [role="menuitem"]') as HTMLElement).click();
    await settle(() => expect(container.querySelector(".factory-cleanup-confirm")).not.toBeNull());
    const go = [...container.querySelectorAll(".factory-cleanup-confirm button")].find((button) =>
      (button.textContent ?? "").includes("Delete completed"),
    )!;
    go.click();
    await settle(() =>
      expect(calls.filter((method) => method === "factory.write.issue.delete")).toHaveLength(1),
    );
    expect(factory.state.cards.some((card) => card.id === "a3")).toBe(false);
    // Unfinished work is untouched.
    expect(factory.state.cards.some((card) => card.id === "a1")).toBe(true);
  });

  it.each([false, true])(
    "closes the confirmation and runs completed cleanup in the background (linked sessions: %s)",
    async (deleteSessions) => {
      const { container, factory, fixture } = mountReusedPage(
        { enabled: true, allowDelete: true },
        deleteSessions
          ? {
              sessionRows: [
                {
                  key: "agent:programador:done",
                  sessionId: "s-done",
                  lifecycleRevision: "rev-done",
                  hasActiveRun: false,
                  status: "idle",
                  pluginExtensions: ticketExtension("a3"),
                },
              ],
            }
          : {},
      );
      await settle(() => expect(factory.state.loaded).toBe(true));

      const request = vi.mocked(fixture.host.request);
      const implementation = request.getMockImplementation()!;
      let releaseDelete!: () => void;
      const deleteGate = new Promise<void>((resolve) => {
        releaseDelete = resolve;
      });
      let deleteStarts = 0;
      request.mockImplementation(async (method, params) => {
        if (method === "factory.write.issue.delete") {
          deleteStarts += 1;
          await deleteGate;
        }
        return implementation(method, params);
      });

      (container.querySelector(".factory-cleanup") as HTMLElement).click();
      (container.querySelector('.factory-cleanup-menu [role="menuitem"]') as HTMLElement).click();
      await settle(() => expect(container.querySelector(".factory-cleanup-confirm")).not.toBeNull());

      const option = container.querySelector<HTMLInputElement>(
        ".factory-cleanup-confirm__option--sessions input",
      )!;
      if (deleteSessions) {
        await settle(() => expect(option.disabled).toBe(false));
        option.click();
        await settle(() => expect(option.checked).toBe(true));
      }

      const destructive = [...container.querySelectorAll<HTMLButtonElement>(
        ".factory-cleanup-confirm button",
      )].find((button) => (button.textContent ?? "").includes("Delete completed"))!;
      const trigger = () => container.querySelector<HTMLButtonElement>(".factory-cleanup")!;
      destructive.click();
      destructive.click();

      // The dialog is gone before the first delete settles, so the board is not
      // held behind a modal for the whole run.
      await settle(() => {
        expect(deleteStarts).toBe(1);
        expect(container.querySelector(".factory-cleanup-confirm")).toBeNull();
      });
      expect(trigger().disabled).toBe(true);
      expect(trigger().getAttribute("aria-busy")).toBe("true");
      expect(trigger().querySelector(".session-run-spinner")).not.toBeNull();
      expect(trigger().querySelector("svg")).toBeNull();
      // The label is unchanged: the control still says what is running.
      expect(trigger().textContent).toContain("Cleanup");

      // Another control keeps working while the run is gated.
      (container.querySelector(".factory-search-trigger") as HTMLElement).click();
      await settle(() =>
        expect(container.querySelector("#factory-search-input")).not.toBeNull(),
      );

      // A second cleanup cannot start: the menu entry refuses while busy.
      (
        container.querySelector('.factory-cleanup-menu [role="menuitem"]') as HTMLButtonElement
      ).click();
      await settle(() => expect(container.querySelector(".factory-cleanup-confirm")).toBeNull());
      expect(deleteStarts).toBe(1);

      releaseDelete();
      if (deleteSessions) {
        await settle(() =>
          expect(container.querySelector(".factory-cleanup-outcome")).not.toBeNull(),
        );
      } else {
        await settle(() =>
          expect(
            [...container.querySelectorAll(".sr-only")].some(
              (node) => node.textContent === "Deleted 1 tickets.",
            ),
          ).toBe(true),
        );
      }
      // Settled: the archive icon is back and the spinner is gone.
      await settle(() => expect(trigger().disabled).toBe(false));
      expect(trigger().getAttribute("aria-busy")).toBeNull();
      expect(trigger().querySelector(".session-run-spinner")).toBeNull();
      expect(trigger().querySelector("svg")).not.toBeNull();
      expect(factory.state.cards.some((card) => card.id === "a3")).toBe(false);
      if (deleteSessions) {
        expect(
          request.mock.calls.filter(([method]) => method === "sessions.delete"),
        ).toHaveLength(1);
      }
    },
  );

  it("stops the background run when the store changes and reports what it left", async () => {
    const { container, factory, fixture } = mountReusedPage(
      { enabled: true, allowDelete: true },
      {
        closedRows: [row("a4", { title: "Another done ticket", status: "closed" })],
      },
    );
    await settle(() => expect(factory.state.loaded).toBe(true));
    const request = vi.mocked(fixture.host.request);
    const implementation = request.getMockImplementation()!;
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let deleteStarts = 0;
    request.mockImplementation(async (method, params) => {
      if (method === "factory.write.issue.delete") {
        deleteStarts += 1;
        if (deleteStarts === 1) {
          await firstGate;
          // The reader switched stores while the first deletion was in flight.
          factory.state.workspaceId = "beta";
        }
      }
      return implementation(method, params);
    });

    (container.querySelector(".factory-cleanup") as HTMLElement).click();
    (container.querySelector('.factory-cleanup-menu [role="menuitem"]') as HTMLElement).click();
    await settle(() => expect(container.querySelector(".factory-cleanup-confirm")).not.toBeNull());
    [...container.querySelectorAll(".factory-cleanup-confirm button")]
      .find((button) => (button.textContent ?? "").includes("Delete completed"))!
      .click();

    await settle(() => expect(deleteStarts).toBe(1));
    releaseFirst();
    await settle(() =>
      expect(
        container.querySelector<HTMLButtonElement>(".factory-cleanup")!
          .querySelector(".session-run-spinner"),
      ).toBeNull(),
    );
    // The remaining completed ticket was never sent to the new store.
    expect(deleteStarts).toBe(1);
    expect(
      [...container.querySelectorAll(".sr-only")].map((node) => node.textContent ?? "").join(" | "),
    ).toContain("the selected store changed");
  });

  it("stops the background run when the connection drops", async () => {
    const { container, factory, fixture } = mountReusedPage(
      { enabled: true, allowDelete: true },
      {
        closedRows: [row("a4", { title: "Another done ticket", status: "closed" })],
      },
    );
    await settle(() => expect(factory.state.loaded).toBe(true));
    const request = vi.mocked(fixture.host.request);
    const implementation = request.getMockImplementation()!;
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let deleteStarts = 0;
    request.mockImplementation(async (method, params) => {
      if (method === "factory.write.issue.delete") {
        deleteStarts += 1;
        if (deleteStarts === 1) {
          await firstGate;
          // The Gateway goes away while the first deletion is in flight.
          fixture.connection.connected = false;
          fixture.notify();
        }
      }
      return implementation(method, params);
    });

    (container.querySelector(".factory-cleanup") as HTMLElement).click();
    (container.querySelector('.factory-cleanup-menu [role="menuitem"]') as HTMLElement).click();
    await settle(() => expect(container.querySelector(".factory-cleanup-confirm")).not.toBeNull());
    [...container.querySelectorAll(".factory-cleanup-confirm button")]
      .find((button) => (button.textContent ?? "").includes("Delete completed"))!
      .click();

    releaseFirst();
    // The write surface goes away with the connection, but the run itself must
    // stop at the next iteration and send nothing more.
    await settle(() => expect(container.querySelector(".factory-cleanup")).toBeNull());
    expect(deleteStarts).toBe(1);

    // Reconnecting restores the board; the settled run is no longer busy and
    // still reports what it left behind.
    fixture.connection.connected = true;
    fixture.notify();
    await settle(() =>
      expect(container.querySelector<HTMLButtonElement>(".factory-cleanup")).not.toBeNull(),
    );
    const trigger = container.querySelector<HTMLButtonElement>(".factory-cleanup")!;
    expect(trigger.querySelector(".session-run-spinner")).toBeNull();
    await settle(() => expect(trigger.disabled).toBe(false));
    expect(deleteStarts).toBe(1);
    expect(
      [...container.querySelectorAll(".sr-only")].map((node) => node.textContent ?? "").join(" | "),
    ).toContain("the connection dropped");
  });

  it("handles an empty cleanup set without offering the delete", async () => {
    const { container, factory } = mountReusedPage({ enabled: true, allowDelete: true });
    await settle(() => expect(factory.state.loaded).toBe(true));
    factory.state.cards = factory.state.cards.filter((card) => card.status !== "closed");
    factory.notify();
    (container.querySelector(".factory-cleanup") as HTMLElement).click();
    (container.querySelector('.factory-cleanup-menu [role="menuitem"]') as HTMLElement).click();
    await settle(() => expect(container.querySelector(".factory-cleanup-confirm")).not.toBeNull());
    const confirm = container.querySelector(".factory-cleanup-confirm")!;
    expect(confirm.textContent).toContain("Nothing completed to delete here.");
    const go = [...confirm.querySelectorAll("button")].find((button) =>
      (button.textContent ?? "").includes("Delete completed"),
    ) as HTMLButtonElement;
    expect(go.disabled).toBe(true);
  });

  it("offers the session cascade unchecked and sends no session delete by default", async () => {
    const { container, factory, calls, fixture } = mountReusedPage(
      { enabled: true, allowDelete: true },
      {
        sessionRows: [
          {
            key: "agent:programador:done",
            sessionId: "s-done",
            lifecycleRevision: "rev-done",
            hasActiveRun: false,
            status: "idle",
            pluginExtensions: ticketExtension("a3"),
          },
        ],
      },
    );
    await settle(() => expect(factory.state.loaded).toBe(true));
    (container.querySelector(".factory-cleanup") as HTMLElement).click();
    (container.querySelector('.factory-cleanup-menu [role="menuitem"]') as HTMLElement).click();
    await settle(() =>
      expect(container.querySelector(".factory-cleanup-confirm")).not.toBeNull(),
    );
    const confirm = () => container.querySelector(".factory-cleanup-confirm")!;
    // The count names the linked candidates before the reader chooses.
    await settle(() =>
      expect(confirm().textContent).toContain("1 of 1 tickets have a linked session."),
    );
    const option = confirm().querySelector<HTMLInputElement>(
      ".factory-cleanup-confirm__option--sessions input",
    )!;
    expect(option.checked).toBe(false);
    expect(option.disabled).toBe(false);

    [...confirm().querySelectorAll("button")]
      .find((button) => (button.textContent ?? "").includes("Delete completed"))!
      .click();
    await settle(() =>
      expect(calls.filter((method) => method === "sessions.delete")).toHaveLength(0),
    );
    expect(calls.filter((method) => method === "factory.write.issue.delete")).toHaveLength(1);
    // Unchecked is the previous behaviour, exactly: no session was touched.
    expect(
      (fixture.host.request as unknown as { mock: { calls: [string, unknown][] } }).mock.calls.filter(
        ([method]) => method === "sessions.delete",
      ),
    ).toHaveLength(0);
  });

  it("deletes exactly the linked session of a deleted ticket when checked", async () => {
    const { container, factory, calls, fixture } = mountReusedPage(
      { enabled: true, allowDelete: true },
      {
        sessionRows: [
          {
            key: "agent:programador:done",
            sessionId: "s-done",
            lifecycleRevision: "rev-done",
            hasActiveRun: false,
            status: "idle",
            pluginExtensions: ticketExtension("a3"),
          },
        ],
      },
    );
    await settle(() => expect(factory.state.loaded).toBe(true));
    (container.querySelector(".factory-cleanup") as HTMLElement).click();
    (container.querySelector('.factory-cleanup-menu [role="menuitem"]') as HTMLElement).click();
    await settle(() => expect(container.querySelector(".factory-cleanup-confirm")).not.toBeNull());
    const confirm = container.querySelector(".factory-cleanup-confirm")!;
    await settle(() =>
      expect(confirm.textContent).toContain("1 of 1 tickets have a linked session."),
    );
    const option = confirm.querySelector<HTMLInputElement>(
      ".factory-cleanup-confirm__option--sessions input",
    )!;
    option.click();
    // The reactive write settles before the next task, as it would for a user
    // clicking twice; without this the test would read the pre-click state.
    await settle(() => expect(option.checked).toBe(true));
    expect(
      container.querySelector<HTMLInputElement>(".factory-cleanup-confirm__option--sessions input")!
        .checked,
    ).toBe(true);

    const current = container.querySelector(".factory-cleanup-confirm")!;
    [...current.querySelectorAll("button")]
      .find((button) => (button.textContent ?? "").includes("Delete completed"))!
      .click();
    await settle(() =>
      expect(calls.filter((method) => method === "sessions.delete")).toHaveLength(1),
    );
    const deletes = (
      fixture.host.request as unknown as { mock: { calls: [string, unknown][] } }
    ).mock.calls.filter(([method]) => method === "sessions.delete");
    // The delete is fenced on the row it was planned from, transcript included.
    expect(deletes[0]![1]).toEqual({
      key: "agent:programador:done",
      expectedSessionId: "s-done",
      expectedLifecycleRevision: "rev-done",
      deleteTranscript: true,
    });
    // The outcome reports what the run did.
    await settle(() =>
      expect(container.querySelector(".factory-cleanup-outcome")?.textContent).toContain(
        "Deleted sessions (1)",
      ),
    );
    expect(factory.state.cards.some((card) => card.id === "a3")).toBe(false);
  });

  it("keeps the session option visible but disabled when nothing is linked", async () => {
    const { container, factory } = mountReusedPage({ enabled: true, allowDelete: true });
    await settle(() => expect(factory.state.loaded).toBe(true));
    (container.querySelector(".factory-cleanup") as HTMLElement).click();
    (container.querySelector('.factory-cleanup-menu [role="menuitem"]') as HTMLElement).click();
    await settle(() => expect(container.querySelector(".factory-cleanup-confirm")).not.toBeNull());
    const confirm = container.querySelector(".factory-cleanup-confirm")!;
    await settle(() =>
      expect(confirm.textContent).toContain("None of these tickets has a linked session."),
    );
    const option = confirm.querySelector<HTMLInputElement>(
      ".factory-cleanup-confirm__option--sessions input",
    )!;
    expect(option.disabled).toBe(true);
    expect(option.checked).toBe(false);
    // The ticket deletion is untouched by the disabled option.
    expect(
      [...confirm.querySelectorAll("button")].find((button) =>
        (button.textContent ?? "").includes("Delete completed"),
      ),
    ).not.toBeUndefined();
  });


  it("keeps a closed child of an open epic out of the confirmed set", async () => {
    const { container, factory, fixture } = mountReusedPage(
      { enabled: true, allowDelete: true },
      {
        openRows: [row("epic-open", { title: "Open epic", issueType: "epic", status: "open" })],
        closedRows: [
          row("kid", { title: "Closed child", status: "closed", parentId: "epic-open" }),
        ],
      },
    );
    await settle(() => expect(factory.state.loaded).toBe(true));
    (container.querySelector(".factory-cleanup") as HTMLElement).click();
    (container.querySelector('.factory-cleanup-menu [role="menuitem"]') as HTMLElement).click();
    await settle(() => expect(container.querySelector(".factory-cleanup-confirm")).not.toBeNull());
    const confirm = () => container.querySelector(".factory-cleanup-confirm")!;
    // The copy states the rule and names the epic that keeps the child.
    await settle(() =>
      expect(confirm().textContent).toContain(
        "Skipped 1 closed tickets because their epic is still open.",
      ),
    );
    expect(confirm().textContent).toContain("epic-open");
    const option = confirm().querySelector<HTMLInputElement>(
      ".factory-cleanup-confirm__option--open-epic input",
    )!;
    expect(option.checked).toBe(false);
    expect(option.disabled).toBe(false);

    const request = vi.mocked(fixture.host.request);
    [...confirm().querySelectorAll("button")]
      .find((button) => (button.textContent ?? "").includes("Delete completed"))!
      .click();
    await settle(() =>
      expect(
        request.mock.calls.filter(([method]) => method === "factory.write.issue.delete"),
      ).toHaveLength(1),
    );
    const [, params] = request.mock.calls.find(
      ([method]) => method === "factory.write.issue.delete",
    )!;
    expect((params as { allowOpenEpicChildren?: boolean }).allowOpenEpicChildren).toBeUndefined();
    // The child stayed on the board with its epic.
    expect(factory.state.cards.some((card) => card.id === "kid")).toBe(true);
  });

  it("deletes an open-epic child only when the reader opts in", async () => {
    const { container, factory, fixture } = mountReusedPage(
      { enabled: true, allowDelete: true },
      {
        openRows: [row("epic-open", { title: "Open epic", issueType: "epic", status: "open" })],
        closedRows: [
          row("kid", { title: "Closed child", status: "closed", parentId: "epic-open" }),
        ],
      },
    );
    await settle(() => expect(factory.state.loaded).toBe(true));
    (container.querySelector(".factory-cleanup") as HTMLElement).click();
    (container.querySelector('.factory-cleanup-menu [role="menuitem"]') as HTMLElement).click();
    await settle(() => expect(container.querySelector(".factory-cleanup-confirm")).not.toBeNull());
    const option = container.querySelector<HTMLInputElement>(
      ".factory-cleanup-confirm__option--open-epic input",
    )!;
    option.click();
    await settle(() => expect(option.checked).toBe(true));
    expect(container.querySelector(".factory-cleanup-confirm")!.textContent).toContain(
      "Also delete 1 closed children of epics that are still open",
    );

    const request = vi.mocked(fixture.host.request);
    [...container.querySelectorAll(".factory-cleanup-confirm button")]
      .find((button) => (button.textContent ?? "").includes("Delete completed"))!
      .click();
    await settle(() =>
      expect(
        request.mock.calls.filter(([method]) => method === "factory.write.issue.delete"),
      ).toHaveLength(2),
    );
    for (const [, params] of request.mock.calls.filter(
      ([method]) => method === "factory.write.issue.delete",
    )) {
      expect((params as { allowOpenEpicChildren?: boolean }).allowOpenEpicChildren).toBe(true);
    }
    // The opt-in was explicit for the run, not a remembered default.
    await settle(() =>
      expect(container.querySelector(".factory-cleanup-outcome")).not.toBeNull(),
    );
    expect(container.querySelector(".factory-cleanup-outcome")!.textContent).not.toContain(
      "Kept",
    );
  });

  it("skips and reports an active linked session instead of deleting it", async () => {
    const { container, factory, calls } = mountReusedPage(
      { enabled: true, allowDelete: true },
      {
        sessionRows: [
          {
            key: "agent:programador:busy",
            sessionId: "s-busy",
            lifecycleRevision: "rev-busy",
            hasActiveRun: true,
            status: "running",
            pluginExtensions: ticketExtension("a3"),
          },
        ],
      },
    );
    await settle(() => expect(factory.state.loaded).toBe(true));
    (container.querySelector(".factory-cleanup") as HTMLElement).click();
    (container.querySelector('.factory-cleanup-menu [role="menuitem"]') as HTMLElement).click();
    await settle(() => expect(container.querySelector(".factory-cleanup-confirm")).not.toBeNull());
    const confirm = container.querySelector(".factory-cleanup-confirm")!;
    await settle(() =>
      expect(confirm.textContent).toContain("1 of 1 tickets have a linked session."),
    );
    const option = confirm.querySelector<HTMLInputElement>(
      ".factory-cleanup-confirm__option--sessions input",
    )!;
    option.click();
    await settle(() => expect(option.checked).toBe(true));
    const current = container.querySelector(".factory-cleanup-confirm")!;
    [...current.querySelectorAll("button")]
      .find((button) => (button.textContent ?? "").includes("Delete completed"))!
      .click();
    await settle(() =>
      expect(container.querySelector(".factory-cleanup-outcome")).not.toBeNull(),
    );
    const outcome = container.querySelector(".factory-cleanup-outcome")!;
    expect(outcome.textContent).toContain("Skipped sessions (1)");
    expect(outcome.textContent).toContain("active run");
    expect(outcome.textContent).toContain("agent:programador:busy");
    expect(calls.filter((method) => method === "sessions.delete")).toHaveLength(0);
    // The ticket is still deleted; only the session is retained.
    expect(factory.state.cards.some((card) => card.id === "a3")).toBe(false);
  });

  it("cleans up ticket-linked sessions: gone factory delete, existing factory archive", async () => {
    const { container, factory, calls } = mountReusedPage(
      { enabled: true },
      {
        sessionRows: [
          {
            key: "agent:programador:gone",
            sessionId: "s-gone",
            hasActiveRun: false,
            status: "idle",
            pluginExtensions: ticketExtension("a-missing"),
          },
          {
            key: "agent:programador:open",
            sessionId: "s-open",
            hasActiveRun: false,
            status: "idle",
            pluginExtensions: ticketExtension("a1"),
          },
          {
            key: "agent:programador:busy",
            sessionId: "s-busy",
            hasActiveRun: true,
            status: "running",
            pluginExtensions: ticketExtension("a-missing-too"),
          },
          {
            key: "agent:programador:other",
            sessionId: "s-other",
            hasActiveRun: false,
            status: "idle",
            pluginExtensions: ticketExtension("a1", "beta"),
          },
          // A full row without the extension is unlinked, not unknown.
          { key: "agent:programador:unlinked", sessionId: "s-unlinked", hasActiveRun: false },
        ],
        missingIssues: ["a-missing"],
      },
    );
    await settle(() => expect(factory.state.loaded).toBe(true));

    (container.querySelector(".factory-cleanup") as HTMLElement).click();
    await settle(() =>
      expect(container.querySelectorAll('.factory-cleanup-menu [role="menuitem"]')).toHaveLength(2),
    );
    const sessionsItem = [
      ...container.querySelectorAll<HTMLButtonElement>('.factory-cleanup-menu [role="menuitem"]'),
    ].find((item) => (item.textContent ?? "").includes("Cleanup old sessions"))!;
    sessionsItem.click();

    await settle(() => expect(container.querySelector(".factory-sessions-cleanup")).not.toBeNull());
    const dialog = () => container.querySelector(".factory-sessions-cleanup")!;
    expect(dialog().textContent).toContain('workspace "alpha"');
    expect(dialog().textContent).toContain("1 to delete");
    expect(dialog().textContent).toContain("1 to archive");
    expect(dialog().textContent).toContain("1 to skip");
    expect(dialog().textContent).toContain(
      "Any existing ticket — open, in progress, blocked or done — archives its session.",
    );

    const run = [...dialog().querySelectorAll("button")].find((button) =>
      (button.textContent ?? "").includes("Run cleanup"),
    )!;
    run.click();
    await settle(() => expect(dialog().textContent).toContain("Deleted 1 · Archived 1 · Skipped 1."));

    expect(calls).toContain("sessions.delete");
    expect(calls).toContain("sessions.patch");
    const deletes = calls.filter((method) => method === "sessions.delete");
    expect(deletes).toHaveLength(1);
    expect(calls.filter((method) => method === "sessions.patch")).toHaveLength(1);
    // The active run is reported as skipped, not deleted or archived.
    expect(dialog().textContent).toContain("agent:programador:busy — active run");
    // The other workspace's link and the unlinked row are out of scope entirely.
    expect(dialog().textContent).not.toContain("agent:programador:other");
    expect(dialog().textContent).not.toContain("agent:programador:unlinked");
  });

  it("refuses the session cleanup without operator.admin for deletions", async () => {
    const { container, factory, calls, fixture } = mountReusedPage(
      { enabled: true },
      {
        sessionRows: [
          {
            key: "agent:programador:gone",
            sessionId: "s-gone",
            hasActiveRun: false,
            status: "idle",
            pluginExtensions: ticketExtension("a-missing"),
          },
        ],
        missingIssues: ["a-missing"],
      },
    );
    await settle(() => expect(factory.state.loaded).toBe(true));
    fixture.connection.canAdmin = false;
    fixture.connection.canWrite = true;

    (container.querySelector(".factory-cleanup") as HTMLElement).click();
    await settle(() =>
      expect(container.querySelectorAll('.factory-cleanup-menu [role="menuitem"]')).toHaveLength(2),
    );
    [
      ...container.querySelectorAll<HTMLButtonElement>('.factory-cleanup-menu [role="menuitem"]'),
    ]
      .find((item) => (item.textContent ?? "").includes("Cleanup old sessions"))!
      .click();
    await settle(() => expect(container.querySelector(".factory-sessions-cleanup")).not.toBeNull());

    const dialog = container.querySelector(".factory-sessions-cleanup")!;
    expect(dialog.textContent).toContain("operator.admin");
    const run = [...dialog.querySelectorAll("button")].find((button) =>
      (button.textContent ?? "").includes("Run cleanup"),
    ) as HTMLButtonElement;
    expect(run.disabled).toBe(true);
    expect(calls).not.toContain("sessions.delete");
  });

  it("reports a partial session cleanup failure without hiding the rest", async () => {
    const { container, factory, calls } = mountReusedPage(
      { enabled: true },
      {
        sessionRows: [
          {
            key: "agent:programador:gone-a",
            sessionId: "s-gone-a",
            hasActiveRun: false,
            status: "idle",
            pluginExtensions: ticketExtension("a-missing"),
          },
          {
            key: "agent:programador:gone-b",
            sessionId: "s-gone-b",
            hasActiveRun: false,
            status: "idle",
            pluginExtensions: ticketExtension("a-missing-two"),
          },
          {
            key: "agent:programador:open",
            sessionId: "s-open",
            hasActiveRun: false,
            status: "idle",
            pluginExtensions: ticketExtension("a1"),
          },
        ],
        missingIssues: ["a-missing", "a-missing-two"],
        failSessionDeletes: ["agent:programador:gone-b"],
      },
    );
    await settle(() => expect(factory.state.loaded).toBe(true));

    (container.querySelector(".factory-cleanup") as HTMLElement).click();
    await settle(() =>
      expect(container.querySelectorAll('.factory-cleanup-menu [role="menuitem"]')).toHaveLength(2),
    );
    [
      ...container.querySelectorAll<HTMLButtonElement>('.factory-cleanup-menu [role="menuitem"]'),
    ]
      .find((item) => (item.textContent ?? "").includes("Cleanup old sessions"))!
      .click();
    await settle(() => expect(container.querySelector(".factory-sessions-cleanup")).not.toBeNull());

    [
      ...container.querySelectorAll<HTMLButtonElement>(".factory-sessions-cleanup button"),
    ]
      .find((button) => (button.textContent ?? "").includes("Run cleanup"))!
      .click();
    await settle(() =>
      expect(container.querySelector(".factory-sessions-cleanup")?.textContent).toContain(
        "Cleanup failures: 1",
      ),
    );
    const text = container.querySelector(".factory-sessions-cleanup")!.textContent ?? "";
    expect(text).toContain("Deleted 1 · Archived 1 · Skipped 0.");
    expect(text).toContain("agent:programador:gone-b");
    expect(calls.filter((method) => method === "sessions.delete")).toHaveLength(2);
    expect(calls).toContain("sessions.patch");
  });

  it("keeps the ticket menu open while the assignee picker is used", async () => {
    const { container, factory, calls } = mountReusedPage({ enabled: true });
    await settle(() => expect(factory.state.loaded).toBe(true));
    (container.querySelector(".factory-card__menu-trigger") as HTMLElement).click();
    await settle(() => expect(container.querySelector(".factory-card__action-menu-panel")).not.toBeNull());
    const panel = container.querySelector<HTMLElement>(".factory-card__action-menu-panel")!;
    const hide = vi.spyOn(panel, "hidePopover");
    hide.mockClear();

    // Clicking the assignee control opens a picker; it is not a ticket action.
    const keepOpen = panel.querySelectorAll("[data-factory-menu-keep-open]")[1];
    expect(keepOpen).not.toBeNull();
    const pickerControl = document.createElement("button");
    keepOpen!.append(pickerControl);
    pickerControl.dispatchEvent(
      new MouseEvent("click", { bubbles: true }),
    );
    pickerControl.remove();
    expect(hide).not.toHaveBeenCalled();

    // A real action still dismisses the menu.
    const edit = [...panel.querySelectorAll("button")].find((button) =>
      (button.textContent ?? "").includes("Edit"),
    )!;
    edit.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(hide).toHaveBeenCalled();
  });

  it("keeps one Run menu and explains Automatic when the scheduler is not enabled", async () => {
    // A read-only board has no launch control at all.
    const readOnly = mountReusedPage({ enabled: false });
    await settle(() => expect(readOnly.factory.state.loaded).toBe(true));
    expect(readOnly.container.querySelector(".factory-scheduler")).toBeNull();
    readOnly.container.remove();

    // Without a scheduler the menu still starts one ticket, and Automatic says why not.
    const off = mountReusedPage({ enabled: true });
    await settle(() => expect(off.factory.state.loaded).toBe(true));
    expect(off.container.querySelector(".factory-scheduler")).not.toBeNull();
    const automaticOff = off.container.querySelector<HTMLButtonElement>(
      '#factory-run-menu [role="menuitemcheckbox"]',
    )!;
    expect(automaticOff.disabled).toBe(true);
    expect(automaticOff.getAttribute("title")).toBe(
      "Automatic scheduling is not enabled for this workspace",
    );
    expect(off.container.querySelector('#factory-run-menu [role="menuitem"]')?.hasAttribute("disabled")).toBe(false);
    off.container.remove();

    const on = mountReusedPage(
      { enabled: true },
      { scheduler: { enabled: true, capacity: 2, pollIntervalMs: 30_000 } },
    );
    await settle(() => expect(on.factory.state.loaded).toBe(true));
    const control = on.container.querySelector(".factory-scheduler > button") as HTMLElement;
    expect(control).not.toBeNull();
    // The trigger only opens the menu; it never claims a state of its own.
    expect(control.getAttribute("aria-label")).toBe("Scheduler");
    expect(control.getAttribute("aria-haspopup")).toBe("menu");
    expect(control.querySelector(".factory-action-label")?.textContent).toBe("Scheduler");
  });

  it("starts and pauses the Gateway-owned scheduler from the mounted page", async () => {
    const { container, factory, calls } = mountReusedPage(
      { enabled: true },
      { scheduler: { enabled: true, capacity: 1, pollIntervalMs: 60_000 } },
    );
    await settle(() => expect(factory.state.loaded).toBe(true));
    const automatic = () =>
      container.querySelector<HTMLButtonElement>('#factory-run-menu [role="menuitemcheckbox"]')!;
    await settle(() => expect(automatic().hasAttribute("disabled")).toBe(false));
    automatic().click();
    await settle(() => expect(automatic().getAttribute("aria-checked")).toBe("true"));
    expect(calls).toContain("factory.scheduler.start");
    // The page never launches automatic work any more: the service owns it.
    expect(calls.filter((method) => method === "sessions.create")).toEqual([]);
    // Blocked intent stays visible without exposing the backend service reason.
    await settle(() =>
      expect(container.querySelector(".factory-scheduler__status")?.textContent).toContain(
        "Reconciling scheduler state",
      ),
    );
    expect(container.textContent).not.toContain("api.runtime.gateway.request is restricted");
    automatic().click();
    await settle(() => expect(automatic().getAttribute("aria-checked")).toBe("false"));
    expect(calls).toContain("factory.scheduler.pause");
    expect(calls.filter((method) => method === "sessions.create")).toEqual([]);
  });

  it("renders the authoritative state another tab set", async () => {
    const { container, factory, calls } = mountReusedPage(
      { enabled: true },
      {
        scheduler: { enabled: true, capacity: 1, pollIntervalMs: 60_000 },
        schedulerInitial: { state: "playing", boardFilter: "__all__", reason: "launch requested" },
      },
    );
    await settle(() => expect(factory.state.loaded).toBe(true));
    const automatic = () =>
      container.querySelector<HTMLButtonElement>('#factory-run-menu [role="menuitemcheckbox"]')!;
    const next = () => container.querySelector<HTMLButtonElement>('#factory-run-menu [role="menuitem"]')!;
    await settle(() => expect(automatic().getAttribute("aria-checked")).toBe("true"));
    expect(automatic().getAttribute("title")).toBe("Pause scheduling");
    expect(next().hasAttribute("disabled")).toBe(true);
    expect(calls.filter((method) => method === "sessions.create")).toEqual([]);
  });

  it("announces a newly confirmed automatic launch outside the toolbar", async () => {
    const page = mountReusedPage(
      { enabled: true },
      {
        scheduler: { enabled: true, capacity: 1, pollIntervalMs: 60_000 },
        schedulerInitial: {
          state: "playing",
          boardFilter: "__all__",
          launchReceiptCursor: 4,
          launchReceipts: [],
        },
      },
    );
    await settle(() => expect(page.factory.state.loaded).toBe(true));
    await settle(() => expect(page.calls).toContain("factory.scheduler.status"));
    const toolbarBefore = page.container.querySelector(".factory-toolbar")?.textContent;
    page.setSchedulerState({
      launchReceiptCursor: 5,
      launchReceipts: [{
        id: "alpha:a1:agent:programador:auto",
        sequence: 5,
        workspaceId: "alpha",
        ticketId: "a1",
        title: "Ready ticket",
        reason: "P2; leaf at depth 0",
        sessionKey: "agent:programador:auto",
        schedulerToken: "automation:factory:scheduler",
        acceptedAt: new Date().toISOString(),
      }],
    });
    window.dispatchEvent(new Event("online"));
    await vi.advanceTimersByTimeAsync(100);
    await settle(() =>
      expect(document.querySelector(".factory-scheduler-notifications")?.textContent).toContain(
        "a1 · Ready ticket",
      ),
    );
    const layer = document.querySelector(".factory-scheduler-notifications")!;
    expect(layer.textContent).not.toContain("P2; leaf at depth 0");
    expect(page.container.querySelector(".factory-toolbar")?.textContent).toBe(toolbarBefore);
    (layer.querySelector(".toast__action") as HTMLButtonElement).click();
    expect(page.fixture.host.sessions.open).toHaveBeenCalledWith({ sessionKey: "agent:programador:auto" });
  });

  it("still starts one ticket from Next on the mounted page", async () => {
    const { container, factory, calls } = mountReusedPage(
      { enabled: true },
      { assigned: true, repository: "/srv/project", worktreeMode: "managed", scheduler: { enabled: true, capacity: 1, pollIntervalMs: 60_000 } },
    );
    await settle(() => expect(factory.state.loaded).toBe(true));
    const next = () => container.querySelector<HTMLButtonElement>('#factory-run-menu [role="menuitem"]')!;
    await settle(() => expect(next().hasAttribute("disabled")).toBe(false));
    next().click();
    await settle(() =>
      expect(calls.filter((method) => method === "factory.write.ticket.phaseDispatch")).toHaveLength(1),
    );
    await settle(() =>
      expect(document.querySelector(".factory-scheduler-notifications")?.textContent).toContain(
        "a1 · Ready ticket",
      ),
    );
    expect(calls).not.toContain("factory.scheduler.start");
  });
  it("reads the body once and does not reread it on a presentation refresh", async () => {
    const { container, factory, calls } = mountReusedPage({ enabled: false });
    await settle(() => expect(factory.state.loaded).toBe(true));
    (container.querySelector(".factory-card") as HTMLElement).click();
    await settle(() =>
      expect(container.querySelector(".factory-detail__text")?.textContent ?? "").toContain(
        "Ticket description from the store",
      ),
    );

    const reads = () => calls.filter((method) => method === "factory.viewer.issues.read").length;
    const snapshots = () =>
      calls.filter((method) => method === "factory.viewer.snapshot.read").length;
    const issueReads = reads();
    const snapshotReads = snapshots();
    (container.querySelector(".factory-refresh") as HTMLElement).click();
    // The refresh republished the presentation; it did not ask for the body again.
    await settle(() => expect(snapshots()).toBeGreaterThan(snapshotReads));
    expect(reads()).toBe(issueReads);

    // The loaded body is still there and no placeholder replaced it.
    expect(container.querySelector(".factory-detail__text")?.textContent ?? "").toContain(
      "Ticket description from the store",
    );
    expect(container.querySelector(".factory-detail")?.textContent ?? "").not.toContain(
      "Loading the ticket body",
    );
  });

  it("says a deleted ticket is gone instead of offering a retry", async () => {
    const { container, factory } = mountReusedPage(
      { enabled: false },
      { missingIssues: ["a1"] },
    );
    await settle(() => expect(factory.state.loaded).toBe(true));
    (container.querySelector(".factory-card") as HTMLElement).click();
    await settle(() => expect(container.querySelector(".factory-detail")).not.toBeNull());

    await settle(() =>
      expect(container.textContent).toContain("This ticket no longer exists."),
    );
    expect(container.querySelector(".factory-detail")?.textContent ?? "").not.toContain("Retry");
  });

  it("closes a link-opened drawer once the ticket no longer exists", async () => {
    const { container, factory, reads } = mountReusedPage(
      { enabled: false },
      {
        parentId: "ob-root",
        related: [],
        linked: { "ob-root": { title: "Root epic", status: "open", issueType: "epic" } },
        // The row answers the link once; by the time the drawer asks for the
        // body, the record is gone.
        goneAfterFirstRead: ["ob-root"],
      },
    );
    await settle(() => expect(factory.state.loaded).toBe(true));
    (container.querySelector(".factory-card") as HTMLElement).click();
    await settle(() => expect(container.querySelector(".factory-detail")).not.toBeNull());

    const parent = container.querySelector<HTMLButtonElement>(".factory-detail__ticket-link--inline");
    expect(parent).not.toBeNull();
    parent!.click();
    // The link answers once, then the body read finds the record gone.
    await settle(() => expect(reads.filter((id) => id === "ob-root")).toHaveLength(2));

    await settle(() => expect(factory.state.detailCardId).toBeNull());
    expect(container.querySelector(".factory-detail")).toBeNull();
  });

  it("ignores a late body answer for a ticket that is no longer open", async () => {
    const { container, factory, releaseIssue } = mountReusedPage(
      { enabled: false },
      // The parent link is card metadata, not body content, so it is available
      // while the first body read is still in flight.
      { parentId: "a2", related: [], holdIssueIds: ["a1"] },
    );
    await settle(() => expect(factory.state.loaded).toBe(true));
    (container.querySelector(".factory-card") as HTMLElement).click();
    await settle(() => expect(container.querySelector(".factory-detail")).not.toBeNull());

    // Open the parent while the first body read is still in flight.
    const link = container.querySelector<HTMLButtonElement>(".factory-detail__ticket-link--inline");
    expect(link).not.toBeNull();
    link!.click();
    await settle(() => expect(factory.state.detailCardId).toBe("a2"));
    await settle(() =>
      expect(container.querySelector(".factory-detail__text")?.textContent ?? "").toContain(
        "Ticket description from the store",
      ),
    );

    releaseIssue("a1", "Late first body");
    await settle(() =>
      expect(container.querySelector(".factory-detail")?.textContent ?? "").not.toContain(
        "Late first body",
      ),
    );
    expect(container.querySelector(".factory-detail__text")?.textContent ?? "").toContain(
      "Ticket description from the store",
    );
  });

  it("orders the ticket menu and opens move/assign as submenus", async () => {
    const { container, factory, calls } = mountReusedPage({ enabled: true });
    await settle(() => expect(factory.state.loaded).toBe(true));
    (container.querySelector(".factory-card__menu-trigger") as HTMLElement).click();
    await settle(() => expect(container.querySelector(".factory-card__action-menu-panel")).not.toBeNull());
    const panel = container.querySelector<HTMLElement>(".factory-card__action-menu-panel")!;

    // Top-level order: Start, Edit, Archive, Delete, Move to, Assign agent.
    const labels = [...panel.querySelectorAll<HTMLElement>("button, summary")].map((node) =>
      (node.textContent ?? "").trim(),
    );
    const wanted = ["Start", "Edit", "Archive", "Delete", "Move to", "Assign agent"].map((prefix) =>
      labels.findIndex((label) => label.startsWith(prefix)),
    );
    expect(wanted.every((index) => index >= 0)).toBe(true);
    expect([...wanted].sort((left, right) => left - right)).toEqual(wanted);

    // The move submenu lists destinations and writes through the guarded path.
    const move = [...panel.querySelectorAll<HTMLElement>("summary")].find((node) =>
      (node.textContent ?? "").includes("Move to"),
    )!;
    (move.parentElement as HTMLDetailsElement).open = true;
    const closed = [...panel.querySelectorAll<HTMLButtonElement>("[role='menuitemradio']")].find(
      (button) => (button.textContent ?? "").trim() === "Closed",
    )!;
    closed.click();
    await settle(() =>
      expect(calls.filter((method) => method === "factory.write.issue.status")).toHaveLength(1),
    );
    // Choosing a destination is an action inside the submenu, not a reason to
    // tear the menu down before the write lands.
    expect(panel.isConnected).toBe(true);
  });

  it("styles the two submenus with the same shared contract", async () => {
    const { container, factory } = mountReusedPage(
      { enabled: true },
      { assigned: true },
    );
    await settle(() => expect(factory.state.loaded).toBe(true));
    (container.querySelector(".factory-card__menu-trigger") as HTMLElement).click();
    const panel = await settle(() => {
      const found = container.querySelector<HTMLElement>(".factory-card__action-menu-panel");
      expect(found).not.toBeNull();
      return found!;
    });

    const submenus = [...panel.querySelectorAll<HTMLElement>("details.factory-card__menu-submenu")];
    expect(submenus).toHaveLength(2);
    // Same wrapper classes, same trigger classes, same item classes.
    const summaries = submenus.map((details) => details.querySelector("summary")!);
    expect(summaries.map((summary) => summary.className)).toEqual([
      "btn",
      "btn",
    ]);
    for (const details of submenus) {
      expect(details.className).toContain("factory-card__menu-submenu");
      const items = [...details.querySelectorAll("li > .btn")];
      expect(items.length).toBeGreaterThan(0);
    }

    // The agent list keeps agent-specific content: an avatar per agent.
    const assign = submenus.find((details) =>
      (details.querySelector("summary")?.textContent ?? "").includes("Assign agent"),
    )!;
    expect(assign.querySelectorAll("[data-test-agent-avatar]").length).toBeGreaterThan(0);
  });

  it("orders the toolbar New, Scheduler, Refresh, Cleanup, Settings with one-word labels", async () => {
    const { container, factory } = mountReusedPage(
      { enabled: true },
      { scheduler: { enabled: true, capacity: 2, pollIntervalMs: 60_000 } },
    );
    await settle(() => expect(factory.state.loaded).toBe(true));
    // Buttons of the toolbar itself, not the entries inside its popovers.
    const actions = [
      ...container.querySelectorAll<HTMLElement>(".factory-heading__actions button"),
    ].filter((button) => button.closest("[popover]") === null);
    const labels = actions.map((button) =>
      (button.querySelector(".factory-action-label")?.textContent ?? button.getAttribute("aria-label") ?? "").trim(),
    );
    // The four controls in the requested order; the dispatcher is gone while a
    // scheduler is configured, because the scheduler supersedes it.
    expect(labels).toEqual(["New", "Scheduler", "Refresh", "Cleanup", "Settings"]);
    expect(container.querySelector(".factory-dispatch")).toBeNull();
    // Each one keeps an accessible name of its own.
    for (const button of actions) {
      expect((button.getAttribute("aria-label") ?? "").length).toBeGreaterThan(0);
    }
    // One visual family (ob-3i5.36 recurrence): every control takes the shared
    // toolbar box, and none keeps the icon-only or ghost variant that made
    // Cleanup borderless and squeezed New's word against its own edge.
    for (const button of actions) {
      expect(button.classList.contains("factory-action")).toBe(true);
      expect(button.classList.contains("btn--icon")).toBe(false);
      expect(button.classList.contains("btn--ghost")).toBe(false);
      // Icon first, then the word it labels, so the label never wraps away.
      expect(button.firstElementChild?.tagName.toLowerCase()).toBe("svg");
      expect(button.lastElementChild?.classList.contains("factory-action-label")).toBe(true);
    }
  });

  it("does not make cards draggable on a read-only surface", async () => {
    const { container, factory } = mountReusedPage({ enabled: false });
    await settle(() => expect(factory.state.loaded).toBe(true));
    const card = container.querySelector<HTMLElement>(".factory-card")!;
    expect(card.getAttribute("draggable")).toBe("false");
  });


  it("collapses empty columns only when the setting says so", async () => {
    const off = mountReusedPage({ enabled: false }, { noTickets: true });
    await settle(() => expect(off.factory.state.loaded).toBe(true));
    expect(off.factory.state.emptyColumnMode).toBe("show");
    expect(off.container.querySelector(".factory-column__rail")).toBeNull();
    off.container.remove();

    const on = mountReusedPage(
      { enabled: false },
      { autoCollapseEmpty: true, noTickets: true },
    );
    await settle(() => expect(on.factory.state.loaded).toBe(true));
    expect(on.factory.state.emptyColumnMode).toBe("collapse");
    expect(on.container.querySelector(".factory-column__rail")).not.toBeNull();
    const openColumn = [...on.container.querySelectorAll(".factory-column")].find((column) =>
      (column.textContent ?? "").includes("Open"),
    )!;
    // The empty Open column remains the expanded fallback.
    expect(openColumn.querySelector(".factory-column__rail")).toBeNull();
    on.container.remove();
  });

  it("keeps Open visible across empty-column display changes", async () => {
    const { container, factory } = mountReusedPage(
      { enabled: false },
      { emptyColumnMode: "hide", noTickets: true },
    );
    await settle(() => expect(factory.state.loaded).toBe(true));

    expect(factory.state.emptyColumnMode).toBe("hide");
    expect(container.querySelectorAll(".factory-column")).toHaveLength(1);
    expect(container.querySelector(".factory-column--open")).not.toBeNull();

    const collapseEmpty = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
      (button) =>
        button.getAttribute("aria-label") === "Collapse empty" ||
        button.textContent?.trim() === "Collapse empty",
    )!;
    collapseEmpty.click();
    await settle(() => expect(factory.state.emptyColumnMode).toBe("collapse"));
    expect(container.querySelectorAll(".factory-column").length).toBeGreaterThan(1);
    expect(container.querySelector(".factory-column--open .factory-column__rail")).toBeNull();
  });

  it("keeps an explicit expand of an empty column and saves only the explicit choice", async () => {
    window.localStorage.clear();
    const { container, factory } = mountReusedPage({ enabled: false }, { autoCollapseEmpty: true });
    await settle(() => expect(factory.state.loaded).toBe(true));

    const blocked = () =>
      [...container.querySelectorAll(".factory-column")].find((column) =>
        (column.textContent ?? "").includes("Blocked"),
      )!;
    // Automatic folding never becomes a saved choice of its own.
    await vi.advanceTimersByTimeAsync(400);
    const saved = () =>
      Object.keys(window.localStorage)
        .filter((key) => key.startsWith("factory.view:"))
        .map((key) => window.localStorage.getItem(key) ?? "");
    expect(saved().every((view) => !view.includes('"collapsedColumns"'))).toBe(true);

    blocked().querySelector<HTMLElement>(".factory-column__rail")!.click();
    await settle(() => expect(blocked().querySelector(".factory-column__rail")).toBeNull());
    await vi.advanceTimersByTimeAsync(400);
    expect(saved().some((view) => view.includes('"expandedColumns":["blocked"]'))).toBe(true);
    expect(saved().every((view) => !view.includes('"collapsedColumns"'))).toBe(true);
  });



  it("offers the agent picker in the card menu only when writable", async () => {
    const readOnly = mountReusedPage({ enabled: false });
    await settle(() => expect(readOnly.factory.state.loaded).toBe(true));
    (readOnly.container.querySelector(".factory-card__menu-trigger") as HTMLElement).click();
    await settle(() =>
      expect(readOnly.container.querySelector(".factory-card__action-menu-panel")).not.toBeNull(),
    );
    expect(
      [...readOnly.container.querySelectorAll<HTMLElement>("summary")].some((node) =>
        (node.textContent ?? "").includes("Assign agent"),
      ),
    ).toBe(false);
    readOnly.container.remove();

    const writable = mountReusedPage({ enabled: true });
    await settle(() => expect(writable.factory.state.loaded).toBe(true));
    (writable.container.querySelector(".factory-card__menu-trigger") as HTMLElement).click();
    await settle(() =>
      expect(writable.container.querySelector(".factory-card__action-menu-panel")).not.toBeNull(),
    );
    // The assignee lives in its own submenu now (ob-3i5.35), not an inline picker.
    const group = [...writable.container.querySelectorAll<HTMLElement>("summary")].find((node) =>
      (node.textContent ?? "").includes("Assign agent"),
    );
    expect(group, "assign submenu in the menu").not.toBeUndefined();
    expect(group!.closest("[data-factory-menu-keep-open]")).not.toBeNull();
    writable.container.remove();
  });

  it("lets an unassigned ticket be assigned from the drawer", async () => {
    const { container, factory } = mountReusedPage({ enabled: true });
    await settle(() => expect(factory.state.loaded).toBe(true));
    (container.querySelector(".factory-card") as HTMLElement).click();
    await settle(() => expect(container.querySelector(".factory-detail")).not.toBeNull());
    // The row is present for an unassigned ticket and carries the picker.
    expect(container.querySelector(".factory-detail__agent-picker")).not.toBeNull();
  });

  it("renders both effective defaults once in the shared contextual menu", async () => {
    const { default: defaults } = await import("../../../src/shared/default-prompt-actions.json");
    const page = mountReusedPage({ enabled: true }, { promptActionsCapability: defaults });
    await settle(() => expect(page.factory.state.loaded).toBe(true));
    (page.container.querySelector(".factory-card__menu-trigger") as HTMLElement).click();
    await settle(() =>
      expect(page.container.querySelector(".factory-card__action-menu-panel")).not.toBeNull(),
    );
    for (const action of defaults) {
      const buttons = [...page.container.querySelectorAll("button")]
        .filter((button) => button.textContent?.trim() === action.title);
      expect(buttons).toHaveLength(1);
    }
    page.container.remove();
  });

  it("shows an actionable error when a prompt action targets an unassigned ticket", async () => {
    const page = mountReusedPage({ enabled: true }, {
      promptActionsCapability: [
        { title: "Check status", text: "check {{ticketId}}", confirm: false },
      ],
    });
    await settle(() => expect(page.factory.state.loaded).toBe(true));
    (page.container.querySelector(".factory-card__menu-trigger") as HTMLElement).click();
    await settle(() =>
      expect(page.container.querySelector('button[title="Check status"]')).not.toBeNull(),
    );
    (page.container.querySelector('button[title="Check status"]') as HTMLButtonElement).click();
    await settle(() =>
      expect(page.container.querySelector('[role="alert"]')?.textContent)
        .toContain("Assign the ticket first"),
    );
    (page.container.querySelector(".toast--error button") as HTMLButtonElement).click();
    await settle(() => expect(page.container.querySelector('[role="alert"]')).toBeNull());
    (page.container.querySelector('button[title="Check status"]') as HTMLButtonElement).click();
    await settle(() =>
      expect(page.container.querySelector('[role="alert"]')?.textContent)
        .toContain("Assign the ticket first"),
    );
    expect(page.calls).not.toContain("sessions.create");
    expect(page.calls).toContain("factory.write.ticket.phaseDispatch");
    expect(page.container.querySelector('button[title="Check status"]')).not.toBeNull();
  });

  it.each([false, true])("checks an assigned in-progress ticket (agent responding: %s)", async (responding) => {
    const { container, factory, calls } = mountReusedPage({ enabled: true }, {
      inProgressAssigned: true,
      promptActionsCapability: [{ title: "Check status", text: "check {{ticketId}}", confirm: false }],
      ...(responding ? { sessionRows: [{
        key: "agent:programador:running",
        hasActiveRun: true,
        pluginExtensions: [{
          pluginId: "factory",
          namespace: "ticket",
          value: { schemaVersion: 1, workspaceId: "alpha", ticketId: "a2", launchSource: "manual", startedAt: "" },
        }],
      }] } : {}),
    });
    await settle(() => expect(factory.state.loaded).toBe(true));
    const running = [...container.querySelectorAll<HTMLElement>(".factory-card")].find((card) =>
      card.textContent?.includes("Running ticket"),
    )!;
    running.querySelector<HTMLElement>(".factory-card__menu-trigger")!.click();
    const getAction = () => container.querySelector<HTMLButtonElement>('button[title="Check status"]');
    await settle(() => expect(getAction()).not.toBeNull());
    getAction()!.click();
    if (responding) {
      await settle(() => expect(container.querySelector('[role="alert"]')?.textContent).toContain("agent is still responding"));
      expect(calls).toContain("factory.write.ticket.phaseDispatch");
    } else {
      await settle(() => expect(calls).toContain("factory.write.ticket.phaseDispatch"));
    }
    expect(calls).not.toContain("sessions.create");
    expect(calls).not.toContain("sessions.send");
    expect(calls).not.toContain("chat.send");
    container.remove();
  });

  it("renders the Otros submenu only when prompt actions are configured", async () => {
    const without = mountReusedPage({ enabled: true });
    await settle(() => expect(without.factory.state.loaded).toBe(true));
    (without.container.querySelector(".factory-card__menu-trigger") as HTMLElement).click();
    await settle(() =>
      expect(without.container.querySelector(".factory-card__action-menu-panel")).not.toBeNull(),
    );
    // The move and assign submenus exist, but no operator action does.
    expect(
      [...without.container.querySelectorAll<HTMLElement>("summary")].some((node) =>
        (node.textContent ?? "").includes("Otros"),
      ),
    ).toBe(false);
    without.container.remove();

    const withActions = mountReusedPage(
      { enabled: true },
      {
        promptActionsCapability: [
          { icon: "search", title: "Check status", text: "check {{ticketId}}", confirm: false },
        ],
      },
    );
    await settle(() => expect(withActions.factory.state.loaded).toBe(true));
    (withActions.container.querySelector(".factory-card__menu-trigger") as HTMLElement).click();
    await settle(() =>
      expect(withActions.container.querySelector(".factory-card__action-menu-panel")).not.toBeNull(),
    );
    // Otros is its own submenu; the move and assign submenus share the class.
    const other = [...withActions.container.querySelectorAll<HTMLElement>("summary")].find((node) =>
      (node.textContent ?? "").includes("Otros"),
    );
    expect(other, "Otros submenu").not.toBeUndefined();
    expect((other!.parentElement as HTMLElement).textContent).toContain("Check status");
    withActions.container.remove();
  });

  it("shows ticket counts, labels and a relative time on the card", async () => {
    const { container, factory } = mountReusedPage();
    await settle(() => expect(factory.state.loaded).toBe(true));

    const card = container.querySelector(".factory-card")!;
    const counts = [...card.querySelectorAll(".factory-card__counts > span:not(.factory-card__scheduler-block)")].map((entry) =>
      (entry.textContent ?? "").trim(),
    );
    expect(counts).toEqual(["2", "1", "3"]);
    expect(card.querySelector(".factory-card__scheduler-block")?.getAttribute("aria-label"))
      .toContain("Scheduler ineligible: unassigned");
    expect(card.querySelector(".factory-card__label")?.textContent).toBe("area:ui");

    const updated = card.querySelector(".factory-card__updated");
    expect(updated, "relative timestamp").not.toBeNull();
    expect(updated!.textContent?.trim().length ?? 0).toBeGreaterThan(0);

    // No invented default agent on an unassigned ticket.
    expect(card.textContent).not.toContain("Default agent");
  });


  it("loads the ticket body when the drawer opens", async () => {
    const { container, factory, calls } = mountReusedPage({ enabled: false });
    await settle(() => expect(factory.state.loaded).toBe(true));

    (container.querySelector(".factory-card") as HTMLElement).click();
    await settle(() => expect(container.querySelector(".factory-detail")).not.toBeNull());

    await settle(() => expect(container.textContent).toContain("Ticket description from the store"));
    expect(container.textContent).toContain("Ticket acceptance from the store");
    expect(container.textContent).toContain("Parent ticket");
    expect(calls).toContain("factory.viewer.issues.read");
  });

  it("does not read the body while disconnected", async () => {
    const fixture = factoryTestHost();
    fixture.connection.connected = false;
    const calls: string[] = [];
    fixture.host.request = vi.fn(async (method: string) => {
      calls.push(method);
      if (method === "factory.viewer.workspaces.list") {
        return { schemaVersion: 1, workspaces: [{ id: "alpha" }], writes: { enabled: false } };
      }
      if (method === "factory.viewer.snapshot.read") return snapshot();
      if (method === "factory.viewer.issues.read") return { schemaVersion: 1, workspaceId: "alpha" };
      throw new Error(`unexpected ${method}`);
    }) as typeof fixture.host.request;

    const transport = createSnapshotTransport({
      call: (method, params) =>
        (fixture.host as unknown as ControlUiHost).request(
          method,
          (params ?? {}) as Record<string, unknown>,
        ),
      ttlMs: 0,
    });
    const factory = createFactoryCapability();
    const container = document.createElement("div");
    document.body.append(container);
    const mounted = createFactoryPage(factory, vi.fn(), {
      requestTransport: transport,
      canWrite: false,
      canCreate: false,
    })(container, createViewContext<Readonly<Record<string, string>>>(fixture.host, {}, true));
    onTestFinished(() => {
      mounted?.dispose?.();
      factory.dispose();
      container.remove();
    });

    // A disconnected surface issues no read at all, body included.
    await settle(() => expect(factory.state.loaded).toBe(false));
    expect(calls).not.toContain("factory.viewer.issues.read");
  });


  it("keeps header actions ordered above tabs with accurate assignment guards", async () => {
    for (const assigned of [false, true]) {
      const { container, factory } = mountReusedPage({ enabled: true }, { assigned });
      await settle(() => expect(factory.state.loaded).toBe(true));
      (container.querySelector(".factory-card") as HTMLElement).click();
      await settle(() => expect(container.querySelector(".factory-detail__actions")).not.toBeNull());
      const bar = container.querySelector(".factory-detail__actions")!;
      expect(bar.previousElementSibling?.classList.contains("factory-detail__header")).toBe(true);
      expect(bar.nextElementSibling?.classList.contains("factory-detail__tabs")).toBe(true);
      const buttons = bar.querySelectorAll<HTMLButtonElement>("button");
      // The viewer always offers one Session action before the status actions;
      // without a link it creates the ticket's session instead of opening one.
      expect([...buttons].map((button) => button.getAttribute("aria-label"))).toEqual([
        "Session", "Start work", "Defer", "Close",
      ]);
      expect(buttons[0]!.disabled).toBe(false);
      expect(buttons[1]!.disabled, buttons[1]!.title).toBe(!assigned);
      expect(buttons[2]!.disabled).toBe(false);
      expect(buttons[3]!.disabled).toBe(false);
      expect(container.querySelectorAll('.factory-detail button[aria-label="Start work"]')).toHaveLength(1);
      container.remove();
    }
  });

  it("does not open an unverified legacy session key directly", async () => {
    const { container, factory, fixture, calls } = mountReusedPage(
      { enabled: true },
      { assigned: true, sessionKey: "agent:programador:live", status: { a1: "in_progress" } },
    );
    await settle(() => expect(factory.state.loaded).toBe(true));
    (container.querySelector(".factory-card") as HTMLElement).click();
    await settle(() => expect(container.querySelector(".factory-detail__actions")).not.toBeNull());
    expect(container.querySelector<HTMLButtonElement>('[aria-label="Resume work"]')).toBeNull();
    const open = container.querySelector<HTMLButtonElement>('[aria-label="Session"]')!;
    expect(open.disabled).toBe(false);
    expect(open.title).not.toBe("agent:programador:live");
    open.click();
    await settle(() => expect(calls).toContain("factory.write.ticket.phaseDispatch"));
    expect(fixture.host.sessions.open).not.toHaveBeenCalledWith({
      sessionKey: "agent:programador:live",
    });
  });

  it("resumes a quiet linked session from Start without creating another", async () => {
    const { container, factory, calls } = mountReusedPage(
      { enabled: true },
      { assigned: true, liveSession: { hasActiveRun: false, status: "idle" } },
    );
    await settle(() => expect(factory.state.loaded).toBe(true));
    (container.querySelector(".factory-card") as HTMLElement).click();
    await settle(() => expect(container.querySelector(".factory-detail__actions")).not.toBeNull());
    const start = container.querySelector<HTMLButtonElement>(
      '.factory-detail__actions [aria-label="Start work"]',
    )!;
    expect(start.disabled).toBe(false);
    start.click();
    await settle(() => expect(calls).toContain("factory.write.ticket.phaseDispatch"));
    const sends = calls.filter((method) => method === "factory.write.ticket.phaseDispatch");
    expect(sends).toHaveLength(1);
    expect(calls).not.toContain("sessions.create");
    expect(calls).not.toContain("factory.write.issue.start");
    expect(factory.state.error).toBeNull();
  });

  it("creates a session for an in-progress ticket without a confirmation", async () => {
    const { container, factory, calls } = mountReusedPage(
      { enabled: true },
      { inProgressAssigned: true },
    );
    await settle(() => expect(factory.state.loaded).toBe(true));
    const running = [...container.querySelectorAll<HTMLElement>(".factory-card")].find((card) =>
      (card.textContent ?? "").includes("Running ticket"),
    )!;
    running.click();
    await settle(() => expect(container.querySelector(".factory-detail__actions")).not.toBeNull());
    const start = container.querySelector<HTMLButtonElement>(
      '.factory-detail__actions [aria-label="Start work"]',
    )!;
    // An in-progress ticket with no link is recoverable, not a dead end.
    expect(start.disabled).toBe(false);
    start.click();
    await settle(() => expect(calls).toContain("factory.write.ticket.phaseDispatch"));
    expect(container.querySelector(".factory-recovery-confirm")).toBeNull();

    expect(calls.filter((method) => method === "sessions.create")).toHaveLength(0);
    // Recovery launches the session; the agent, not the plugin, claims the ticket.
    expect(calls).not.toContain("factory.write.issue.start");
    expect(calls).not.toContain("factory.write.issue.status");
    expect(factory.state.error).toBeNull();
  });

  it("explains an actively responding linked session instead of prompting it", async () => {
    const { container, factory, calls } = mountReusedPage(
      { enabled: true },
      { assigned: true, liveSession: { hasActiveRun: true, status: "running" } },
    );
    await settle(() => expect(factory.state.loaded).toBe(true));
    (container.querySelector(".factory-card") as HTMLElement).click();
    await settle(() => expect(container.querySelector(".factory-detail__actions")).not.toBeNull());
    const start = container.querySelector<HTMLButtonElement>(
      '.factory-detail__actions [aria-label="Start work"]',
    )!;
    expect(start.disabled).toBe(false);
    start.click();
    await settle(() => expect(factory.state.error).toContain("agent is still responding"));
    expect(calls).toContain("factory.write.ticket.phaseDispatch");
    expect(calls).not.toContain("sessions.create");
  });

  it.each(["board", "list"] as const)(
    "animates a running linked-session spinner in %s view",
    async (viewMode) => {
      const style = installFactoryCardSpinnerStyles();
      stubSpinnerAnimations(true);
      const { container, factory } = mountReusedPage(
        { enabled: false },
        {
          sessionRows: [{
            key: "agent:programador:live",
            status: "running",
            hasActiveRun: true,
            updatedAt: Date.now(),
            pluginExtensions: ticketExtension("a1"),
          }],
        },
      );
      await settle(() => expect(factory.state.loaded).toBe(true));
      factory.state.viewMode = viewMode;
      const ready = () => [...container.querySelectorAll<HTMLElement>(".factory-card")]
        .find((card) => card.textContent?.includes("Ready ticket"))!;
      const spinner = () => ready().querySelector<HTMLElement>(
        ".factory-card__session-marker .session-run-spinner",
      );
      await settle(() => expect(spinner()).not.toBeNull());

      const marker = spinner()!.parentElement!;
      expect(marker.getAttribute("aria-label")).toBe("Running");
      expect(marker.getAttribute("title")).toBe("Active run in progress");
      const normal = getComputedStyle(spinner()!);
      expect(normal.animationName).toBe("btn-spinner-spin");
      expect(normal.animationPlayState).toBe("running");
      expect(normal.animationDuration).toBe("1.6s");
      expect(normal.width).toBe("12px");
      expect(normal.height).toBe("12px");
      const artworkRule = [...style.sheet!.cssRules].find((rule): rule is CSSStyleRule =>
        "selectorText" in rule &&
        String(rule.selectorText).includes(".factory-card__session-marker > .session-run-spinner") &&
        String(rule.selectorText).endsWith("::before"),
      );
      expect(artworkRule?.style.getPropertyValue("content")).toBe('""');
      expect(artworkRule?.style.getPropertyValue("mask")).toContain("--spinner-mask");

      const animation = spinner()!.getAnimations()[0]!;
      const firstTime = Number(animation.currentTime);
      await vi.advanceTimersByTimeAsync(80);
      expect(Number(animation.currentTime)).toBeGreaterThan(firstTime);
    },
  );

  it.each(["board", "list"] as const)(
    "keeps the running spinner static under reduced motion in %s view",
    async (viewMode) => {
      const style = installFactoryCardSpinnerStyles();
      const { container, factory } = mountReusedPage(
        { enabled: false },
        {
          sessionRows: [{
            key: "agent:programador:live",
            status: "running",
            hasActiveRun: true,
            updatedAt: Date.now(),
            pluginExtensions: ticketExtension("a1"),
          }],
        },
      );
      await settle(() => expect(factory.state.loaded).toBe(true));
      factory.state.viewMode = viewMode;
      const spinner = [...container.querySelectorAll<HTMLElement>(
        ".factory-card__session-marker .session-run-spinner",
      )].find((element) => element.closest(".factory-card")?.textContent?.includes("Ready ticket"));
      expect(spinner).toBeDefined();
      expect(spinner!.parentElement?.getAttribute("aria-label")).toBe("Running");
      expect(spinner!.parentElement?.getAttribute("title")).toBe("Active run in progress");

      const reducedMedia = [...style.sheet!.cssRules]
        .filter((rule): rule is CSSMediaRule =>
          "conditionText" in rule && String(rule.conditionText).includes("prefers-reduced-motion"),
        );
      const reducedSpinner = reducedMedia
        .flatMap((media) => [...media.cssRules])
        .find((rule): rule is CSSStyleRule =>
          "selectorText" in rule &&
          String(rule.selectorText).includes(".factory-card__session-marker > .session-run-spinner"),
        );
      expect(reducedSpinner?.style.getPropertyValue("animation")).toBe("none");
    },
  );

  it.each(["board", "list"] as const)(
    "keeps an extension-linked session spinner continuous in %s view",
    async (viewMode) => {
      installFactoryCardSpinnerStyles();
      stubSpinnerAnimations();
      const options = {
        snapshotPollIntervalMs: 5_000,
        updatedAt: "2026-11-17T10:00:00Z",
        sessionRows: [{
          key: "agent:programador:live",
          displayName: "Working session",
          status: "running",
          hasActiveRun: true,
          updatedAt: Date.now(),
          pluginExtensions: [{
            pluginId: "factory",
            namespace: "ticket",
            value: {
              schemaVersion: 1,
              workspaceId: "alpha",
              ticketId: "a1",
              launchSource: "manual",
              startedAt: "",
            },
          }],
        }],
      };
      const { container, factory, fixture } = mountReusedPage(
        { enabled: false },
        options,
      );
      await settle(() => expect(factory.state.loaded).toBe(true));
      factory.state.viewMode = viewMode;
      fixture.notify();
      const ready = () => [...container.querySelectorAll<HTMLElement>(".factory-card")]
        .find((card) => card.textContent?.includes("Ready ticket"))!;
      const spinner = () => ready().querySelector<HTMLElement>(
        ".factory-card__session-marker .session-run-spinner",
      );
      await settle(() => expect(spinner()).not.toBeNull());

      const originalSpinner = spinner()!;
      const originalAnimation = originalSpinner.getAnimations()[0]!;
      originalAnimation.pause();
      originalAnimation.currentTime = 500;

      Object.assign(fixture.host.sessions, {
        rows: [{
          ...options.sessionRows[0],
          displayName: "Working session refreshed",
          updatedAt: Date.now() + 1,
          unread: true,
        }],
      });
      fixture.notify();
      await settle(() => {
        expect(spinner()).toBe(originalSpinner);
        expect(spinner()!.getAnimations()[0]).toBe(originalAnimation);
        expect(spinner()!.getAnimations()[0]!.currentTime).toBe(500);
      });

      options.updatedAt = "2026-11-17T10:01:00Z";
      await vi.advanceTimersByTimeAsync(5_000);
      await settle(() => {
        expect(spinner()).toBe(originalSpinner);
        expect(spinner()!.getAnimations()[0]).toBe(originalAnimation);
        expect(spinner()!.getAnimations()[0]!.currentTime).toBe(500);
      });

      Object.assign(fixture.host.sessions, {
        rows: [{
          key: "agent:programador:live",
          status: "idle",
          hasActiveRun: false,
        }],
      });
      fixture.notify();
      await settle(() => expect(spinner()).toBeNull());

      Object.assign(fixture.host.sessions, {
        rows: [{
          key: "agent:programador:live",
          status: "queued",
          hasActiveRun: false,
        }],
      });
      fixture.notify();
      await settle(() => expect(spinner()).toBeNull());

      Object.assign(fixture.host.sessions, {
        rows: [{
          key: "agent:programador:live",
          status: "running",
          hasActiveRun: false,
          updatedAt: Date.now() - 31 * 60 * 1000,
        }],
      });
      fixture.notify();
      await settle(() => expect(spinner()).toBeNull());

      Object.assign(fixture.host.sessions, {
        rows: [{
          key: "agent:programador:live",
          status: "running",
          hasActiveRun: true,
          updatedAt: Date.now(),
        }],
      });
      fixture.notify();
      await settle(() => expect(spinner()).not.toBeNull());
      const restartedSpinner = spinner()!;
      const restartedAnimation = restartedSpinner.getAnimations()[0]!;
      expect(restartedSpinner).not.toBe(originalSpinner);
      expect(restartedAnimation).not.toBe(originalAnimation);
      expect(restartedSpinner.getAnimations()).toHaveLength(1);

      fixture.notify();
      await settle(() => {
        expect(spinner()).toBe(restartedSpinner);
        expect(spinner()!.getAnimations()[0]).toBe(restartedAnimation);
        expect(spinner()!.getAnimations()).toHaveLength(1);
      });
    },
  );

  it("shows the blocked form with one field per question", async () => {
    const { container, factory } = mountReusedPage({ enabled: true });
    await settle(() => expect(factory.state.loaded).toBe(true));
    (container.querySelector(".factory-card") as HTMLElement).click();
    await settle(() => expect(container.querySelector(".factory-detail")).not.toBeNull());

    const progressTab = [...container.querySelectorAll<HTMLElement>('[role="tab"]')].find(
      (tab) => (tab.textContent ?? "").trim() === "Progress",
    )!;
    progressTab.click();
    await settle(() =>
      expect(container.querySelector(".factory-detail__progress")).not.toBeNull(),
    );

    const panel = container.querySelector(".factory-detail__progress")!;
    await settle(() => expect(panel.textContent).toContain("no tengo acceso a Kubernetes"));
    expect(panel.textContent).toContain("archive kubeconfig a usar?");
    expect(panel.querySelectorAll("textarea")).toHaveLength(1);
    expect(panel.textContent).toContain("Send answers and continue");
  });

  it("hides the answer form on a read-only surface", async () => {
    const { container, factory } = mountReusedPage({ enabled: false });
    await settle(() => expect(factory.state.loaded).toBe(true));
    (container.querySelector(".factory-card") as HTMLElement).click();
    await settle(() => expect(container.querySelector(".factory-detail")).not.toBeNull());
    [...container.querySelectorAll<HTMLElement>('[role="tab"]')]
      .find((tab) => (tab.textContent ?? "").trim() === "Progress")!
      .click();
    await settle(() =>
      expect(container.querySelector(".factory-detail__progress")).not.toBeNull(),
    );

    const panel = container.querySelector(".factory-detail__progress")!;
    expect(panel.querySelectorAll("textarea")).toHaveLength(0);
    expect(panel.textContent).toContain("Writes are disabled");
  });

  it("shows only progress reports in the Progress tab, marker stripped", async () => {
    const { container, factory } = mountReusedPage({ enabled: false });
    await settle(() => expect(factory.state.loaded).toBe(true));
    (container.querySelector(".factory-card") as HTMLElement).click();
    await settle(() => expect(container.querySelector(".factory-detail")).not.toBeNull());

    const progressTab = [...container.querySelectorAll<HTMLElement>('[role="tab"]')].find(
      (tab) => (tab.textContent ?? "").trim() === "Progress",
    );
    expect(progressTab, "Progress tab").toBeDefined();
    progressTab!.click();
    await settle(() =>
      expect(container.querySelector(".factory-detail__progress")).not.toBeNull(),
    );

    const panel = container.querySelector(".factory-detail__progress")!;
    await settle(() => expect(panel.textContent).toContain("parser done, tests green"));
    expect(panel.textContent).not.toContain("PROGRESS: TEXT:");
    // A plain comment belongs to Comments, not here.
    expect(panel.textContent).not.toContain("A comment from the store");
  });

  it("shows the ticket comments in the Comments tab", async () => {
    const { container, factory } = mountReusedPage({ enabled: false });
    await settle(() => expect(factory.state.loaded).toBe(true));
    (container.querySelector(".factory-card") as HTMLElement).click();
    await settle(() => expect(container.querySelector(".factory-detail")).not.toBeNull());

    const commentsTab = [...container.querySelectorAll<HTMLElement>('[role="tab"]')].find(
      (tab) => (tab.textContent ?? "").trim() === "Comments",
    );
    expect(commentsTab, "Comments tab").toBeDefined();
    commentsTab!.click();
    await settle(() =>
      expect(container.querySelector(".factory-detail__activity")).not.toBeNull(),
    );

    await settle(() => expect(container.textContent).toContain("A comment from the store"));
    // Read-only surfaces can read the thread but not add to it.
    expect(container.querySelector(".factory-detail__comment-compose")).toBeNull();
  });

  it("offers the comment composer when writes are enabled", async () => {
    const { container, factory } = mountReusedPage({ enabled: true });
    await settle(() => expect(factory.state.loaded).toBe(true));
    (container.querySelector(".factory-card") as HTMLElement).click();
    await settle(() => expect(container.querySelector(".factory-detail")).not.toBeNull());
    const commentsTab = [...container.querySelectorAll<HTMLElement>('[role="tab"]')].find(
      (tab) => (tab.textContent ?? "").trim() === "Comments",
    )!;
    commentsTab.click();
    await settle(() =>
      expect(container.querySelector(".factory-detail__comment-compose")).not.toBeNull(),
    );
  });

  it("presents progress reports as time and text rows", async () => {
    const longReport = `long report ${"detail ".repeat(80)}`.trim();
    const { container, factory } = mountReusedPage(
      { enabled: false },
      {
        // Newest first, as the comments read returns them.
        comments: [
          {
            id: "p4",
            author: "programador",
            text: `PROGRESS: TEXT: ${longReport}`,
            createdAt: "2026-11-17T12:00:00Z",
          },
          {
            id: "p3",
            author: "programador",
            text: "PROGRESS: BLOCKED: QUESTION: which kubeconfig?",
            createdAt: "2026-11-17T11:00:00Z",
          },
          {
            id: "p2",
            author: "inercia",
            // A marker inside the body is content, not presentation.
            text: "A plain comment with PROGRESS: TEXT: inside",
            createdAt: "2026-11-17T10:30:00Z",
          },
          {
            id: "p1",
            author: "programador",
            text: "PROGRESS: TEXT: parser done\nand tests green",
            createdAt: "2026-11-17T10:00:00Z",
          },
        ],
      },
    );
    await settle(() => expect(factory.state.loaded).toBe(true));
    (container.querySelector(".factory-card") as HTMLElement).click();
    await settle(() => expect(container.querySelector(".factory-detail")).not.toBeNull());
    const progressTab = [...container.querySelectorAll<HTMLElement>('[role="tab"]')].find(
      (tab) => (tab.textContent ?? "").trim() === "Progress",
    )!;
    progressTab.click();
    await settle(() =>
      expect(container.querySelector(".factory-detail__progress .factory-detail__activity-table")).not.toBeNull(),
    );

    const table = container.querySelector(".factory-detail__progress .factory-detail__activity-table")!;
    expect([...table.querySelectorAll("thead th")].map((th) => th.textContent)).toEqual([
      "Time",
      "Text",
    ]);
    // Only reports are rows, keeping the read's newest-first order.
    expect(table.querySelectorAll("tbody tr")).toHaveLength(3);

    const rows = [...table.querySelectorAll("tbody tr")];
    const textOf = (index: number) =>
      rows[index]!.querySelector(".factory-detail__activity-text")!.textContent;
    expect(textOf(0)).toBe(longReport);
    // The blocked report is not answerable when writes are disabled, so its
    // question stays in the cell; a current report with writes would show the
    // numbered form instead.
    expect(textOf(1)).toContain("which kubeconfig?");
    expect(textOf(1)).toContain("Writes are disabled");
    expect(textOf(2)).toBe("parser done\nand tests green");

    // Only the stored marker is hidden; the comment bodies are untouched.
    expect(table.textContent).not.toContain("PROGRESS: TEXT: parser done");
    expect(table.textContent).not.toContain(`PROGRESS: TEXT: ${longReport}`);
    expect(table.textContent).not.toContain("A plain comment with PROGRESS: TEXT: inside");

    // Blocked questions carry the attention row; regular reports do not.
    expect(rows[1]!.classList.contains("factory-detail__activity-row--blocked")).toBe(true);
    expect(rows[0]!.classList.contains("factory-detail__activity-row--blocked")).toBe(false);
    expect(rows[0]!.classList.contains("factory-detail__activity-row--progress")).toBe(true);

    const time = rows[0]!.querySelector("time")!;
    expect(time.getAttribute("datetime")).toBe("2026-11-17T12:00:00Z");
    expect(time.textContent?.trim()).not.toBe("");
    expect(rows[0]!.querySelector(".factory-detail__activity-author")?.textContent).toBe(
      "programador",
    );
  });

  it("shows the native ticket fields in the drawer", async () => {
    const { container, factory, calls, reads } = mountReusedPage();
    await settle(() => expect(factory.state.loaded).toBe(true));

    const card = container.querySelector<HTMLElement>(".factory-card");
    expect(card, "a card").not.toBeNull();
    card!.click();
    await settle(() => expect(container.querySelector(".factory-detail")).not.toBeNull());

    const drawer = container.querySelector(".factory-detail")!;
    // Native fields survive the column mapping, once and in the properties
    // panel. The duplicated "Ticket" section and its P<n>/raw-id formats are gone
    // (ob-3i5.89).
    const properties = drawer.querySelector(".factory-detail__properties")!;
    expect(properties.textContent).toContain("Type");
    expect(properties.textContent).toContain("task");
    expect(properties.textContent).toContain("Open");
    expect(properties.textContent).toContain("Normal");
    expect(properties.textContent).not.toContain("P2");
    expect(drawer.querySelector(".factory-detail__ticket")).toBeNull();
    expect(drawer.textContent).not.toContain("Store status");

    // One read serves the whole drawer: body and activity share it. The relation
    // row adds a second one, only to learn the state of the ticket it links to.
    expect(reads.filter((id) => id === "a1")).toHaveLength(1);
    expect(reads).toContain("ob-parent");

    const tabs = [...drawer.querySelectorAll('[role="tab"]')].map((tab) =>
      (tab.textContent ?? "").trim(),
    );
    expect(tabs.join(" ")).not.toMatch(/Session/i);
  });

  it("keeps hostile ticket text inert", async () => {
    const payload = '<img src=x onerror="alert(1)">';
    const fixture = factoryTestHost();
    fixture.connection.connected = true;
    fixture.host.request = vi.fn(async (method: string) =>
      method === "agents.list"
        ? { defaultId: "main", mainKey: "main", scope: "per-sender", agents: [{ id: "main" }, { id: "programador" }] }
        : method === "factory.viewer.workspaces.list"
        ? { schemaVersion: 1, workspaces: [{ id: "alpha" }] }
        : {
            ...snapshot(),
            boards: [
              {
                key: "board-a",
                epicId: "a0",
                columns: [{ status: "open", issues: [row("x1", { title: payload })] }],
              },
            ],
          },
    ) as typeof fixture.host.request;
    const transport = createSnapshotTransport({
      call: (method, params) =>
        (fixture.host as unknown as ControlUiHost).request(
          method,
          (params ?? {}) as Record<string, unknown>,
        ),
    });
    const factory = createFactoryCapability();
    const container = document.createElement("div");
    document.body.append(container);
    const mounted = createFactoryPage(factory, vi.fn(), {
      requestTransport: transport,
      canWrite: false,
    })(container, createViewContext<Readonly<Record<string, string>>>(fixture.host, {}, true));
    onTestFinished(() => {
      mounted?.dispose?.();
      factory.dispose();
      container.remove();
    });

    await settle(() => expect(factory.state.loaded).toBe(true));

    expect(container.querySelector("img")).toBeNull();
    expect(container.textContent).toContain(payload);
  });
});
