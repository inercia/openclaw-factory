import type { TemplateValue } from "./template.ts";

export type PromptSettingSource = "store" | "plugin" | "default";

/**
 * Prompt-safe snapshot of the effective plugin layer. Store and board values
 * deliberately never enter this object: callers can compare this namespace
 * with `board.*` to tell plugin defaults from live store policy and overrides.
 *
 * Paths, endpoint details, credentials and raw prompt bodies are intentionally
 * absent. Nullable scalar fields and arrays retain their native shape instead
 * of being flattened into strings.
 */
export interface PromptPluginContext {
  readonly delivery: {
    readonly defaults: {
      readonly integrationMode: "direct_merge" | "pull_request";
      readonly targetBranch: string;
      readonly review: {
        readonly required: boolean;
        readonly reviewer: "agent" | "human" | "either" | "both";
        readonly independent: boolean;
        readonly maxRounds: number;
        readonly agent: string | null;
      };
      readonly cleanup: { readonly afterIntegration: "manual" | "automatic" };
      readonly integration: {
        readonly execution: "manual" | "linked_session_prompt";
        readonly trigger: "explicit" | "automatic";
        readonly handoff: "staged" | "inline";
        readonly recovery: "agent" | "manual";
        readonly agent: string | null;
      };
      readonly pullRequest: {
        readonly merge: "manual" | "automatic";
        readonly method: "merge" | "squash" | "rebase";
      };
    };
    readonly reconciler: {
      readonly mode: "off" | "observe" | "apply";
      readonly maxTransitionsPerPass: number;
    };
  };
  readonly sessions: {
    readonly group: string;
    readonly wakeUpEnabled: boolean;
    readonly archiveOnDeparture: boolean;
    readonly archiveOnDepartureIdleMs: number;
    readonly openAfterStart: boolean;
    readonly worktree: "off" | "auto" | "required";
    readonly worktreeBaseRef: string | null;
    readonly worktreeName: string | null;
  };
  readonly scheduler: {
    readonly enabled: boolean;
    readonly capacity: number;
    readonly pollIntervalMs: number;
    readonly dispatchInterval: string | null;
    /** Workspace ids are safe; configured roots and endpoints never cross this boundary. */
    readonly workspaces: readonly string[];
    readonly recovery: { readonly autoBlockOnExhaustion: boolean };
  };
  readonly nudge: {
    readonly enabled: boolean;
    readonly idleMinutes: number;
    readonly inProgressMinutes: number;
    readonly maxPerTicket: number;
    readonly cooldownMinutes: number;
  };
  readonly deferrals: {
    readonly autoWake: boolean;
    readonly pollIntervalMs: number;
  };
  readonly prompts: {
    readonly startWorkConfigured: boolean;
    readonly unblockConfigured: boolean;
    readonly resumeWorkConfigured: boolean;
    readonly discussConfigured: boolean;
    readonly deliveryNudgeConfigured: boolean;
    readonly wakeUpConfigured: boolean;
    readonly verificationConfigured: boolean;
    readonly actionCount: number;
  };
}

