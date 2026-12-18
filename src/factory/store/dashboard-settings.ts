/**
 * Per-dashboard settings backed by `bd config custom.openclaw.dashboard.*`.
 *
 * Precedence is store value > plugin config > built-in default. The config
 * object is read once per operation, so a resolution never mixes two reads, and
 * unknown keys are never copied into writes. A store value that fails its own
 * validator is reported as a diagnostic and ignored: a malformed override must
 * not silently coerce the effective setting.
 */

import type { NudgeTimingOverrides } from "../../shared/nudge-policy.ts";
import type { PromptPluginContext } from "../../shared/prompt-context.ts";
import {
  PROMPT_SETTING_KEYS,
  PROMPT_TEMPLATE_KEYS,
  type PromptSettingKey,
  type PromptTemplateKey,
} from "../../shared/dashboard-prompt-keys.ts";
import { promptCatalogInventory, type PromptCatalogEntry } from "../../shared/prompt-catalog.ts";
import type { FactoryRepository } from "./repository.ts";
import type { FactoryReadResult } from "./runner.ts";
import { WriteCommandError } from "./write-commands.ts";

export const DASHBOARD_SETTINGS_SCHEMA_VERSION = 1 as const;
export const DASHBOARD_CONFIG_PREFIX = "custom.openclaw.dashboard.";
/** Longest stored value; prompts text and action lists live here. */
export const DASHBOARD_CONFIG_VALUE_LIMIT = 65_536;

export type DashboardSettingSource = "store" | "plugin" | "default";

export interface DashboardPromptAction {
  readonly icon?: string;
  readonly title: string;
  readonly text: string;
  readonly confirm: boolean;
}

export type DashboardPrompts = Partial<Readonly<Record<PromptTemplateKey, string>>> & {
  readonly actions?: readonly DashboardPromptAction[];
};

export interface DashboardSessions {
  readonly group: string;
  readonly wakeUpEnabled: boolean;
  readonly archiveOnDeparture: boolean;
  readonly archiveOnDepartureIdleMs: number;
  readonly openAfterStart: boolean;
  readonly worktree: "off" | "auto" | "required";
  readonly worktreeBaseRef?: string;
  readonly worktreeName?: string;
}

/** Deferral policy that can be overridden per dashboard. */
export interface DashboardDeferrals {
  readonly autoWake: boolean;
}

export interface DashboardSettingsPluginDefaults {
  readonly prompts?: DashboardPrompts;
  readonly sessions?: DashboardSessions;
  readonly schedulerCapacity?: number;
  readonly nudge?: NudgeTimingOverrides;
  readonly deferrals?: DashboardDeferrals;
}

/** Same shape as the plugin config readers, injected so rules stay in one place. */
export interface DashboardSettingsValidators {
  prompts(raw: unknown): { config?: DashboardPrompts; error?: string };
  sessions(raw: unknown): { config?: DashboardSessions; error?: string };
  /** Only the two timing thresholds are board-editable. */
  nudge(raw: unknown): { config?: NudgeTimingOverrides; error?: string };
  deferrals(raw: unknown): { config?: DashboardDeferrals; error?: string };
}

export type DashboardSettingKey =
  | `prompts.${PromptSettingKey}`
  | "sessions.group"
  | "sessions.wakeUpEnabled"
  | "sessions.archiveOnDeparture"
  | "sessions.archiveOnDepartureIdleMs"
  | "sessions.openAfterStart"
  | "sessions.worktree"
  | "sessions.worktreeBaseRef"
  | "sessions.worktreeName"
  | "scheduler.cleanupOrphanSessions"
  | "scheduler.autoCloseCompletedEpics"
  | "scheduler.autoIntegrate"
  | "scheduler.unblockWhenDependenciesClosed"
  | "scheduler.capacity"
  | "scheduler.nudgeIdleMinutes"
  | "scheduler.nudgeInProgressMinutes"
  | "deferrals.autoWake";

