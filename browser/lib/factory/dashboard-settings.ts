/**
 * Shared client for per-dashboard settings.
 *
 * Sections call this instead of crafting RPCs: the transport owns the method
 * name, this module owns the payload shape. Unvalidated gateway output is
 * rejected rather than handed to a section as if it were settings.
 */

import {
  isPromptPluginContext,
  type PromptPluginContext,
} from "../../../src/shared/prompt-context.ts";
import type { PromptTemplateKey } from "../../../src/shared/dashboard-prompt-keys.ts";
import {
  isPromptCatalogEntry,
  type PromptCatalogEntry,
} from "../../../src/shared/prompt-catalog.ts";

export type DashboardSettingSource = "store" | "plugin" | "default";

export interface DashboardPromptAction {
  readonly icon?: string;
  readonly title: string;
  readonly text: string;
  readonly confirm: boolean;
}

export interface DashboardSettings {
  readonly workspaceId: string;
  readonly promptCatalog: readonly PromptCatalogEntry[];
  readonly promptContext?: { readonly plugin: PromptPluginContext };
  readonly prompts?: Partial<Readonly<Record<PromptTemplateKey, string>>> & {
    readonly actions?: readonly DashboardPromptAction[];
  };
  readonly sessions?: {
    readonly group: string;
    readonly wakeUpEnabled: boolean;
    readonly archiveOnDeparture: boolean;
    readonly archiveOnDepartureIdleMs: number;
    readonly openAfterStart: boolean;
    readonly worktree: "off" | "auto" | "required";
    readonly worktreeBaseRef?: string;
    readonly worktreeName?: string;
  };
  readonly schedulerCapacity?: number;
  readonly schedulerCleanupOrphanSessions?: boolean;
  readonly schedulerAutoCloseCompletedEpics?: boolean;
  readonly schedulerAutoIntegrate: boolean;
  readonly schedulerUnblockWhenDependenciesClosed: boolean;
  /** Board timing overrides; enable, cooldown and the cap stay global. */
  readonly nudge?: {
    readonly idleMinutes?: number;
    readonly inProgressMinutes?: number;
  };
  readonly deferrals?: {
    readonly autoWake: boolean;
  };
  readonly sources: Readonly<Record<string, DashboardSettingSource>>;
  readonly diagnostics: readonly string[];
}

/** `null` clears an override so the key inherits the plugin/default value. */
export interface DashboardSettingsPatch {
  readonly prompts?: Partial<Readonly<Record<PromptTemplateKey, string | null>>> & {
    readonly actions?: readonly DashboardPromptAction[] | null;
  } | null;
  readonly sessions?: {
    readonly group?: string | null;
    readonly wakeUpEnabled?: boolean | null;
    readonly archiveOnDeparture?: boolean | null;
    readonly archiveOnDepartureIdleMs?: number | null;
    readonly openAfterStart?: boolean | null;
    readonly worktree?: "off" | "auto" | "required" | null;
    readonly worktreeBaseRef?: string | null;
    readonly worktreeName?: string | null;
  } | null;
  readonly scheduler?: {
    readonly capacity?: number | null;
    readonly cleanupOrphanSessions?: boolean | null;
    readonly autoCloseCompletedEpics?: boolean | null;
    readonly autoIntegrate?: boolean | null;
    readonly unblockWhenDependenciesClosed?: boolean | null;
    readonly nudgeIdleMinutes?: number | null;
    readonly nudgeInProgressMinutes?: number | null;
  } | null;
  readonly deferrals?: { readonly autoWake?: boolean | null } | null;
}

export interface DashboardSettingsTransport {
  dashboardSettings(): Promise<unknown>;
  saveDashboardSettings(patch: DashboardSettingsPatch): Promise<unknown>;
}

export interface DashboardSettingsClient {
  read(): Promise<DashboardSettings>;
  update(patch: DashboardSettingsPatch): Promise<DashboardSettings>;
}

export function createDashboardSettingsClient(
  transport: DashboardSettingsTransport,
): DashboardSettingsClient {
  return {
    read: async () => parse(await transport.dashboardSettings()),
    update: async (patch) => parse(await transport.saveDashboardSettings(patch)),
  };
}

function parse(value: unknown): DashboardSettings {
  if (!isRecord(value) || typeof value.workspaceId !== "string") {
    throw invalidOutput();
  }
  const sources = value.sources;
  if (!isRecord(sources)) throw invalidOutput();
  const diagnostics = Array.isArray(value.diagnostics)
    ? value.diagnostics.filter((entry): entry is string => typeof entry === "string")
    : [];
  const workspaceId = value.workspaceId;
  const promptContext = value.promptContext;
  if (promptContext !== undefined && (
    !isRecord(promptContext) || !isPromptPluginContext(promptContext.plugin)
  )) {
    throw invalidOutput();
  }
  if (!Array.isArray(value.promptCatalog) || !value.promptCatalog.every(isPromptCatalogEntry)) {
    throw invalidOutput();
  }
  return {
    workspaceId,
    promptCatalog: value.promptCatalog,
    ...(promptContext ? { promptContext: { plugin: promptContext.plugin } } : {}),
    ...(isRecord(value.prompts) ? { prompts: value.prompts } : {}),
    ...(isRecord(value.sessions) ? { sessions: value.sessions } : {}),
    schedulerCleanupOrphanSessions: value.schedulerCleanupOrphanSessions === true,
    schedulerAutoCloseCompletedEpics: value.schedulerAutoCloseCompletedEpics === true,
    schedulerAutoIntegrate: value.schedulerAutoIntegrate !== false,
    schedulerUnblockWhenDependenciesClosed: value.schedulerUnblockWhenDependenciesClosed === true,
    ...(typeof value.schedulerCapacity === "number"
      ? { schedulerCapacity: value.schedulerCapacity }
      : {}),
    ...(isRecord(value.nudge) ? { nudge: value.nudge } : {}),
    ...(isRecord(value.deferrals) && typeof value.deferrals.autoWake === "boolean"
      ? { deferrals: { autoWake: value.deferrals.autoWake } }
      : {}),
    sources: sources as Record<string, DashboardSettingSource>,
    diagnostics,
  } as unknown as DashboardSettings;
}

function invalidOutput(): Error {
  return Object.assign(new Error("Dashboard settings payload is invalid"), {
    code: "INVALID_OUTPUT",
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