/** Validates the serializable contract consumed by browser previews. */
export function isPromptPluginContext(value: unknown): value is PromptPluginContext {
  const object = (entry: unknown): entry is Record<string, unknown> =>
    typeof entry === "object" && entry !== null && !Array.isArray(entry);
  const enumValue = (entry: unknown, allowed: readonly string[]): boolean =>
    typeof entry === "string" && allowed.includes(entry);
  const nullableString = (entry: unknown) => entry === null || typeof entry === "string";
  const finite = (entry: unknown) => typeof entry === "number" && Number.isFinite(entry);
  if (!object(value) || !object(value.delivery) || !object(value.sessions) ||
      !object(value.scheduler) || !object(value.nudge) || !object(value.deferrals) ||
      !object(value.prompts)) return false;
  const delivery = value.delivery;
  if (!object(delivery.defaults) || !object(delivery.reconciler)) return false;
  const defaults = delivery.defaults;
  if (!enumValue(defaults.integrationMode, ["direct_merge", "pull_request"]) ||
      typeof defaults.targetBranch !== "string" || !object(defaults.review) ||
      !object(defaults.cleanup) || !object(defaults.integration) ||
      !object(defaults.pullRequest)) return false;
  const review = defaults.review;
  const integration = defaults.integration;
  const pullRequest = defaults.pullRequest;
  if (typeof review.required !== "boolean" ||
      !enumValue(review.reviewer, ["agent", "human", "either", "both"]) ||
      typeof review.independent !== "boolean" || !finite(review.maxRounds) ||
      !nullableString(review.agent) ||
      !enumValue(defaults.cleanup.afterIntegration, ["manual", "automatic"]) ||
      !enumValue(integration.execution, ["manual", "linked_session_prompt"]) ||
      !enumValue(integration.trigger, ["explicit", "automatic"]) ||
      !enumValue(integration.handoff, ["staged", "inline"]) ||
      !enumValue(integration.recovery, ["agent", "manual"]) ||
      !nullableString(integration.agent) ||
      !enumValue(pullRequest.merge, ["manual", "automatic"]) ||
      !enumValue(pullRequest.method, ["merge", "squash", "rebase"]) ||
      !enumValue(delivery.reconciler.mode, ["off", "observe", "apply"]) ||
      !finite(delivery.reconciler.maxTransitionsPerPass)) return false;
  const sessions = value.sessions;
  if (typeof sessions.group !== "string" || typeof sessions.wakeUpEnabled !== "boolean" ||
      typeof sessions.archiveOnDeparture !== "boolean" ||
      !finite(sessions.archiveOnDepartureIdleMs) ||
      typeof sessions.openAfterStart !== "boolean" ||
      !enumValue(sessions.worktree, ["off", "auto", "required"]) ||
      !nullableString(sessions.worktreeBaseRef) || !nullableString(sessions.worktreeName)) return false;
  const scheduler = value.scheduler;
  if (typeof scheduler.enabled !== "boolean" || !finite(scheduler.capacity) ||
      !finite(scheduler.pollIntervalMs) || !nullableString(scheduler.dispatchInterval) ||
      !Array.isArray(scheduler.workspaces) ||
      scheduler.workspaces.some((entry) => typeof entry !== "string") ||
      !object(scheduler.recovery) ||
      typeof scheduler.recovery.autoBlockOnExhaustion !== "boolean") return false;
  const nudge = value.nudge;
  if (typeof nudge.enabled !== "boolean" || !finite(nudge.idleMinutes) ||
      !finite(nudge.inProgressMinutes) || !finite(nudge.maxPerTicket) ||
      !finite(nudge.cooldownMinutes)) return false;
  if (typeof value.deferrals.autoWake !== "boolean" || !finite(value.deferrals.pollIntervalMs)) return false;
  const prompts = value.prompts;
  return typeof prompts.startWorkConfigured === "boolean" &&
    typeof prompts.unblockConfigured === "boolean" &&
    typeof prompts.resumeWorkConfigured === "boolean" &&
    typeof prompts.discussConfigured === "boolean" &&
    typeof prompts.deliveryNudgeConfigured === "boolean" &&
    typeof prompts.wakeUpConfigured === "boolean" &&
    typeof prompts.verificationConfigured === "boolean" &&
    finite(prompts.actionCount);
}

/**
 * The effective board/store configuration safe to expose to prompt templates.
 * This is deliberately an allowlist: paths and host configuration never enter
 * the prompt context, even when the underlying plugin configuration contains
 * them.
 */