export interface DashboardSettingsResolution {
  /** Read-only prompt inventory. Descriptor data is returned without prompt bodies. */
  readonly promptCatalog: readonly PromptCatalogEntry[];
  /** Canonical prompt context exposed to browser-side validation and previews. */
  readonly promptContext?: { readonly plugin: PromptPluginContext };
  readonly schedulerCleanupOrphanSessions: boolean;
  readonly schedulerAutoCloseCompletedEpics: boolean;
  readonly schedulerAutoIntegrate: boolean;
  readonly schedulerUnblockWhenDependenciesClosed: boolean;
  readonly prompts?: DashboardPrompts;
  readonly sessions?: DashboardSessions;
  readonly schedulerCapacity?: number;
  /** Board timing overrides; enable, cooldown and the cap stay global. */
  readonly nudge?: NudgeTimingOverrides;
  readonly deferrals?: DashboardDeferrals;
  /** Effective source per key; keys with no candidate are reported as default. */
  readonly sources: Readonly<Record<DashboardSettingKey, DashboardSettingSource>>;
  readonly diagnostics: readonly string[];
}

export interface DashboardSettingsPatch {
  readonly prompts?:
    | (Partial<Readonly<Record<PromptTemplateKey, string | null>>> & {
        readonly actions?: readonly DashboardPromptAction[] | null;
      })
    | null;
  readonly sessions?:
    | {
        readonly group?: string | null;
        readonly wakeUpEnabled?: boolean | null;
        readonly archiveOnDeparture?: boolean | null;
        readonly archiveOnDepartureIdleMs?: number | null;
        readonly openAfterStart?: boolean | null;
        readonly worktree?: "off" | "auto" | "required" | null;
        readonly worktreeBaseRef?: string | null;
        readonly worktreeName?: string | null;
      }
    | null;
  readonly scheduler?:
    | {
        readonly capacity?: number | null;
        readonly cleanupOrphanSessions?: boolean | null;
        readonly autoCloseCompletedEpics?: boolean | null;
        readonly autoIntegrate?: boolean | null;
        readonly unblockWhenDependenciesClosed?: boolean | null;
        readonly nudgeIdleMinutes?: number | null;
        readonly nudgeInProgressMinutes?: number | null;
      }
    | null;
  readonly deferrals?: { readonly autoWake?: boolean | null } | null;
}

export interface DashboardSettingsService {
  read(workspaceId: string, options?: { readonly fresh?: boolean }): Promise<DashboardSettingsResolution>;
  update(workspaceId: string, patch: DashboardSettingsPatch): Promise<DashboardSettingsResolution>;
}

const KEYS = {
  schemaVersion: `${DASHBOARD_CONFIG_PREFIX}schemaVersion`,
  sessionsGroup: `${DASHBOARD_CONFIG_PREFIX}sessions.group`,
  sessionsWakeUpEnabled: `${DASHBOARD_CONFIG_PREFIX}sessions.wakeUpEnabled`,
  sessionsArchiveOnDeparture: `${DASHBOARD_CONFIG_PREFIX}sessions.archiveOnDeparture`,
  sessionsArchiveOnDepartureIdleMs: `${DASHBOARD_CONFIG_PREFIX}sessions.archiveOnDepartureIdleMs`,
  sessionsOpenAfterStart: `${DASHBOARD_CONFIG_PREFIX}sessions.openAfterStart`,
  sessionsWorktree: `${DASHBOARD_CONFIG_PREFIX}sessions.worktree`,
  sessionsWorktreeBaseRef: `${DASHBOARD_CONFIG_PREFIX}sessions.worktreeBaseRef`,
  sessionsWorktreeName: `${DASHBOARD_CONFIG_PREFIX}sessions.worktreeName`,
  schedulerCleanupOrphanSessions: `${DASHBOARD_CONFIG_PREFIX}scheduler.cleanupOrphanSessions`,
  schedulerAutoCloseCompletedEpics: `${DASHBOARD_CONFIG_PREFIX}scheduler.autoCloseCompletedEpics`,
  schedulerAutoIntegrate: `${DASHBOARD_CONFIG_PREFIX}scheduler.autoIntegrate`,
  schedulerUnblockWhenDependenciesClosed: `${DASHBOARD_CONFIG_PREFIX}scheduler.unblockWhenDependenciesClosed`,
  schedulerCapacity: `${DASHBOARD_CONFIG_PREFIX}scheduler.capacity`,
  schedulerNudgeIdleMinutes: `${DASHBOARD_CONFIG_PREFIX}scheduler.nudgeIdleMinutes`,
  schedulerNudgeInProgressMinutes: `${DASHBOARD_CONFIG_PREFIX}scheduler.nudgeInProgressMinutes`,
  deferralsAutoWake: `${DASHBOARD_CONFIG_PREFIX}deferrals.autoWake`,
} as const;

