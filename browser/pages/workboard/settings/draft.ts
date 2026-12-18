import type { DashboardSettings } from "../../../lib/factory/dashboard-settings.ts";
import type { DashboardSettingsPatch } from "../../../lib/factory/dashboard-settings.ts";
import { DEFAULT_NUDGE_POLICY } from "../../../../src/shared/nudge-policy.ts";

type Mutable<T> = { -readonly [Key in keyof T]: T[Key] };
export type SessionsDraft = Mutable<NonNullable<DashboardSettingsPatch["sessions"]>>;
export type SettingsDraft = Mutable<DashboardSettingsPatch>;

export interface SessionsDraftInput {
  readonly current: DashboardSettings["sessions"] | undefined;
  readonly worktree: "off" | "auto" | "required";
  readonly worktreeBaseRef: string;
  readonly worktreeName: string;
  readonly wakeUp: boolean;
  readonly archiveOnDeparture: boolean;
  readonly archiveIdleMs: number;
  readonly resetWorktree: boolean;
  readonly resetBaseRef: boolean;
  readonly resetWorktreeName: boolean;
  readonly resetWakeUp: boolean;
  readonly resetArchiveOnDeparture: boolean;
  readonly resetArchiveIdleMs: boolean;
}

export function buildSessionsDraft(input: SessionsDraftInput): SessionsDraft | undefined {
  const patch: SessionsDraft = {};
  let changed = false;
  if (input.resetWorktree) {
    patch.worktree = null;
    changed = true;
  } else if (input.worktree !== (input.current?.worktree ?? "off")) {
    patch.worktree = input.worktree;
    changed = true;
  }
  const baseRef = input.worktreeBaseRef.trim();
  if (input.resetBaseRef) {
    patch.worktreeBaseRef = null;
    changed = true;
  } else if (baseRef !== (input.current?.worktreeBaseRef ?? "")) {
    patch.worktreeBaseRef = baseRef || null;
    changed = true;
  }
  const name = input.worktreeName.trim();
  if (input.resetWorktreeName) {
    patch.worktreeName = null;
    changed = true;
  } else if (name !== (input.current?.worktreeName ?? "")) {
    patch.worktreeName = name || null;
    changed = true;
  }
  if (input.resetWakeUp) {
    patch.wakeUpEnabled = null;
    changed = true;
  } else if (input.wakeUp !== (input.current?.wakeUpEnabled ?? true)) {
    patch.wakeUpEnabled = input.wakeUp;
    changed = true;
  }
  if (input.resetArchiveOnDeparture) {
    patch.archiveOnDeparture = null;
    changed = true;
  } else if (input.archiveOnDeparture !== (input.current?.archiveOnDeparture ?? true)) {
    patch.archiveOnDeparture = input.archiveOnDeparture;
    changed = true;
  }
  if (input.resetArchiveIdleMs) {
    patch.archiveOnDepartureIdleMs = null;
    changed = true;
  } else if (input.archiveIdleMs !== (input.current?.archiveOnDepartureIdleMs ?? 60_000)) {
    patch.archiveOnDepartureIdleMs = input.archiveIdleMs;
    changed = true;
  }
  return changed ? patch : undefined;
}

export interface SchedulingDraftInput {
  readonly settings: DashboardSettings | undefined;
  readonly cleanupOrphanSessions: boolean;
  readonly autoCloseCompletedEpics: boolean;
  readonly autoIntegrate: boolean;
  readonly unblockWhenDependenciesClosed: boolean;
  readonly capacity: string;
  readonly nudgeIdleMinutes: number;
  readonly nudgeInProgressMinutes: number;
  readonly autoWake: boolean;
  readonly resetCapacity: boolean;
  readonly resetNudgeIdleMinutes: boolean;
  readonly resetNudgeInProgressMinutes: boolean;
  readonly resetAutoWake: boolean;
  readonly resetUnblockWhenDependenciesClosed: boolean;
}