export interface PromptBoardContext {
  readonly available: boolean;
  readonly availability: "available" | "unfiled" | "unavailable";
  readonly diagnostic?: string;
  readonly workspace: {
    readonly id: string;
    readonly name?: string;
    readonly icon?: string;
    readonly description?: string;
  };
  readonly identity?: {
    readonly key: string;
    readonly epicId: string;
    readonly name: string;
    readonly icon?: string;
    readonly color?: string;
    readonly markerNamespace?: "openclawFactory" | "openclawBeads";
  };
  readonly display: {
    readonly hideEmpty?: boolean;
    readonly autoCollapseEmpty?: boolean;
  };
  readonly sessions: {
    readonly group?: string;
    readonly wakeUpEnabled?: boolean;
    readonly archiveOnDeparture?: boolean;
    readonly archiveOnDepartureIdleMs?: number;
    readonly openAfterStart?: boolean;
    readonly worktree?: "off" | "auto" | "required";
    readonly worktreeBaseRef?: string;
    readonly worktreeName?: string;
  };
  readonly scheduler: {
    readonly enabled?: boolean;
    readonly capacity?: number;
    readonly cleanupOrphanSessions?: boolean;
    readonly autoCloseCompletedEpics?: boolean;
    readonly autoIntegrate?: boolean;
    readonly unblockWhenDependenciesClosed?: boolean;
  };
  readonly nudge: {
    readonly enabled?: boolean;
    readonly idleMinutes?: number;
    readonly inProgressMinutes?: number;
    readonly maxPerTicket?: number;
    readonly cooldownMinutes?: number;
  };
  readonly deferrals: { readonly autoWake?: boolean };
  readonly prompts: {
    readonly startWork?: PromptSettingSource;
    readonly unblock?: PromptSettingSource;
    readonly resumeWork?: PromptSettingSource;
    readonly discuss?: PromptSettingSource;
    readonly deliveryNudge?: PromptSettingSource;
    readonly wakeUp?: PromptSettingSource;
    readonly verification?: PromptSettingSource;
    readonly actions?: PromptSettingSource;
    readonly actionCount?: number;
  };
  readonly delivery: {
    /** Whether ticket-effective delivery facts were resolved from authoritative inputs. */
    readonly factsStatus?: "available" | "unavailable";
    readonly policyStatus?: "initialized" | "uninitialized" | "invalid" | "unsupported_version";
    /** Exact content revision of the delivery policy used to resolve the facts. */
    readonly policyRevision?: string;
    /** Exact ticket/board/policy version tuple used for prompt requirements. */
    readonly requirementsRevision?: string;
    /** Ticket-effective integration mode, including an explicit no-integration result. */
    readonly integrationMode?: "direct_merge" | "pull_request" | "none";
    readonly targetBranch?: string;
    readonly reviewRequired?: boolean;
    readonly reviewer?: "agent" | "human" | "either" | "both";
    readonly reviewIndependent?: boolean;
    readonly reviewMaxRounds?: number;
    readonly cleanupAfterIntegration?: "manual" | "automatic";
    readonly integrationExecution?: "manual" | "linked_session_prompt";
    readonly integrationTrigger?: "explicit" | "automatic";
    readonly integrationHandoff?: "staged" | "inline";
    readonly integrationRecovery?: "agent" | "manual";
    readonly requireVerification?: boolean;
    readonly requireIntegration?: boolean;
  };
  readonly sources: {
    readonly workspaceName?: PromptSettingSource;
    readonly workspaceIcon?: PromptSettingSource;
    readonly workspaceDescription?: PromptSettingSource;
    readonly displayHideEmpty?: PromptSettingSource;
    readonly displayAutoCollapseEmpty?: PromptSettingSource;
    readonly sessionsGroup?: PromptSettingSource;
    readonly sessionsWakeUp?: PromptSettingSource;
    readonly sessionsArchiveOnDeparture?: PromptSettingSource;
    readonly sessionsArchiveIdle?: PromptSettingSource;
    readonly sessionsOpenAfterStart?: PromptSettingSource;
    readonly sessionsWorktree?: PromptSettingSource;
    readonly sessionsWorktreeBaseRef?: PromptSettingSource;
    readonly sessionsWorktreeName?: PromptSettingSource;
    readonly schedulerCleanupOrphanSessions?: PromptSettingSource;
    readonly schedulerAutoCloseCompletedEpics?: PromptSettingSource;
    readonly schedulerAutoIntegrate?: PromptSettingSource;
    readonly schedulerUnblockWhenDependenciesClosed?: PromptSettingSource;
    readonly schedulerCapacity?: PromptSettingSource;
    readonly schedulerNudgeIdle?: PromptSettingSource;
    readonly schedulerNudgeInProgress?: PromptSettingSource;
    readonly deferralsAutoWake?: PromptSettingSource;
  };
  readonly diagnosticCount: number;
}