const KEY_OF: Readonly<Record<DashboardSettingKey, string>> = {
  ...Object.fromEntries(
    PROMPT_SETTING_KEYS.map((key) => [
      `prompts.${key}`,
      `${DASHBOARD_CONFIG_PREFIX}prompts.${key}`,
    ]),
  ) as Record<`prompts.${PromptSettingKey}`, string>,
  "sessions.group": KEYS.sessionsGroup,
  "sessions.wakeUpEnabled": KEYS.sessionsWakeUpEnabled,
  "sessions.archiveOnDeparture": KEYS.sessionsArchiveOnDeparture,
  "sessions.archiveOnDepartureIdleMs": KEYS.sessionsArchiveOnDepartureIdleMs,
  "sessions.openAfterStart": KEYS.sessionsOpenAfterStart,
  "sessions.worktree": KEYS.sessionsWorktree,
  "sessions.worktreeBaseRef": KEYS.sessionsWorktreeBaseRef,
  "sessions.worktreeName": KEYS.sessionsWorktreeName,
  "scheduler.autoIntegrate": KEYS.schedulerAutoIntegrate,
  "scheduler.unblockWhenDependenciesClosed": KEYS.schedulerUnblockWhenDependenciesClosed,
  "scheduler.capacity": KEYS.schedulerCapacity,
  "scheduler.cleanupOrphanSessions": KEYS.schedulerCleanupOrphanSessions,
  "scheduler.autoCloseCompletedEpics": KEYS.schedulerAutoCloseCompletedEpics,
  "scheduler.nudgeIdleMinutes": KEYS.schedulerNudgeIdleMinutes,
  "scheduler.nudgeInProgressMinutes": KEYS.schedulerNudgeInProgressMinutes,
  "deferrals.autoWake": KEYS.deferralsAutoWake,
};

const SETTING_KEYS = Object.keys(KEY_OF) as DashboardSettingKey[];

/** One validated store value, still in its domain type. */
type ParsedValue =
  | { readonly type: "prompts"; readonly field: keyof DashboardPrompts; readonly value: unknown }
  | { readonly type: "sessions"; readonly field: keyof DashboardSessions; readonly value: unknown }
  | { readonly type: "scheduler"; readonly field: "capacity"; readonly value: number }
  | {
      readonly type: "nudge";
      readonly field: "idleMinutes" | "inProgressMinutes";
      readonly value: number;
    }
  | { readonly type: "cleanup"; readonly value: boolean }
  | { readonly type: "autoClose"; readonly value: boolean }
  | { readonly type: "autoIntegrate"; readonly value: boolean }
  | { readonly type: "dependencyUnblock"; readonly value: boolean }
  | { readonly type: "deferrals"; readonly field: "autoWake"; readonly value: boolean };

/** Builds the one per-dashboard settings seam shared by read and update. */
export function createDashboardSettingsService(input: {
  readonly repository: FactoryRepository;
  readonly plugin?: DashboardSettingsPluginDefaults;
  readonly promptPlugin?: PromptPluginContext;
  readonly validators: DashboardSettingsValidators;
}): DashboardSettingsService {
  const readConfig = async (workspaceId: string, fresh = false): Promise<Record<string, unknown>> => {
    const result = await input.repository[fresh ? "readFresh" : "read"]<unknown>(workspaceId, { command: "config" });
    if (!result.ok) throw new DashboardSettingsReadError(result);
    if (!isRecord(result.value)) throw new DashboardSettingsReadError();
    return result.value;
  };

  const withPromptContext = (resolved: DashboardSettingsResolution): DashboardSettingsResolution => ({
    ...resolved,
    ...(input.promptPlugin ? { promptContext: { plugin: input.promptPlugin } } : {}),
  });
  return {
    read: async (workspaceId, options) => withPromptContext(
      parseDashboardSettings(await readConfig(workspaceId, options?.fresh), input.plugin, input.validators),
    ),
    update: async (workspaceId, patch) => {
      const raw = await readConfig(workspaceId);
      const changes = planDashboardSettingsUpdate(raw, patch, input.validators);
      for (const change of changes) {
        const result = await input.repository.write(workspaceId, {
          kind: "config",
          action: change.value === undefined ? "unset" : "set",
          key: change.key as `custom.openclaw.dashboard.${string}`,
          ...(change.value === undefined ? {} : { value: change.value }),
        });
        if (!result.ok) throw result.error;
        if (change.value === undefined) delete raw[change.key];
        else raw[change.key] = change.value;
      }
      return withPromptContext(parseDashboardSettings(raw, input.plugin, input.validators));
    },
  };
}

