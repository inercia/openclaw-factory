import { describe, expect, it } from "vitest";

import { buildPromptBoardContext } from "./prompt-board-context.ts";
import type { DashboardSettingsResolution } from "./dashboard-settings.ts";
import type { SnapshotView } from "./snapshots.ts";
import { DEFAULT_DELIVERY_POLICY_DEFAULTS } from "../delivery/delivery-setup.ts";

describe("prompt board context", () => {
  it("merges a partial store session object over inherited plugin/default fields", () => {
    const settings = {
      sessions: { group: "store-group" },
      schedulerCleanupOrphanSessions: false,
      schedulerAutoCloseCompletedEpics: false,
      schedulerAutoIntegrate: true,
      sources: {
        "prompts.startWork": "default", "prompts.unblock": "default",
        "prompts.resumeWork": "default", "prompts.discuss": "default",
        "prompts.deliveryNudge": "default", "prompts.actions": "default",
        "sessions.group": "store", "sessions.wakeUpEnabled": "default",
        "sessions.worktree": "default", "scheduler.capacity": "default",
        "scheduler.nudgeIdleMinutes": "default", "scheduler.nudgeInProgressMinutes": "default",
        "deferrals.autoWake": "default",
      },
      diagnostics: [],
    } as unknown as DashboardSettingsResolution;
    const snapshot = {
      health: "ok", source: "live", boards: [], unfiled: [{ id: "ob-1" }], diagnostics: [],
    } as unknown as SnapshotView;
    const context = buildPromptBoardContext({
      workspaceId: "store-a",
      ticketId: "ob-1",
      snapshot,
      settings,
      policy: { status: "uninitialized", code: "uninitialized", diagnostics: [], deliveryKeys: [] },
      pluginSessions: {
        group: "plugin-group",
        wakeUpEnabled: true,
        archiveOnDeparture: true,
        archiveOnDepartureIdleMs: 60_000,
        openAfterStart: true,
        worktree: "auto",
      },
    });
    expect(context.sessions).toEqual({
      group: "store-group",
      wakeUpEnabled: true,
      archiveOnDeparture: true,
      archiveOnDepartureIdleMs: 60_000,
      openAfterStart: true,
      worktree: "auto",
    });
  });

  it("allowlists effective store settings and board facts without host paths", () => {
    const settings: DashboardSettingsResolution = {
      schedulerCleanupOrphanSessions: true,
      schedulerAutoCloseCompletedEpics: false,
      schedulerAutoIntegrate: true,
      schedulerUnblockWhenDependenciesClosed: true,
      sessions: {
        group: "factory",
        wakeUpEnabled: false,
        archiveOnDeparture: true,
        archiveOnDepartureIdleMs: 60_000,
        openAfterStart: false,
        worktree: "required",
        worktreeBaseRef: "main",
      },
      schedulerCapacity: 4,
      nudge: { idleMinutes: 20, inProgressMinutes: 45 },
      deferrals: { autoWake: false },
      sources: Object.fromEntries([
        "prompts.startWork", "prompts.unblock", "prompts.resumeWork", "prompts.discuss",
        "prompts.deliveryNudge", "prompts.actions", "sessions.group", "sessions.wakeUpEnabled",
        "sessions.archiveOnDeparture", "sessions.archiveOnDepartureIdleMs", "sessions.openAfterStart",
        "sessions.worktree", "sessions.worktreeBaseRef", "sessions.worktreeName",
        "scheduler.cleanupOrphanSessions", "scheduler.autoCloseCompletedEpics", "scheduler.autoIntegrate",
        "scheduler.unblockWhenDependenciesClosed",
        "scheduler.capacity", "scheduler.nudgeIdleMinutes", "scheduler.nudgeInProgressMinutes",
        "deferrals.autoWake",
      ].map((key) => [key, key === "sessions.worktree" ? "store" : "default"])),
      diagnostics: [],
    } as DashboardSettingsResolution;
    const snapshot = {
      workspaceId: "store-a",
      generation: 1,
      capturedAt: "2026-01-01T00:00:00.000Z",
      refreshedAt: "2026-01-01T00:00:00.000Z",
      health: "ok",
      source: "live",
      ageMs: 0,
      boards: [{
        key: "delivery",
        epicId: "ob-delivery",
        name: "Delivery",
        icon: "rocket",
        color: "#f00",
        markerNamespace: "openclawFactory",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
        issues: [{ id: "ob-1" }],
        columns: [],
        deliveryDefaults: { requireVerification: true, requireIntegration: false },
      }],
      unfiled: [],
      diagnostics: [],
    } as unknown as SnapshotView;
    const context = buildPromptBoardContext({
      workspaceId: "store-a",
      ticketId: "ob-1",
      snapshot,
      settings,
      policy: { status: "initialized", policy: DEFAULT_DELIVERY_POLICY_DEFAULTS, revision: "v2:test", defaultsApplied: [], unknownKeys: [] },
      workspaceDisplay: {
        name: "Factory",
        icon: "grid",
        description: "Delivery work",
        columns: { hideEmpty: true, autoCollapseEmpty: false },
        overrides: {
          name: true,
          icon: true,
          description: false,
          hideEmpty: true,
          autoCollapseEmpty: false,
        },
      },
      pluginScheduler: {
        enabled: true,
        capacity: 2,
        pollIntervalMs: 30_000,
        workspaces: [],
        recovery: { autoBlockOnExhaustion: true },
      },
      pluginDeferrals: { autoWake: true },
    });

    expect(context).toMatchObject({
      available: true,
      identity: { key: "delivery", name: "Delivery" },
      sessions: { worktree: "required", wakeUpEnabled: false },
      scheduler: {
        enabled: true,
        capacity: 4,
        cleanupOrphanSessions: true,
        unblockWhenDependenciesClosed: true,
      },
      nudge: { enabled: false, idleMinutes: 20, inProgressMinutes: 45 },
      delivery: {
        policyStatus: "initialized",
        factsStatus: "available",
        integrationMode: "none",
        requireVerification: true,
        requireIntegration: false,
        reviewRequired: false,
      },
      sources: {
        workspaceName: "store",
        displayHideEmpty: "store",
        sessionsWorktree: "store",
        schedulerCapacity: "default",
      },
    });
    expect(JSON.stringify(context)).not.toContain("/private/");
    expect(context).not.toHaveProperty("workspaces");
  });

  it("marks stale board membership unavailable instead of inventing identity", () => {
    const snapshot = {
      workspaceId: "store-a",
      boards: [],
      unfiled: [],
      diagnostics: [],
      health: "stale",
      source: "cache",
    } as unknown as SnapshotView;
    const settings = {
      schedulerCleanupOrphanSessions: false,
      schedulerAutoCloseCompletedEpics: false,
      schedulerAutoIntegrate: true,
      sources: {
        "prompts.startWork": "default",
        "prompts.unblock": "default",
        "prompts.resumeWork": "default",
        "prompts.discuss": "default",
        "prompts.deliveryNudge": "default",
        "prompts.actions": "default",
        "sessions.wakeUpEnabled": "default",
        "sessions.worktree": "default",
        "scheduler.capacity": "default",
        "scheduler.nudgeIdleMinutes": "default",
        "scheduler.nudgeInProgressMinutes": "default",
        "deferrals.autoWake": "default",
      },
      diagnostics: [],
    } as unknown as DashboardSettingsResolution;
    const context = buildPromptBoardContext({
      workspaceId: "store-a",
      ticketId: "missing",
      snapshot,
      settings,
      policy: { status: "uninitialized", code: "uninitialized", diagnostics: [], deliveryKeys: [] },
    });
    expect(context.available).toBe(false);
    expect(context.availability).toBe("unavailable");
    expect(context.identity).toBeUndefined();
    expect(context.diagnostic).toMatch(/could not be verified/i);
  });

  it("resolves ticket overrides before board defaults and exposes exact revisions", () => {
    const snapshot = {
      health: "ok", source: "live", generation: 9,
      boards: [{
        key: "delivery", epicId: "ob-board", name: "Delivery",
        markerNamespace: "openclawFactory", updatedAt: "board-v2",
        deliveryDefaults: { requireVerification: true, requireIntegration: true },
        issues: [{
          id: "ob-ticket", updatedAt: "ticket-v3",
          requireVerification: false, requireIntegration: true,
          integrationChoice: "pull_request",
        }],
        columns: [],
      }],
      unfiled: [], diagnostics: [],
    } as unknown as SnapshotView;
    const context = buildPromptBoardContext({
      workspaceId: "store-a",
      ticketId: "ob-ticket",
      snapshot,
      settings: {
        schedulerCleanupOrphanSessions: false,
        schedulerAutoCloseCompletedEpics: false,
        schedulerAutoIntegrate: true,
        sources: {}, diagnostics: [],
      } as unknown as DashboardSettingsResolution,
      policy: {
        status: "initialized",
        policy: DEFAULT_DELIVERY_POLICY_DEFAULTS,
        revision: "policy-v4", defaultsApplied: [], unknownKeys: [],
      },
    });

    expect(context.delivery).toMatchObject({
      factsStatus: "available",
      policyRevision: "policy-v4",
      requirementsRevision: "policy-v4:ticket-v3:board-v2:9",
      integrationMode: "pull_request",
      requireVerification: false,
      requireIntegration: true,
    });
  });
});