export interface PromptTemplateContext {
  readonly board?: PromptBoardContext;
  readonly plugin?: PromptPluginContext;
}

/** One flat path list keeps plugin validation and rendering on one contract. */
export const PLUGIN_PROMPT_PLACEHOLDERS = [
  "plugin.delivery.defaults.integrationMode",
  "plugin.delivery.defaults.targetBranch",
  "plugin.delivery.defaults.review.required",
  "plugin.delivery.defaults.review.reviewer",
  "plugin.delivery.defaults.review.independent",
  "plugin.delivery.defaults.review.maxRounds",
  "plugin.delivery.defaults.review.agent",
  "plugin.delivery.defaults.cleanup.afterIntegration",
  "plugin.delivery.defaults.integration.execution",
  "plugin.delivery.defaults.integration.trigger",
  "plugin.delivery.defaults.integration.handoff",
  "plugin.delivery.defaults.integration.recovery",
  "plugin.delivery.defaults.integration.agent",
  "plugin.delivery.defaults.pullRequest.merge",
  "plugin.delivery.defaults.pullRequest.method",
  "plugin.delivery.reconciler.mode",
  "plugin.delivery.reconciler.maxTransitionsPerPass",
  "plugin.sessions.group",
  "plugin.sessions.wakeUpEnabled",
  "plugin.sessions.archiveOnDeparture",
  "plugin.sessions.archiveOnDepartureIdleMs",
  "plugin.sessions.openAfterStart",
  "plugin.sessions.worktree",
  "plugin.sessions.worktreeBaseRef",
  "plugin.sessions.worktreeName",
  "plugin.scheduler.enabled",
  "plugin.scheduler.capacity",
  "plugin.scheduler.pollIntervalMs",
  "plugin.scheduler.dispatchInterval",
  "plugin.scheduler.recovery.autoBlockOnExhaustion",
  "plugin.nudge.enabled",
  "plugin.nudge.idleMinutes",
  "plugin.nudge.inProgressMinutes",
  "plugin.nudge.maxPerTicket",
  "plugin.nudge.cooldownMinutes",
  "plugin.deferrals.autoWake",
  "plugin.deferrals.pollIntervalMs",
  "plugin.prompts.startWorkConfigured",
  "plugin.prompts.unblockConfigured",
  "plugin.prompts.resumeWorkConfigured",
  "plugin.prompts.discussConfigured",
  "plugin.prompts.deliveryNudgeConfigured",
  "plugin.prompts.wakeUpConfigured",
  "plugin.prompts.verificationConfigured",
  "plugin.prompts.actionCount",
] as const;