/** Resolves one raw `bd config list --json` object against the plugin defaults. */
export function parseDashboardSettings(
  raw: Record<string, unknown>,
  plugin: DashboardSettingsPluginDefaults = {},
  validators: DashboardSettingsValidators,
): DashboardSettingsResolution {
  const diagnostics: string[] = [];
  const sources = Object.fromEntries(
    SETTING_KEYS.map((key) => [key, "default"]),
  ) as Record<DashboardSettingKey, DashboardSettingSource>;

  if (
    raw[KEYS.schemaVersion] !== undefined &&
    raw[KEYS.schemaVersion] !== String(DASHBOARD_SETTINGS_SCHEMA_VERSION)
  ) {
    return {
      promptCatalog: promptCatalogInventory(),
      schedulerCleanupOrphanSessions: false,
      schedulerAutoCloseCompletedEpics: false,
      schedulerAutoIntegrate: true,
      schedulerUnblockWhenDependenciesClosed: false,
      ...(plugin.prompts ? { prompts: plugin.prompts } : {}),
      ...(plugin.sessions ? { sessions: plugin.sessions } : {}),
      ...(plugin.schedulerCapacity !== undefined
        ? { schedulerCapacity: plugin.schedulerCapacity }
        : {}),
      ...(plugin.nudge ? { nudge: plugin.nudge } : {}),
      ...(plugin.deferrals ? { deferrals: plugin.deferrals } : {}),
      sources: Object.fromEntries(
        SETTING_KEYS.map((key) => [
          key,
          pluginSource(key, plugin) === "default" ? "default" : "plugin",
        ]),
      ) as Record<DashboardSettingKey, DashboardSettingSource>,
      diagnostics: ["Dashboard settings schemaVersion is unsupported; documented defaults were used"],
    };
  }

  // Plugin layer first; the store layer overrides it key by key.
  const prompts: Record<string, unknown> = { ...(plugin.prompts ?? {}) };
  const sessions: Record<string, unknown> = { ...(plugin.sessions ?? {}) };
  let schedulerCleanupOrphanSessions = false;
  let schedulerAutoCloseCompletedEpics = false;
  let schedulerAutoIntegrate = true;
  let schedulerUnblockWhenDependenciesClosed = false;
  let schedulerCapacity = plugin.schedulerCapacity;
  const nudge: Record<string, unknown> = { ...(plugin.nudge ?? {}) };
  const deferrals: Record<string, unknown> = { ...(plugin.deferrals ?? {}) };
  for (const key of SETTING_KEYS) {
    if (hasPluginValue(key, plugin)) sources[key] = "plugin";
  }

  for (const key of SETTING_KEYS) {
    const stored = raw[KEY_OF[key]];
    if (stored === undefined) continue;
    if (typeof stored !== "string") {
      diagnostics.push(`Dashboard setting ${key} is not a string and was ignored`);
      continue;
    }
    const parsed = parseStoreValue(key, stored, validators);
    if (parsed.error) {
      diagnostics.push(`Dashboard setting ${key} was ignored: ${parsed.error}`);
      continue;
    }
    if (parsed.value === undefined) continue;
    if (parsed.value.type === "prompts") prompts[parsed.value.field] = parsed.value.value;
    else if (parsed.value.type === "sessions") sessions[parsed.value.field] = parsed.value.value;
    else if (parsed.value.type === "deferrals") deferrals[parsed.value.field] = parsed.value.value;
    else if (parsed.value.type === "nudge") nudge[parsed.value.field] = parsed.value.value;
    else if (parsed.value.type === "cleanup") schedulerCleanupOrphanSessions = parsed.value.value;
    else if (parsed.value.type === "autoClose") schedulerAutoCloseCompletedEpics = parsed.value.value;
    else if (parsed.value.type === "autoIntegrate") schedulerAutoIntegrate = parsed.value.value;
    else if (parsed.value.type === "dependencyUnblock") {
      schedulerUnblockWhenDependenciesClosed = parsed.value.value;
    }
    else schedulerCapacity = parsed.value.value;
    sources[key] = "store";
  }

  const hasPrompts = plugin.prompts !== undefined || hasStoreSource(sources, "prompts.");
  const hasSessions = plugin.sessions !== undefined || hasStoreSource(sources, "sessions.");
  const hasCapacity = plugin.schedulerCapacity !== undefined || sources["scheduler.capacity"] === "store";
  const hasNudge = plugin.nudge !== undefined || hasStoreSource(sources, "scheduler.nudge");
  const hasDeferrals = plugin.deferrals !== undefined || hasStoreSource(sources, "deferrals.");

  return {
    promptCatalog: promptCatalogInventory(),
    ...(hasPrompts ? { prompts: prompts as DashboardPrompts } : {}),
    ...(hasSessions ? { sessions: sessions as unknown as DashboardSessions } : {}),
    schedulerCleanupOrphanSessions,
    schedulerAutoCloseCompletedEpics,
    schedulerAutoIntegrate,
    schedulerUnblockWhenDependenciesClosed,
    ...(hasCapacity && schedulerCapacity !== undefined ? { schedulerCapacity } : {}),
    ...(hasNudge ? { nudge: nudge as NudgeTimingOverrides } : {}),
    ...(hasDeferrals ? { deferrals: deferrals as unknown as DashboardDeferrals } : {}),
    sources,
    diagnostics,
  };
}

