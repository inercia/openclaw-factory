import { describe, expect, it } from "vitest";
import {
  buildSchedulingDraft,
  buildSessionsDraft,
  validateSchedulingDraft,
  validateSessionsDraft,
  type SchedulingDraftInput,
} from "./draft.ts";

const sessionsInput = {
  current: {},
  worktree: "off" as const,
  worktreeBaseRef: "",
  worktreeName: "",
  wakeUp: true,
  archiveOnDeparture: true,
  archiveIdleMs: 60_000,
  resetWorktree: false,
  resetBaseRef: false,
  resetWorktreeName: false,
  resetWakeUp: false,
  resetArchiveOnDeparture: false,
  resetArchiveIdleMs: false,
};

const schedulingInput = (): SchedulingDraftInput => ({
  settings: undefined,
  cleanupOrphanSessions: false,
  autoCloseCompletedEpics: false,
  autoIntegrate: true,
  unblockWhenDependenciesClosed: false,
  capacity: "",
  nudgeIdleMinutes: 15,
  nudgeInProgressMinutes: 30,
  autoWake: true,
  resetCapacity: false,
  resetNudgeIdleMinutes: false,
  resetNudgeInProgressMinutes: false,
  resetAutoWake: false,
  resetUnblockWhenDependenciesClosed: false,
});

describe("dashboard settings drafts", () => {
  it("returns no patch for an untouched inherited session form", () => {
    expect(buildSessionsDraft(sessionsInput)).toBeUndefined();
  });

  it("writes resets atomically with changed session values", () => {
    expect(buildSessionsDraft({
      ...sessionsInput,
      current: { worktree: "auto", worktreeBaseRef: "main" },
      worktreeBaseRef: "  feature/base  ",
      resetWorktree: true,
    })).toEqual({
      worktree: null,
      worktreeBaseRef: "feature/base",
    });
  });

  it("preserves the scheduler patch merge semantics", () => {
    expect(buildSchedulingDraft({
      ...schedulingInput(),
      capacity: "8",
      autoIntegrate: false,
      unblockWhenDependenciesClosed: true,
      nudgeIdleMinutes: 45,
      resetAutoWake: true,
    })).toEqual({
      scheduler: {
        capacity: 8,
        autoIntegrate: false,
        unblockWhenDependenciesClosed: true,
        nudgeIdleMinutes: 45,
      },
      deferrals: { autoWake: null },
    });
  });

  it("resets an inherited dependency-unblock authorization without changing defaults", () => {
    expect(buildSchedulingDraft({
      ...schedulingInput(),
      settings: {
        sources: { "scheduler.unblockWhenDependenciesClosed": "store" },
      } as never,
      resetUnblockWhenDependenciesClosed: true,
    })).toEqual({
      scheduler: { unblockWhenDependenciesClosed: null },
    });
  });

  it("characterizes the section validation bounds", () => {
    expect(validateSessionsDraft(0)).toBeUndefined();
    expect(validateSessionsDraft(-1)).toBe("archive_idle");
    expect(validateSchedulingDraft({ ...schedulingInput(), capacity: "65" })).toBe("capacity");
    expect(validateSchedulingDraft({ ...schedulingInput(), nudgeIdleMinutes: 525_601 }))
      .toBe("nudge_minutes");
  });
});