/** One flat path list keeps settings validation and rendering on one contract. */
export const BOARD_PROMPT_PLACEHOLDERS = [
  "board.available",
  "board.availability",
  "board.diagnostic",
  "board.workspace.id",
  "board.workspace.name",
  "board.workspace.icon",
  "board.workspace.description",
  "board.identity.key",
  "board.identity.epicId",
  "board.identity.name",
  "board.identity.icon",
  "board.identity.color",
  "board.identity.markerNamespace",
  "board.display.hideEmpty",
  "board.display.autoCollapseEmpty",
  "board.sessions.group",
  "board.sessions.wakeUpEnabled",
  "board.sessions.archiveOnDeparture",
  "board.sessions.archiveOnDepartureIdleMs",
  "board.sessions.openAfterStart",
  "board.sessions.worktree",
  "board.sessions.worktreeBaseRef",
  "board.sessions.worktreeName",
  "board.scheduler.enabled",
  "board.scheduler.capacity",
  "board.scheduler.cleanupOrphanSessions",
  "board.scheduler.autoCloseCompletedEpics",
  "board.scheduler.autoIntegrate",
  "board.scheduler.unblockWhenDependenciesClosed",
  "board.nudge.enabled",
  "board.nudge.idleMinutes",
  "board.nudge.inProgressMinutes",
  "board.nudge.maxPerTicket",
  "board.nudge.cooldownMinutes",
  "board.deferrals.autoWake",
  "board.prompts.startWork",
  "board.prompts.unblock",
  "board.prompts.resumeWork",
  "board.prompts.discuss",
  "board.prompts.deliveryNudge",
  "board.prompts.wakeUp",
  "board.prompts.verification",
  "board.prompts.actions",
  "board.prompts.actionCount",
  "board.delivery.factsStatus",
  "board.delivery.policyStatus",
  "board.delivery.policyRevision",
  "board.delivery.requirementsRevision",
  "board.delivery.integrationMode",
  "board.delivery.targetBranch",
  "board.delivery.reviewRequired",
  "board.delivery.reviewer",
  "board.delivery.reviewIndependent",
  "board.delivery.reviewMaxRounds",
  "board.delivery.cleanupAfterIntegration",
  "board.delivery.integrationExecution",
  "board.delivery.integrationTrigger",
  "board.delivery.integrationHandoff",
  "board.delivery.integrationRecovery",
  "board.delivery.requireVerification",
  "board.delivery.requireIntegration",
  "board.sources.sessionsWakeUp",
  "board.sources.workspaceName",
  "board.sources.workspaceIcon",
  "board.sources.workspaceDescription",
  "board.sources.displayHideEmpty",
  "board.sources.displayAutoCollapseEmpty",
  "board.sources.sessionsGroup",
  "board.sources.sessionsArchiveOnDeparture",
  "board.sources.sessionsArchiveIdle",
  "board.sources.sessionsOpenAfterStart",
  "board.sources.sessionsWorktree",
  "board.sources.sessionsWorktreeBaseRef",
  "board.sources.sessionsWorktreeName",
  "board.sources.schedulerCleanupOrphanSessions",
  "board.sources.schedulerAutoCloseCompletedEpics",
  "board.sources.schedulerAutoIntegrate",
  "board.sources.schedulerUnblockWhenDependenciesClosed",
  "board.sources.schedulerCapacity",
  "board.sources.schedulerNudgeIdle",
  "board.sources.schedulerNudgeInProgress",
  "board.sources.deferralsAutoWake",
  "board.diagnosticCount",
] as const;

export function unavailableBoardContext(workspaceId: string, diagnostic?: string): PromptBoardContext {
  return {
    available: false,
    availability: "unavailable",
    ...(diagnostic ? { diagnostic } : {}),
    workspace: { id: workspaceId },
    display: {},
    sessions: {},
    scheduler: {},
    nudge: {},
    deferrals: {},
    prompts: {},
    delivery: { factsStatus: "unavailable" },
    sources: {},
    diagnosticCount: diagnostic ? 1 : 0,
  };
}

function readLeaf(value: unknown, path: readonly string[]): unknown {
  let cursor = value;
  for (const part of path) {
    if (!cursor || typeof cursor !== "object" || !Object.hasOwn(cursor, part)) return undefined;
    cursor = (cursor as Record<string, unknown>)[part];
  }
  return cursor;
}

/** Flattens only the allowlisted leaves while preserving absent values as empty. */
export function boardPromptValues(
  board: PromptBoardContext | undefined,
  boardKey = "",
): Readonly<Record<string, TemplateValue>> {
  const values: Record<string, TemplateValue> = { board: boardKey };
  if (!board) return values;
  for (const path of BOARD_PROMPT_PLACEHOLDERS) {
    const value = readLeaf(board, path.split(".").slice(1));
    values[path] = value === undefined || typeof value === "object" ? undefined : value as Exclude<TemplateValue, object>;
  }
  return values;
}

/** Flattens only primitive plugin leaves allowed by the shared template contract. */
export function pluginPromptValues(
  plugin: PromptPluginContext | undefined,
): Readonly<Record<string, TemplateValue>> {
  const values: Record<string, TemplateValue> = {};
  if (!plugin) return values;
  for (const path of PLUGIN_PROMPT_PLACEHOLDERS) {
    const value = readLeaf(plugin, path.split(".").slice(1));
    values[path] = value === undefined || typeof value === "object" ? undefined : value as Exclude<TemplateValue, object>;
  }
  return values;
}