/** Validates a patch and plans the exact set/unset operations. */
export function planDashboardSettingsUpdate(
  raw: Record<string, unknown>,
  patch: DashboardSettingsPatch,
  validators: DashboardSettingsValidators,
): readonly { readonly key: string; readonly value?: string }[] {
  if (!isRecord(patch)) throw new WriteCommandError("INVALID_REQUEST", "patch must be an object");
  const schema = raw[KEYS.schemaVersion];
  if (schema !== undefined && schema !== String(DASHBOARD_SETTINGS_SCHEMA_VERSION)) {
    throw new WriteCommandError("INVALID_REQUEST", "Dashboard settings schemaVersion is unsupported");
  }
  const changes: { key: string; value?: string }[] = [];

  const setKey = (
    id: DashboardSettingKey,
    value: unknown,
    validate: (value: unknown) => { value?: string; error?: string },
  ): void => {
    const key = KEY_OF[id];
    if (value === undefined) return;
    if (value === null) {
      if (Object.hasOwn(raw, key)) changes.push({ key });
      return;
    }
    const parsed = validate(value);
    if (parsed.error) throw new WriteCommandError("INVALID_REQUEST", parsed.error);
    if (parsed.value === undefined) return;
    assertStorableValue(id, parsed.value);
    if (raw[key] !== parsed.value) changes.push({ key, value: parsed.value });
  };

  if (patch.prompts !== undefined && patch.prompts !== null) {
    if (!isRecord(patch.prompts)) {
      throw new WriteCommandError("INVALID_REQUEST", "prompts must be an object");
    }
    assertFields(patch.prompts, PROMPT_SETTING_KEYS, "prompts");
    for (const field of PROMPT_TEMPLATE_KEYS) {
      setKey(`prompts.${field}`, patch.prompts[field], (value) =>
        serializePromptsField(validators, field, value),
      );
    }
    setKey("prompts.actions", patch.prompts.actions, (value) =>
      serializePromptsField(validators, "actions", value),
    );
  } else if (patch.prompts === null) {
    for (const field of PROMPT_SETTING_KEYS) {
      setKey(`prompts.${field}`, null, () => ({}));
    }
  } else {
    // unchanged
  }

  if (patch.sessions !== undefined && patch.sessions !== null) {
    if (!isRecord(patch.sessions)) {
      throw new WriteCommandError("INVALID_REQUEST", "sessions must be an object");
    }
    assertFields(patch.sessions, [
      "group",
      "wakeUpEnabled",
      "archiveOnDeparture",
      "archiveOnDepartureIdleMs",
      "openAfterStart",
      "worktree",
      "worktreeBaseRef",
      "worktreeName",
    ], "sessions");
    for (const field of [
      "group",
      "wakeUpEnabled",
      "archiveOnDeparture",
      "archiveOnDepartureIdleMs",
      "openAfterStart",
      "worktree",
      "worktreeBaseRef",
      "worktreeName",
    ] as const) {
      setKey(`sessions.${field}`, patch.sessions[field], (value) =>
        serializeSessionsField(validators, field, value),
      );
    }
  } else if (patch.sessions === null) {
    for (const field of [
      "group",
      "wakeUpEnabled",
      "archiveOnDeparture",
      "archiveOnDepartureIdleMs",
      "openAfterStart",
      "worktree",
      "worktreeBaseRef",
      "worktreeName",
    ] as const) {
      setKey(`sessions.${field}`, null, () => ({}));
    }
  }

  if (patch.scheduler !== undefined && patch.scheduler !== null) {
    if (!isRecord(patch.scheduler)) {
      throw new WriteCommandError("INVALID_REQUEST", "scheduler must be an object");
    }
    assertFields(patch.scheduler, [
      "capacity",
      "cleanupOrphanSessions",
      "autoCloseCompletedEpics",
      "autoIntegrate",
      "unblockWhenDependenciesClosed",
      "nudgeIdleMinutes",
      "nudgeInProgressMinutes",
    ], "scheduler");
    setKey("scheduler.cleanupOrphanSessions", patch.scheduler.cleanupOrphanSessions, (value) =>
      typeof value === "boolean" ? { value: String(value) } : { error: "scheduler.cleanupOrphanSessions must be a boolean" },
    );
    setKey("scheduler.autoCloseCompletedEpics", patch.scheduler.autoCloseCompletedEpics, (value) =>
      typeof value === "boolean" ? { value: String(value) } : { error: "scheduler.autoCloseCompletedEpics must be a boolean" },
    );
    setKey("scheduler.autoIntegrate", patch.scheduler.autoIntegrate, (value) =>
      typeof value === "boolean" ? { value: String(value) } : { error: "scheduler.autoIntegrate must be a boolean" },
    );
    setKey("scheduler.unblockWhenDependenciesClosed", patch.scheduler.unblockWhenDependenciesClosed, (value) =>
      typeof value === "boolean"
        ? { value: String(value) }
        : { error: "scheduler.unblockWhenDependenciesClosed must be a boolean" },
    );
    setKey("scheduler.capacity", patch.scheduler.capacity, serializeCapacity);
    setKey("scheduler.nudgeIdleMinutes", patch.scheduler.nudgeIdleMinutes, (value) =>
      serializeNudgeMinutes(validators, "idleMinutes", value),
    );
    setKey("scheduler.nudgeInProgressMinutes", patch.scheduler.nudgeInProgressMinutes, (value) =>
      serializeNudgeMinutes(validators, "inProgressMinutes", value),
    );
  } else if (patch.scheduler === null) {
    setKey("scheduler.cleanupOrphanSessions", null, () => ({}));
    setKey("scheduler.autoCloseCompletedEpics", null, () => ({}));
    setKey("scheduler.autoIntegrate", null, () => ({}));
    setKey("scheduler.unblockWhenDependenciesClosed", null, () => ({}));
    setKey("scheduler.capacity", null, () => ({}));
    setKey("scheduler.nudgeIdleMinutes", null, () => ({}));
    setKey("scheduler.nudgeInProgressMinutes", null, () => ({}));
  }

  if (patch.deferrals !== undefined && patch.deferrals !== null) {
    if (!isRecord(patch.deferrals)) {
      throw new WriteCommandError("INVALID_REQUEST", "deferrals must be an object");
    }
    assertFields(patch.deferrals, ["autoWake"], "deferrals");
    setKey("deferrals.autoWake", patch.deferrals.autoWake, (value) =>
      serializeDeferralsField(validators, "autoWake", value),
    );
  } else if (patch.deferrals === null) {
    setKey("deferrals.autoWake", null, () => ({}));
  }

  if (changes.length && raw[KEYS.schemaVersion] !== String(DASHBOARD_SETTINGS_SCHEMA_VERSION)) {
    changes.unshift({ key: KEYS.schemaVersion, value: String(DASHBOARD_SETTINGS_SCHEMA_VERSION) });
  }
  return changes;
}