export function buildSchedulingDraft(input: SchedulingDraftInput): SettingsDraft | undefined {
  const patch: SettingsDraft = {};
  let changed = false;
  const rawCapacity = input.capacity.trim();
  if (input.resetCapacity || rawCapacity === "") {
    if (input.settings?.schedulerCapacity !== undefined) {
      patch.scheduler = { capacity: null };
      changed = true;
    }
  } else if (Number(rawCapacity) !== input.settings?.schedulerCapacity) {
    patch.scheduler = { capacity: Number(rawCapacity) };
    changed = true;
  }
  if (input.cleanupOrphanSessions !== (input.settings?.schedulerCleanupOrphanSessions ?? false)) {
    patch.scheduler = { ...patch.scheduler, cleanupOrphanSessions: input.cleanupOrphanSessions };
    changed = true;
  }
  if (input.autoIntegrate !== (input.settings?.schedulerAutoIntegrate ?? true)) {
    patch.scheduler = { ...patch.scheduler, autoIntegrate: input.autoIntegrate };
    changed = true;
  }
  if (input.autoCloseCompletedEpics !== (input.settings?.schedulerAutoCloseCompletedEpics ?? false)) {
    patch.scheduler = { ...patch.scheduler, autoCloseCompletedEpics: input.autoCloseCompletedEpics };
    changed = true;
  }
  if (input.resetUnblockWhenDependenciesClosed) {
    if (input.settings?.sources["scheduler.unblockWhenDependenciesClosed"] === "store") {
      patch.scheduler = { ...patch.scheduler, unblockWhenDependenciesClosed: null };
      changed = true;
    }
  } else if (
    input.unblockWhenDependenciesClosed !==
    (input.settings?.schedulerUnblockWhenDependenciesClosed ?? false)
  ) {
    patch.scheduler = {
      ...patch.scheduler,
      unblockWhenDependenciesClosed: input.unblockWhenDependenciesClosed,
    };
    changed = true;
  }
  if (input.resetNudgeIdleMinutes) {
    patch.scheduler = { ...patch.scheduler, nudgeIdleMinutes: null };
    changed = true;
  } else if (
    input.nudgeIdleMinutes !==
    (input.settings?.nudge?.idleMinutes ?? DEFAULT_NUDGE_POLICY.idleMinutes)
  ) {
    patch.scheduler = { ...patch.scheduler, nudgeIdleMinutes: input.nudgeIdleMinutes };
    changed = true;
  }
  if (input.resetNudgeInProgressMinutes) {
    patch.scheduler = { ...patch.scheduler, nudgeInProgressMinutes: null };
    changed = true;
  } else if (
    input.nudgeInProgressMinutes !==
    (input.settings?.nudge?.inProgressMinutes ?? DEFAULT_NUDGE_POLICY.inProgressMinutes)
  ) {
    patch.scheduler = { ...patch.scheduler, nudgeInProgressMinutes: input.nudgeInProgressMinutes };
    changed = true;
  }
  if (input.resetAutoWake) {
    patch.deferrals = { autoWake: null };
    changed = true;
  } else if (input.autoWake !== (input.settings?.deferrals?.autoWake ?? true)) {
    patch.deferrals = { autoWake: input.autoWake };
    changed = true;
  }
  return changed ? patch : undefined;
}

export type SettingsDraftViolation =
  | "archive_idle"
  | "capacity"
  | "nudge_minutes";

export function validateSessionsDraft(archiveIdleMs: number): SettingsDraftViolation | undefined {
  return Number.isInteger(archiveIdleMs) && archiveIdleMs >= 0 && archiveIdleMs <= 999_999_999
    ? undefined
    : "archive_idle";
}

export function validateSchedulingDraft(input: SchedulingDraftInput): SettingsDraftViolation | undefined {
  const raw = input.capacity.trim();
  if (raw !== "" && (!/^\d{1,3}$/.test(raw) || Number(raw) < 1 || Number(raw) > 64)) {
    return "capacity";
  }
  for (const minutes of [input.nudgeIdleMinutes, input.nudgeInProgressMinutes]) {
    if (!Number.isInteger(minutes) || minutes < 0 || minutes > 525_600) return "nudge_minutes";
  }
  return undefined;
}