function parseStoreValue(
  key: DashboardSettingKey,
  stored: string,
  validators: DashboardSettingsValidators,
): { value?: ParsedValue; error?: string } {
  if (key === "prompts.actions") {
    let parsed: unknown;
    try {
      parsed = JSON.parse(stored);
    } catch {
      return { error: "prompts.actions must be JSON" };
    }
    const result = validators.prompts({ actions: parsed });
    if (result.error) return { error: result.error };
    return { value: { type: "prompts", field: "actions", value: result.config?.actions } };
  }
  if (key.startsWith("prompts.")) {
    const field = key.slice("prompts.".length) as PromptTemplateKey;
    const result = validators.prompts({ [field]: stored });
    if (result.error) return { error: result.error };
    return { value: { type: "prompts", field, value: result.config?.[field] } };
  }
  if (key === "scheduler.nudgeIdleMinutes" || key === "scheduler.nudgeInProgressMinutes") {
    const field = key === "scheduler.nudgeIdleMinutes" ? "idleMinutes" : "inProgressMinutes";
    const parsed = storeStringToNudgeMinutes(validators, field, stored);
    return parsed.error
      ? { error: parsed.error }
      : { value: { type: "nudge", field, value: Number(parsed.value) } };
  }
  if (key === "scheduler.cleanupOrphanSessions") {
    return stored === "true" || stored === "false"
      ? { value: { type: "cleanup", value: stored === "true" } }
      : { error: 'scheduler.cleanupOrphanSessions must be "true" or "false"' };
  }
  if (key === "scheduler.autoCloseCompletedEpics") {
    return stored === "true" || stored === "false"
      ? { value: { type: "autoClose", value: stored === "true" } }
      : { error: 'scheduler.autoCloseCompletedEpics must be "true" or "false"' };
  }
  if (key === "scheduler.autoIntegrate") {
    return stored === "true" || stored === "false"
      ? { value: { type: "autoIntegrate", value: stored === "true" } }
      : { error: 'scheduler.autoIntegrate must be "true" or "false"' };
  }
  if (key === "scheduler.unblockWhenDependenciesClosed") {
    return stored === "true" || stored === "false"
      ? { value: { type: "dependencyUnblock", value: stored === "true" } }
      : { error: 'scheduler.unblockWhenDependenciesClosed must be "true" or "false"' };
  }
  if (key === "scheduler.capacity") {
    const parsed = serializeCapacity(stored);
    return parsed.error ? { error: parsed.error } : {
      value: { type: "scheduler", field: "capacity", value: Number(parsed.value) },
    };
  }
  if (key === "deferrals.autoWake") {
    if (stored !== "true" && stored !== "false") {
      return { error: 'deferrals.autoWake must be "true" or "false"' };
    }
    return { value: { type: "deferrals", field: "autoWake", value: stored === "true" } };
  }
  const field = key.slice("sessions.".length) as keyof DashboardSessions;
  const typed = storeStringToSessionValue(field, stored);
  if ("error" in typed) return { error: typed.error };
  const result = validators.sessions({ [field]: typed.value });
  if (result.error) return { error: result.error };
  return { value: { type: "sessions", field, value: result.config?.[field] } };
}

function storeStringToSessionValue(
  field: keyof DashboardSessions,
  stored: string,
): { value?: unknown; error?: string } {
  if (field === "wakeUpEnabled" || field === "archiveOnDeparture" || field === "openAfterStart") {
    if (stored !== "true" && stored !== "false") {
      return { error: `sessions.${field} must be "true" or "false"` };
    }
    return { value: stored === "true" };
  }
  if (field === "archiveOnDepartureIdleMs") {
    if (!/^\d{1,9}$/.test(stored)) {
      return { error: "sessions.archiveOnDepartureIdleMs must be a whole number of milliseconds" };
    }
    return { value: Number(stored) };
  }
  return { value: stored };
}

function serializePromptsField(
  validators: DashboardSettingsValidators,
  field: PromptSettingKey,
  value: unknown,
): { value?: string; error?: string } {
  if (field === "actions") {
    const result = validators.prompts({ actions: value });
    if (result.error) return { error: result.error };
    return { value: JSON.stringify(result.config?.actions ?? []) };
  }
  if (typeof value !== "string") return { error: `prompts.${field} must be a string` };
  const result = validators.prompts({ [field]: value });
  if (result.error) return { error: result.error };
  return { value };
}

function serializeSessionsField(
  validators: DashboardSettingsValidators,
  field: keyof DashboardSessions,
  value: unknown,
): { value?: string; error?: string } {
  if (field === "wakeUpEnabled" || field === "archiveOnDeparture" || field === "openAfterStart") {
    if (typeof value !== "boolean") return { error: `sessions.${field} must be a boolean` };
  }
  if (field === "archiveOnDepartureIdleMs") {
    if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
      return { error: "sessions.archiveOnDepartureIdleMs must be a whole number of milliseconds" };
    }
  }
  if (field === "worktree") {
    if (value !== "off" && value !== "auto" && value !== "required") {
      return { error: 'sessions.worktree must be "off", "auto" or "required"' };
    }
  }
  if ((field === "group" || field === "worktreeBaseRef" || field === "worktreeName") && typeof value !== "string") {
    return { error: `sessions.${field} must be a string` };
  }
  const result = validators.sessions({ [field]: value });
  if (result.error) return { error: result.error };
  return { value: String(value) };
}

function serializeDeferralsField(
  validators: DashboardSettingsValidators,
  field: "autoWake",
  value: unknown,
): { value?: string; error?: string } {
  if (typeof value !== "boolean") return { error: `deferrals.${field} must be a boolean` };
  const result = validators.deferrals({ [field]: value });
  if (result.error) return { error: result.error };
  return { value: String(value) };
}

function storeStringToNudgeMinutes(
  validators: DashboardSettingsValidators,
  field: "idleMinutes" | "inProgressMinutes",
  stored: string,
): { value?: string; error?: string } {
  if (!/^\d{1,6}$/.test(stored)) {
    return { error: `scheduler.nudge.${field} must be a whole number of minutes` };
  }
  return serializeNudgeMinutes(validators, field, Number(stored));
}

/** Same range rule as the plugin config: whole minutes from 0 through 525600. */
function serializeNudgeMinutes(
  validators: DashboardSettingsValidators,
  field: "idleMinutes" | "inProgressMinutes",
  value: unknown,
): { value?: string; error?: string } {
  if (typeof value !== "number" || !Number.isInteger(value)) {
    return { error: `scheduler.nudge.${field} must be a whole number of minutes` };
  }
  const result = validators.nudge({ [field]: value });
  if (result.error) return { error: result.error };
  const resolved = result.config?.[field];
  return resolved === undefined
    ? { error: `scheduler.nudge.${field} was ignored` }
    : { value: String(resolved) };
}

function serializeCapacity(value: unknown): { value?: string; error?: string } {
  if (typeof value === "string") {
    if (!/^\d{1,3}$/.test(value)) return { error: "scheduler.capacity must be a whole number" };
    return { value };
  }
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 64) {
    return { error: "scheduler.capacity must be a whole number from 1 to 64" };
  }
  return { value: String(value) };
}

function assertStorableValue(id: DashboardSettingKey, value: string): void {
  if (value.length > DASHBOARD_CONFIG_VALUE_LIMIT) {
    throw new WriteCommandError("INVALID_REQUEST", `${id} is too large`);
  }
  if (value.startsWith("-") || /[\u0000\r\n]/.test(value)) {
    throw new WriteCommandError("INVALID_REQUEST", `${id} has an unsupported value`);
  }
}

function assertFields(
  value: Record<string, unknown>,
  allowed: readonly string[],
  group: string,
): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      throw new WriteCommandError("INVALID_REQUEST", `${group}.${key} is not editable`);
    }
  }
}

function hasPluginValue(key: DashboardSettingKey, plugin: DashboardSettingsPluginDefaults): boolean {
  const [group, field] = key.split(".") as [string, string];
  if (group === "prompts") return plugin.prompts !== undefined && (plugin.prompts as Record<string, unknown>)[field] !== undefined;
  if (group === "sessions") return plugin.sessions !== undefined && (plugin.sessions as unknown as Record<string, unknown>)[field] !== undefined;
  if (group === "deferrals") {
    return plugin.deferrals !== undefined &&
      (plugin.deferrals as unknown as Record<string, unknown>)[field] !== undefined;
  }
  if (key === "scheduler.nudgeIdleMinutes") return plugin.nudge?.idleMinutes !== undefined;
  if (key === "scheduler.nudgeInProgressMinutes") return plugin.nudge?.inProgressMinutes !== undefined;
  return key === "scheduler.capacity" && plugin.schedulerCapacity !== undefined;
}

function pluginSource(
  key: DashboardSettingKey,
  plugin: DashboardSettingsPluginDefaults,
): DashboardSettingSource {
  return hasPluginValue(key, plugin) ? "plugin" : "default";
}

function hasStoreSource(
  sources: Readonly<Record<DashboardSettingKey, DashboardSettingSource>>,
  prefix: string,
): boolean {
  return SETTING_KEYS.some((key) => key.startsWith(prefix) && sources[key] === "store");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

class DashboardSettingsReadError extends Error {
  readonly code: string;
  constructor(result?: FactoryReadResult<unknown>) {
    const error = result && !result.ok ? result.error : undefined;
    super(error?.message ?? "Dashboard settings could not be read");
    this.code = error?.code ?? "invalid_output";
  }
}
