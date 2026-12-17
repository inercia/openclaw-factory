import { isAbsolute } from "node:path";
import defaultPromptActions from "../../shared/default-prompt-actions.json";
import {
  PROMPT_TEMPLATE_KEYS,
  type PromptTemplateKey,
} from "../../shared/dashboard-prompt-keys.ts";
import {
  DELIVERY_NUDGE_PLACEHOLDERS, DISCUSS_PLACEHOLDERS, RESUME_PLACEHOLDERS,
  START_PLACEHOLDERS, UNBLOCK_PLACEHOLDERS,
  VERIFICATION_PLACEHOLDERS, WAKE_UP_PLACEHOLDERS,
} from "../../shared/prompts.ts";
import { TemplateError, assertTemplatePlaceholders } from "../../shared/template.ts";
import { assertPromptEnvelopeSlots } from "../../shared/prompt-catalog.ts";
import {
  DEFAULT_ARCHIVE_IDLE_MS,
  MAX_ARCHIVE_IDLE_MS,
} from "../../shared/session-archive-guard.ts";
import {
  DEFAULT_NUDGE_POLICY,
  type NudgePolicyConfig,
  type NudgeTimingOverrides,
} from "../../shared/nudge-policy.ts";
import {
  DEFAULT_DEFER_WAKE_INTERVAL_MS,
  MIN_DEFER_WAKE_INTERVAL_MS,
} from "../delivery/defer-wake.ts";
import { type DeliveryPolicy, validateDeliveryPolicy } from "../delivery/delivery-policy.ts";
import { DEFAULT_DELIVERY_POLICY_DEFAULTS } from "../delivery/delivery-setup.ts";
import { DISCOVERY_DEFAULTS, DISCOVERY_LIMITS, type FactoryDiscoveryConfig } from "../store/discovery.ts";
import { readDoltConfig, type FactoryDoltConfig } from "../store/dolt-server.ts";
import { readReadySourceConfig, type ReadySource } from "../store/ready.ts";
import { readStoreTransportConfig } from "../store/store-transport-config.ts";
import { readDeliveryGithubConfig, type FactoryDeliveryGithubConfig } from "./delivery-github-config.ts";
import { readNoCheckoutConfig } from "./scheduler-no-checkout-config.ts";
import type {
  FactoryStoreHttpConfig,
  FactoryStoreTransportMode,
  FactoryStoreWriteTransportMode,
} from "./transport-config-types.ts";

export type {
  FactoryStoreHttpConfig,
  FactoryStoreTransportMode,
  FactoryStoreWriteTransportMode,
} from "./transport-config-types.ts";

export interface FactoryWriteConfig {
  readonly enabled: boolean;
  readonly allowDelete: boolean;
  readonly repairAssignees?: boolean;
  readonly workspaces: readonly string[];
  /** Absolute JSONL path for the durable write outbox; absent means disabled. */
  readonly outboxFile?: string;
}
export interface FactoryPromptAction {
  readonly icon?: string;
  readonly title: string;
  readonly text: string;
  readonly confirm: boolean;
}

export type FactoryPromptsConfig = Partial<Readonly<Record<PromptTemplateKey, string>>> & {
  readonly actions?: readonly FactoryPromptAction[];
};

export interface FactoryColumnsConfig {
  readonly hidePinnedAndHookedWhenEmpty: boolean;
  readonly autoCollapseEmpty: boolean;
}

export interface FactorySessionsConfig {
  /**
   * Sidebar group for every session this plugin starts for ticket work. Empty
   * means ungrouped; a later rename never moves sessions already created.
   */
  readonly group: string;
  /** Operator switch for the idle-session nudge; on by default. */
  readonly wakeUpEnabled: boolean;
  /**
   * Archive a departed ticket's session (ob-3i5.95). On by default; when false a
   * departure still frees its slot but never archives the session.
   */
  readonly archiveOnDeparture: boolean;
  /** Quiet time required before a departure archives; one minute by default. */
  readonly archiveOnDepartureIdleMs: number;
  /**
   * Open the session a manual Start created (ob-3i5.56). On by default: the
   * person pressed Start to see the work begin. A scheduler launch never opens.
   */
  readonly openAfterStart: boolean;
  /**
   * Managed worktree policy for a ticket that names none: `off` keeps the ticket
   * directory or agent default, `auto` creates one, `required` refuses a
   * session that would not be isolated.
   */
  readonly worktree: "off" | "auto" | "required";
  /** Base ref for managed worktrees; absent keeps the host default. */
  readonly worktreeBaseRef?: string;
  /** Name prefix for managed worktrees; the ticket id is appended. */
  readonly worktreeName?: string;
}

/**
 * Store watcher switch (ob-nbd.8). On by default: it only makes the existing
 * snapshot cache fresher and keeps the 30 s poll as the safety net.
 */
export interface FactoryWatchConfig {
  readonly enabled: boolean;
}

export interface FactoryDeferralsConfig {
  readonly autoWake: boolean;
  readonly pollIntervalMs: number;
}

export interface FactoryPluginConfig {
  readonly executable: string;
  readonly workspaces: Readonly<Record<string, string>>;
  /** Defaults copied into missing store keys on first open, never a live override. */
  readonly deliveryDefaults: DeliveryPolicy;
  /** Gateway-local delivery reconciler rollout configuration. */
  readonly deliveryReconciler: DeliveryReconcilerConfig;
  /** GitHub logins trusted to produce actionable automated review feedback. */
  readonly deliveryGithub: FactoryDeliveryGithubConfig;
  /** Optional parent for workspaces configured by bare id (ob-tj6.18). */
  readonly store?: {
    readonly defaultRoot?: string;
    readonly discovery?: FactoryDiscoveryConfig;
    /** Managed Dolt server settings for every configured workspace. */
    readonly dolt?: FactoryDoltConfig;
    /** How the plugin reaches the store: CLI (default), HTTP, or HTTP with CLI fallback. */
    readonly transport?: FactoryStoreTransportMode;
    /** Mutation transport: CLI (default, hooks and auto-commit) or HTTP. */
    readonly writeTransport?: FactoryStoreWriteTransportMode;
    /** Per-workspace loopback `bd serve` endpoints, used by http and auto. */
    readonly http?: FactoryStoreHttpConfig;
    /**
     * Ready-set source. `computed` (default) derives it from the list rows;
     * `bd` is the temporary rollout fallback that spawns `bd ready`.
     */
    readonly readiness?: ReadySource;
  };
  readonly watch?: FactoryWatchConfig;
  readonly deferrals: FactoryDeferralsConfig;
  /** Off unless the operator turns it on: it launches sessions by itself. */
  readonly scheduler?: FactorySchedulerConfig;
  readonly pollIntervalMs?: number;
  readonly writes?: FactoryWriteConfig;
  readonly sessions?: FactorySessionsConfig;
  readonly columns?: FactoryColumnsConfig;
  readonly prompts?: FactoryPromptsConfig;
}

export function readFactoryPluginConfig(raw: unknown): {
  config?: FactoryPluginConfig;
  error?: string;
} {
  const record = isRecord(raw) ? raw : {};
  const executableRaw = record.executable;
  if (executableRaw !== undefined && typeof executableRaw !== "string") {
    return { error: "executable must be a string" };
  }
  const executable = executableRaw?.trim() ? executableRaw.trim() : "bd";

  const workspacesRaw = record.workspaces;
  if (workspacesRaw !== undefined && !isRecord(workspacesRaw)) {
    return { error: "workspaces must be an object mapping id to an absolute root" };
  }
  const workspaces: Record<string, string> = {};
  for (const [workspaceId, root] of Object.entries(workspacesRaw ?? {})) {
    if (typeof root !== "string" || !root) {
      return { error: `workspace "${workspaceId}" must have an absolute root` };
    }
    workspaces[workspaceId] = root;
  }

  // Optional convenience for provisioning: bare workspace ids expand under this
  // parent. It never creates a store; bd init remains an operator step (ob-tj6.18).
  const storeRaw = record.store;
  if (storeRaw !== undefined && !isRecord(storeRaw)) {
    return { error: "store must be an object" };
  }
  const defaultRootRaw = isRecord(storeRaw) ? storeRaw.defaultRoot : undefined;
  if (
    defaultRootRaw !== undefined &&
    (typeof defaultRootRaw !== "string" || !/^\//.test(defaultRootRaw.trim()))
  ) {
    return { error: "store.defaultRoot must be an absolute path" };
  }
  const defaultRoot = typeof defaultRootRaw === "string" ? defaultRootRaw.trim() : undefined;
  if (defaultRoot) {
    for (const [workspaceId, root] of Object.entries(workspaces)) {
      if (!/^\//.test(root) && (!/^[a-z0-9][a-z0-9-_]*$/.test(root) || root !== workspaceId)) {
        return {
          error: `workspace "${workspaceId}" must be an absolute root, or its own id to expand under store.defaultRoot`,
        };
      }
    }
  }
  const discovery = readDiscoveryConfig(isRecord(storeRaw) ? storeRaw.discovery : undefined);
  if (discovery.error) return { error: discovery.error };

  const doltRaw = isRecord(storeRaw) ? storeRaw.dolt : undefined;
  const dolt = doltRaw === undefined ? { config: undefined } : readDoltConfig(doltRaw);
  if (dolt.error) return { error: dolt.error };

  const transport = readStoreTransportConfig(storeRaw);
  if (transport.error) return { error: transport.error };

  const readiness = readReadySourceConfig(isRecord(storeRaw) ? storeRaw.readiness : undefined);
  if (readiness.error) return { error: readiness.error };

  const delivery = readDeliveryConfig(record.delivery);
  if (delivery.error) return { error: delivery.error };

  const scheduler = readSchedulerConfig(record.scheduler);
  if (scheduler.error) return { error: scheduler.error };

  const watch = readWatchConfig(record.watch);
  if (watch.error) return { error: watch.error };

  const deferrals = readDeferralsConfig(record.deferrals);
  if (deferrals.error) return { error: deferrals.error };

  const pollIntervalMs = record.pollIntervalMs;
  if (
    pollIntervalMs !== undefined &&
    (typeof pollIntervalMs !== "number" || !Number.isFinite(pollIntervalMs) || pollIntervalMs < 1_000)
  ) {
    return { error: "pollIntervalMs must be a number of at least 1000" };
  }

  const prompts = readPromptsConfig(record.prompts);
  if (prompts.error) return { error: prompts.error };

  const columns = readColumnsConfig(record.columns);
  if (columns.error) return { error: columns.error };

  const sessions = readSessionsConfig(record.sessions);
  if (sessions.error) return { error: sessions.error };

  const writes = readWritesConfig(record.writes, workspaces);
  if (writes.error) return { error: writes.error };

  return {
    config: {
      executable,
      workspaces,
      deliveryDefaults: delivery.config!.defaults,
      deliveryReconciler: delivery.config!.reconciler,
      deliveryGithub: delivery.config!.github,
      ...(typeof pollIntervalMs === "number" ? { pollIntervalMs } : {}),
      ...(defaultRoot ||
      discovery.config ||
      dolt.config ||
      transport.config?.transport ||
      transport.config?.writeTransport ||
      transport.config?.http ||
      readiness.source
        ? {
            store: {
              ...(defaultRoot ? { defaultRoot } : {}),
              ...(discovery.config ? { discovery: discovery.config } : {}),
              ...(dolt.config ? { dolt: dolt.config } : {}),
              ...(transport.config?.transport ? { transport: transport.config.transport } : {}),
              ...(transport.config?.writeTransport
                ? { writeTransport: transport.config.writeTransport }
                : {}),
              ...(transport.config?.http ? { http: transport.config.http } : {}),
              ...(readiness.source ? { readiness: readiness.source } : {}),
            },
          }
        : {}),
      ...(watch.config ? { watch: watch.config } : {}),
      deferrals: deferrals.config!,
      ...(scheduler.config ? { scheduler: scheduler.config } : {}),
      ...(writes.config ? { writes: writes.config } : {}),
      ...(sessions.config ? { sessions: sessions.config } : {}),
      ...(columns.config ? { columns: columns.config } : {}),
      ...(prompts.config ? { prompts: prompts.config } : {}),
    },
  };
}


function readDiscoveryConfig(raw: unknown): {
  config?: FactoryDiscoveryConfig;
  error?: string;
} {
  if (raw === undefined) return {};
  if (!isRecord(raw)) return { error: "store.discovery must be an object" };
  const enabled = raw.enabled ?? DISCOVERY_DEFAULTS.enabled;
  if (typeof enabled !== "boolean") return { error: "store.discovery.enabled must be a boolean" };
  const mode = raw.mode ?? DISCOVERY_DEFAULTS.mode;
  if (mode !== "direct" && mode !== "recursive") {
    return { error: 'store.discovery.mode must be "direct" or "recursive"' };
  }
  const maxDepth = raw.maxDepth ?? DISCOVERY_DEFAULTS.maxDepth;
  const maxDirectories = raw.maxDirectories ?? DISCOVERY_DEFAULTS.maxDirectories;
  const timeoutMs = raw.timeoutMs ?? DISCOVERY_DEFAULTS.timeoutMs;
  if (!wholeNumber(maxDepth, 0, DISCOVERY_LIMITS.maxDepth)) {
    return { error: `store.discovery.maxDepth must be a whole number between 0 and ${DISCOVERY_LIMITS.maxDepth}` };
  }
  if (!wholeNumber(maxDirectories, 1, DISCOVERY_LIMITS.maxDirectories)) {
    return { error: `store.discovery.maxDirectories must be a whole number between 1 and ${DISCOVERY_LIMITS.maxDirectories}` };
  }
  if (!wholeNumber(timeoutMs, 1, DISCOVERY_LIMITS.timeoutMs)) {
    return { error: `store.discovery.timeoutMs must be a whole number between 1 and ${DISCOVERY_LIMITS.timeoutMs}` };
  }
  const ignoreRaw = raw.ignore ?? DISCOVERY_DEFAULTS.ignore;
  if (!Array.isArray(ignoreRaw) || ignoreRaw.length > 128) {
    return { error: "store.discovery.ignore must be an array of at most 128 names" };
  }
  const ignore: string[] = [];
  for (const value of ignoreRaw) {
    if (
      typeof value !== "string" ||
      !value.trim() ||
      value.includes("/") ||
      value.includes("\\") ||
      value === "." ||
      value === ".."
    ) {
      return { error: "store.discovery.ignore entries must be non-empty directory names" };
    }
    ignore.push(value.trim());
  }
  return { config: { enabled, mode, maxDepth, maxDirectories, timeoutMs, ignore } };
}

export type DeliveryReconcilerMode = "off" | "observe" | "apply";
export interface DeliveryReconcilerConfig {
  readonly mode: DeliveryReconcilerMode;
  readonly maxTransitionsPerPass: number;
}
export const DEFAULT_DELIVERY_RECONCILER_CONFIG: DeliveryReconcilerConfig = { mode: "off", maxTransitionsPerPass: 3 };

function readDeliveryConfig(raw: unknown): {
  config?: { defaults: DeliveryPolicy; reconciler: DeliveryReconcilerConfig; github: FactoryDeliveryGithubConfig };
  error?: string;
} {
  if (raw === undefined) return { config: {
    defaults: structuredClone(DEFAULT_DELIVERY_POLICY_DEFAULTS),
    reconciler: { ...DEFAULT_DELIVERY_RECONCILER_CONFIG }, github: { botAllowlist: [], maxCallsPerPass: 10, delegatedPollIntervalMinutes: 15 },
  } };
  if (!isRecord(raw)) return { error: "delivery must be an object" };
  for (const key of Object.keys(raw)) {
    if (key !== "defaults" && key !== "reconciler" && key !== "github") {
      return { error: `delivery.${key} is not supported` };
    }
  }
  const github = readDeliveryGithubConfig(raw.github);
  if (github.error) return { error: github.error };
  const reconcilerInput = raw.reconciler;
  if (reconcilerInput !== undefined && !isRecord(reconcilerInput)) return { error: "delivery.reconciler must be an object" };
  if (isRecord(reconcilerInput)) for (const key of Object.keys(reconcilerInput)) {
    if (key !== "mode" && key !== "maxTransitionsPerPass") return { error: `delivery.reconciler.${key} is not supported` };
  }
  const mode = isRecord(reconcilerInput)
    ? reconcilerInput.mode ?? DEFAULT_DELIVERY_RECONCILER_CONFIG.mode
    : DEFAULT_DELIVERY_RECONCILER_CONFIG.mode;
  if (mode !== "off" && mode !== "observe" && mode !== "apply") {
    return { error: "delivery.reconciler.mode must be off, observe or apply" };
  }
  const maxTransitionsPerPass = isRecord(reconcilerInput)
    ? reconcilerInput.maxTransitionsPerPass ??
      DEFAULT_DELIVERY_RECONCILER_CONFIG.maxTransitionsPerPass
    : DEFAULT_DELIVERY_RECONCILER_CONFIG.maxTransitionsPerPass;
  if (!wholeNumber(maxTransitionsPerPass, 1, 20)) return {
    error: "delivery.reconciler.maxTransitionsPerPass must be an integer from 1 to 20",
  };
  const reconciler = { mode, maxTransitionsPerPass } satisfies DeliveryReconcilerConfig;

  const input = raw.defaults;
  if (input === undefined) {
    return { config: {
      defaults: structuredClone(DEFAULT_DELIVERY_POLICY_DEFAULTS), reconciler, github: github.config!,
    } };
  }
  if (!isRecord(input)) return { error: "delivery.defaults must be an object" };
  const allowed = new Set(["integrationMode", "targetBranch", "review", "cleanup", "integration", "pullRequest"]);
  for (const key of Object.keys(input)) {
    if (!allowed.has(key)) return { error: `delivery.defaults.${key} is not supported` };
  }
  const nested = (key: "review" | "cleanup" | "integration" | "pullRequest", allowedKeys: readonly string[]) => {
    const value = input[key];
    if (value !== undefined && !isRecord(value)) return { error: `delivery.defaults.${key} must be an object` } as const;
    if (isRecord(value)) {
      for (const child of Object.keys(value)) {
        if (!allowedKeys.includes(child)) {
          return { error: `delivery.defaults.${key}.${child} is not supported` } as const;
        }
      }
    }
    return { value: (isRecord(value) ? value : {}) } as const;
  };
  const review = nested("review", ["required", "reviewer", "independent", "maxRounds"]);
  if (review.error) return review;
  const cleanup = nested("cleanup", ["afterIntegration"]);
  if (cleanup.error) return cleanup;
  const integration = nested("integration", ["execution", "trigger", "handoff"]);
  if (integration.error) return integration;
  const pullRequest = nested("pullRequest", ["merge", "method"]);
  if (pullRequest.error) return pullRequest;
  const base = DEFAULT_DELIVERY_POLICY_DEFAULTS;
  const candidate: DeliveryPolicy = {
    schemaVersion: 2,
    integrationMode: (input.integrationMode ?? base.integrationMode) as DeliveryPolicy["integrationMode"],
    targetBranch: (input.targetBranch ?? base.targetBranch) as string,
    review: {
      required: (review.value.required ?? base.review.required) as boolean,
      reviewer: (review.value.reviewer ?? base.review.reviewer) as DeliveryPolicy["review"]["reviewer"],
      independent: (review.value.independent ?? base.review.independent) as boolean,
      maxRounds: (review.value.maxRounds ?? base.review.maxRounds) as number,
    },
    cleanup: {
      afterIntegration: (cleanup.value.afterIntegration ?? base.cleanup.afterIntegration) as DeliveryPolicy["cleanup"]["afterIntegration"],
    },
    integration: {
      execution: (integration.value.execution ?? base.integration.execution) as DeliveryPolicy["integration"]["execution"],
      trigger: (integration.value.trigger ?? base.integration.trigger) as DeliveryPolicy["integration"]["trigger"],
      handoff: (integration.value.handoff ?? base.integration.handoff) as DeliveryPolicy["integration"]["handoff"],
    },
    pullRequest: {
      merge: (pullRequest.value.merge ?? base.pullRequest.merge) as DeliveryPolicy["pullRequest"]["merge"],
      method: (pullRequest.value.method ?? base.pullRequest.method) as DeliveryPolicy["pullRequest"]["method"],
    },
  };
  const diagnostics = validateDeliveryPolicy(candidate);
  if (diagnostics.length) {
    return { error: `Invalid delivery.defaults: ${diagnostics.map((entry) => entry.message).join("; ")}` };
  }
  return { config: { defaults: candidate, reconciler, github: github.config! } };
}

function wholeNumber(value: unknown, minimum: number, maximum: number): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= minimum && value <= maximum;
}

/**
 * The two nudge thresholds a board may override, validated by the same rules
 * as the plugin config. Enable, cooldown and the attempt cap stay global.
 */
export function readNudgeTimingConfig(raw: unknown): {
  config?: NudgeTimingOverrides;
  error?: string;
} {
  if (!isRecord(raw)) return { error: "scheduler.nudge must be an object" };
  const result: { idleMinutes?: number; inProgressMinutes?: number } = {};
  for (const key of ["idleMinutes", "inProgressMinutes"] as const) {
    const value = raw[key];
    if (value === undefined) continue;
    if (!wholeNumber(value, 0, 525_600)) {
      return {
        error: `scheduler.nudge.${key} must be a whole number between 0 and 525600`,
      };
    }
    result[key] = value;
  }
  return { config: result };
}

export function readPromptsConfig(raw: unknown): {
  config?: FactoryPromptsConfig;
  error?: string;
} {
  if (raw === undefined) raw = {};
  if (!isRecord(raw)) return { error: "prompts must be an object" };
  const result: {
    startWork?: string;
    unblock?: string;
    resumeWork?: string;
    discuss?: string;
    deliveryNudge?: string;
    wakeUp?: string; verification?: string;
    actions?: FactoryPromptAction[];
  } = {};
  const promptPlaceholders = {
    startWork: START_PLACEHOLDERS,
    unblock: UNBLOCK_PLACEHOLDERS,
    resumeWork: RESUME_PLACEHOLDERS,
    discuss: DISCUSS_PLACEHOLDERS,
    deliveryNudge: DELIVERY_NUDGE_PLACEHOLDERS,
    wakeUp: WAKE_UP_PLACEHOLDERS, verification: VERIFICATION_PLACEHOLDERS,
  } as const;
  for (const key of PROMPT_TEMPLATE_KEYS) {
    const value = raw[key];
    if (value === undefined) continue;
    if (typeof value !== "string" || !value.trim() || value.length > 4000) {
      return { error: `prompts.${key} must be 1 to 4000 characters` };
    }
    try {
      assertTemplatePlaceholders(value, promptPlaceholders[key]);
      assertPromptEnvelopeSlots(key, value);
    } catch (error) {
      if (error instanceof TemplateError || error instanceof TypeError) return { error: `prompts.${key}: ${error.message}` };
      throw error;
    }
    result[key] = value;
  }

  const actions = raw.actions === undefined ? defaultPromptActions : raw.actions;
  if (actions !== undefined) {
    if (!Array.isArray(actions)) return { error: "prompts.actions must be an array" };
    if (actions.length > 20) return { error: "prompts.actions holds at most 20 entries" };
    const seen = new Set<string>();
    const parsed: FactoryPromptAction[] = [];
    for (const [index, entry] of actions.entries()) {
      if (!isRecord(entry)) return { error: `prompts.actions[${index}] must be an object` };
      const title = entry.title;
      if (typeof title !== "string" || !title.trim() || title.length > 40) {
        return { error: `prompts.actions[${index}].title must be 1 to 40 characters` };
      }
      if (seen.has(title.trim())) {
        return { error: `prompts.actions has a duplicate title: ${title.trim()}` };
      }
      seen.add(title.trim());
      const text = entry.text;
      if (typeof text !== "string" || !text.trim() || text.length > 4000) {
        return { error: `prompts.actions[${index}].text must be 1 to 4000 characters` };
      }
      try {
        assertTemplatePlaceholders(text, START_PLACEHOLDERS);
      } catch (error) {
        if (error instanceof TemplateError) {
          return { error: `prompts.actions[${index}].text: ${error.message}` };
        }
        throw error;
      }
      const icon = entry.icon;
      if (icon !== undefined && (typeof icon !== "string" || !icon.trim() || icon.length > 40)) {
        return { error: `prompts.actions[${index}].icon must be 1 to 40 characters` };
      }
      const confirm = entry.confirm;
      if (confirm !== undefined && typeof confirm !== "boolean") {
        return { error: `prompts.actions[${index}].confirm must be a boolean` };
      }
      parsed.push({
        title: title.trim(),
        text,
        confirm: confirm === true,
        ...(typeof icon === "string" && icon.trim() ? { icon: icon.trim() } : {}),
      });
    }
    result.actions = parsed;
  }
  return { config: result };
}

function readColumnsConfig(raw: unknown): {
  config?: FactoryColumnsConfig;
  error?: string;
} {
  if (raw === undefined) {
    return { config: { hidePinnedAndHookedWhenEmpty: true, autoCollapseEmpty: false } };
  }
  if (!isRecord(raw)) return { error: "columns must be an object" };
  const hide = raw.hidePinnedAndHookedWhenEmpty;
  if (hide !== undefined && typeof hide !== "boolean") {
    return { error: "columns.hidePinnedAndHookedWhenEmpty must be a boolean" };
  }
  const collapse = raw.autoCollapseEmpty;
  if (collapse !== undefined && typeof collapse !== "boolean") {
    return { error: "columns.autoCollapseEmpty must be a boolean" };
  }
  return {
    config: {
      hidePinnedAndHookedWhenEmpty: hide !== false,
      // Off by default: folding columns changes the board's shape.
      autoCollapseEmpty: collapse === true,
    },
  };
}

/** On unless explicitly disabled: the watcher only shortens stale views. */
function readWatchConfig(raw: unknown): {
  config?: FactoryWatchConfig;
  error?: string;
} {
  if (raw === undefined) return { config: { enabled: true } };
  if (!isRecord(raw)) return { error: "watch must be an object" };
  const enabled = raw.enabled;
  if (enabled !== undefined && typeof enabled !== "boolean") {
    return { error: "watch.enabled must be a boolean" };
  }
  return { config: { enabled: enabled !== false } };
}

export function readDeferralsConfig(raw: unknown): {
  config?: FactoryDeferralsConfig;
  error?: string;
} {
  if (raw === undefined) {
    return { config: { autoWake: true, pollIntervalMs: DEFAULT_DEFER_WAKE_INTERVAL_MS } };
  }
  if (!isRecord(raw)) return { error: "deferrals must be an object" };
  const autoWake = raw.autoWake;
  if (autoWake !== undefined && typeof autoWake !== "boolean") {
    return { error: "deferrals.autoWake must be a boolean" };
  }
  const pollIntervalMs = raw.pollIntervalMs ?? DEFAULT_DEFER_WAKE_INTERVAL_MS;
  if (
    typeof pollIntervalMs !== "number" ||
    !Number.isFinite(pollIntervalMs) ||
    pollIntervalMs < MIN_DEFER_WAKE_INTERVAL_MS
  ) {
    return {
      error: `deferrals.pollIntervalMs must be a number of at least ${MIN_DEFER_WAKE_INTERVAL_MS}`,
    };
  }
  return {
    config: {
      autoWake: autoWake !== false,
      pollIntervalMs: Math.floor(pollIntervalMs),
    },
  };
}

/** Read the live switch when the host exposes it; reload remains the fallback. */
export function readLiveAutoWake(
  runtime: {
    readonly config?: {
      current?: () => {
        readonly plugins?: {
          readonly entries?: Readonly<
            Record<string, { readonly config?: unknown } | undefined>
          >;
        };
      };
    };
  } | undefined,
  loaded: FactoryDeferralsConfig,
): boolean {
  let raw: unknown;
  try {
    raw = runtime?.config?.current?.()?.plugins?.entries?.factory?.config;
  } catch {
    raw = undefined;
  }
  const value = isRecord(raw) && isRecord(raw.deferrals) ? raw.deferrals.autoWake : undefined;
  return typeof value === "boolean" ? value : loaded.autoWake;
}

export function readSessionsConfig(raw: unknown): {
  config?: FactorySessionsConfig;
  error?: string;
} {
  if (raw === undefined) return {};
  if (!isRecord(raw)) return { error: "sessions must be an object" };
  const groupRaw = raw.group;
  if (groupRaw !== undefined && typeof groupRaw !== "string") {
    return { error: "sessions.group must be a string" };
  }
  const group = typeof groupRaw === "string" ? groupRaw.trim() : "";
  if (group.length > 40) {
    return { error: "sessions.group must be at most 40 characters" };
  }
  if (/[\u0000-\u001f\u007f]/.test(group)) {
    return { error: "sessions.group must not contain control characters" };
  }
  const wakeUpEnabled = raw.wakeUpEnabled;
  if (wakeUpEnabled !== undefined && typeof wakeUpEnabled !== "boolean") {
    return { error: "sessions.wakeUpEnabled must be a boolean" };
  }
  const archiveOnDeparture = raw.archiveOnDeparture;
  if (archiveOnDeparture !== undefined && typeof archiveOnDeparture !== "boolean") {
    return { error: "sessions.archiveOnDeparture must be a boolean" };
  }
  const archiveOnDepartureIdleMs = raw.archiveOnDepartureIdleMs;
  if (archiveOnDepartureIdleMs !== undefined) {
    if (
      typeof archiveOnDepartureIdleMs !== "number" ||
      !Number.isInteger(archiveOnDepartureIdleMs) ||
      archiveOnDepartureIdleMs < 0 ||
      archiveOnDepartureIdleMs > MAX_ARCHIVE_IDLE_MS
    ) {
      return {
        error: `sessions.archiveOnDepartureIdleMs must be a whole number of milliseconds between 0 and ${MAX_ARCHIVE_IDLE_MS}`,
      };
    }
  }
  const openAfterStart = raw.openAfterStart;
  if (openAfterStart !== undefined && typeof openAfterStart !== "boolean") {
    return { error: "sessions.openAfterStart must be a boolean" };
  }
  const worktree = raw.worktree;
  if (worktree !== undefined && worktree !== "off" && worktree !== "auto" && worktree !== "required") {
    return { error: 'sessions.worktree must be "off", "auto" or "required"' };
  }
  const worktreeBaseRef = raw.worktreeBaseRef;
  if (worktreeBaseRef !== undefined) {
    if (typeof worktreeBaseRef !== "string" || !worktreeBaseRef.trim()) {
      return { error: "sessions.worktreeBaseRef must be a nonempty string" };
    }
    if (worktreeBaseRef.length > 255 || /\s/.test(worktreeBaseRef.trim())) {
      return { error: "sessions.worktreeBaseRef must be a ref without whitespace" };
    }
  }
  const worktreeName = raw.worktreeName;
  if (worktreeName !== undefined) {
    if (
      typeof worktreeName !== "string" ||
      !/^[a-z0-9][a-z0-9-]{0,40}$/.test(worktreeName)
    ) {
      return { error: "sessions.worktreeName must be a lowercase prefix of up to 41 characters" };
    }
  }
  return {
    config: {
      group,
      // On by default, as the operator asked: the nudge ships enabled.
      wakeUpEnabled: wakeUpEnabled !== false,
      // On by default; a disabled switch still frees the slot, never archives.
      archiveOnDeparture: archiveOnDeparture !== false,
      archiveOnDepartureIdleMs: archiveOnDepartureIdleMs ?? DEFAULT_ARCHIVE_IDLE_MS,
      // On by default: a manual Start hands the view to the session it created.
      openAfterStart: openAfterStart !== false,
      // Off by default: creating checkouts is an operator decision.
      worktree: worktree === "auto" || worktree === "required" ? worktree : "off",
      ...(typeof worktreeBaseRef === "string" ? { worktreeBaseRef: worktreeBaseRef.trim() } : {}),
      ...(typeof worktreeName === "string" ? { worktreeName } : {}),
    },
  };
}

function readWritesConfig(
  raw: unknown,
  workspaces: Readonly<Record<string, string>>,
): { config?: FactoryWriteConfig; error?: string } {
  if (raw === undefined) return {};
  if (!isRecord(raw)) return { error: "writes must be an object" };
  const enabled = raw.enabled;
  if (enabled !== undefined && typeof enabled !== "boolean") {
    return { error: "writes.enabled must be a boolean" };
  }
  const allowDelete = raw.allowDelete;
  if (allowDelete !== undefined && typeof allowDelete !== "boolean") {
    return { error: "writes.allowDelete must be a boolean" };
  }
  if (raw.repairAssignees !== undefined && typeof raw.repairAssignees !== "boolean") {
    return { error: "writes.repairAssignees must be a boolean" };
  }
  const outboxFile = raw.outboxFile;
  if (outboxFile !== undefined) {
    if (typeof outboxFile !== "string" || !outboxFile.trim()) {
      return { error: "writes.outboxFile must be a nonempty path" };
    }
    if (!isAbsolute(outboxFile.trim())) {
      return { error: "writes.outboxFile must be absolute" };
    }
    if (outboxFile.length > 4096) {
      return { error: "writes.outboxFile is too long" };
    }
  }
  const list = raw.workspaces;
  if (list !== undefined && !Array.isArray(list)) {
    return { error: "writes.workspaces must be an array of workspace ids" };
  }
  const targets: string[] = [];
  for (const entry of list ?? []) {
    if (typeof entry !== "string" || !entry) {
      return { error: "writes.workspaces entries must be nonempty strings" };
    }
    if (entry !== "*" && !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(entry)) {
      return { error: `writes.workspaces contains an invalid workspace id "${entry}"` };
    }
    targets.push(entry);
  }
  return {
    config: {
      enabled: enabled === true,
      allowDelete: allowDelete === true,
      ...(raw.repairAssignees === true ? { repairAssignees: true } : {}),
      workspaces: targets,
      ...(typeof outboxFile === "string" ? { outboxFile: outboxFile.trim() } : {}),
    },
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export interface FactorySchedulerConfig {
  readonly enabled: boolean;
  readonly capacity: number;
  readonly pollIntervalMs: number;
  readonly workspaces: readonly string[];
  readonly agentId?: string;
  readonly dispatchInterval?: string;
  readonly noCheckout?: { readonly maxConcurrent: number };
  readonly nudge?: NudgePolicyConfig;
  readonly recovery: { readonly autoBlockOnExhaustion: boolean };
}

export function readSchedulerConfig(raw: unknown): { config?: FactorySchedulerConfig; error?: string } {
  if (raw === undefined) return {};
  if (!isRecord(raw)) return { error: "scheduler must be an object" };
  const enabled = raw.enabled === true;
  const capacityRaw = raw.capacity ?? 2;
  if (
    typeof capacityRaw !== "number" ||
    !Number.isFinite(capacityRaw) ||
    capacityRaw < 0 ||
    capacityRaw > 32
  ) {
    return { error: "scheduler.capacity must be a number between 0 and 32" };
  }
  const pollRaw = raw.pollIntervalMs ?? 30_000;
  if (typeof pollRaw !== "number" || !Number.isFinite(pollRaw) || pollRaw < 5_000) {
    return { error: "scheduler.pollIntervalMs must be at least 5000" };
  }
  const workspacesRaw = raw.workspaces;
  if (workspacesRaw !== undefined && !Array.isArray(workspacesRaw)) {
    return { error: "scheduler.workspaces must be an array of discovered workspace ids" };
  }
  const workspaces: string[] = [];
  for (const workspaceId of workspacesRaw ?? []) {
    if (typeof workspaceId !== "string" || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(workspaceId)) {
      return { error: "scheduler.workspaces entries must be valid workspace ids" };
    }
    workspaces.push(workspaceId);
  }
  const agentId = raw.agentId;
  if (agentId !== undefined && (typeof agentId !== "string" || !agentId.trim())) {
    return { error: "scheduler.agentId must be a non-empty string" };
  }
  const dispatchInterval = raw.dispatchInterval;
  if (
    dispatchInterval !== undefined &&
    (typeof dispatchInterval !== "string" || !/^[1-9][0-9]*(ms|s|m|h)$/.test(dispatchInterval))
  ) {
    return { error: "scheduler.dispatchInterval must use ms, s, m or h" };
  }
  const nudgeRaw = raw.nudge;
  let nudge: NudgePolicyConfig | undefined;
  if (nudgeRaw !== undefined) {
    if (!isRecord(nudgeRaw)) return { error: "scheduler.nudge must be an object" };
    const allowed = new Set(["enabled", "idleMinutes", "inProgressMinutes", "maxPerTicket", "cooldownMinutes"]);
    for (const key of Object.keys(nudgeRaw)) {
      if (!allowed.has(key)) return { error: `scheduler.nudge.${key} is not supported` };
    }
    if (nudgeRaw.enabled !== undefined && typeof nudgeRaw.enabled !== "boolean") {
      return { error: "scheduler.nudge.enabled must be a boolean" };
    }
    const timing = readNudgeTimingConfig(nudgeRaw);
    if (timing.error) return { error: timing.error };
    const idle = { value: timing.config?.idleMinutes ?? DEFAULT_NUDGE_POLICY.idleMinutes };
    const inProgress = {
      value: timing.config?.inProgressMinutes ?? DEFAULT_NUDGE_POLICY.inProgressMinutes,
    };
    const cooldownRaw = nudgeRaw.cooldownMinutes ?? DEFAULT_NUDGE_POLICY.cooldownMinutes;
    if (!wholeNumber(cooldownRaw, 0, 525_600)) {
      return {
        error: "scheduler.nudge.cooldownMinutes must be a whole number between 0 and 525600",
      };
    }
    const cooldown = { value: cooldownRaw };
    const maxPerTicket = nudgeRaw.maxPerTicket ?? DEFAULT_NUDGE_POLICY.maxPerTicket;
    if (!wholeNumber(maxPerTicket, 1, 1_000)) {
      return { error: "scheduler.nudge.maxPerTicket must be a whole number between 1 and 1000" };
    }
    nudge = {
      enabled: nudgeRaw.enabled !== false,
      idleMinutes: idle.value,
      inProgressMinutes: inProgress.value,
      maxPerTicket,
      cooldownMinutes: cooldown.value,
    };
  }
  const recoveryRaw = raw.recovery;
  if (recoveryRaw !== undefined) {
    if (!isRecord(recoveryRaw)) return { error: "scheduler.recovery must be an object" };
    const allowed = new Set(["autoBlockOnExhaustion"]);
    for (const key of Object.keys(recoveryRaw)) {
      if (!allowed.has(key)) return { error: `scheduler.recovery.${key} is not supported` };
    }
    if (recoveryRaw.autoBlockOnExhaustion !== undefined &&
        typeof recoveryRaw.autoBlockOnExhaustion !== "boolean") {
      return { error: "scheduler.recovery.autoBlockOnExhaustion must be a boolean" };
    }
  }
  const noCheckout = readNoCheckoutConfig(raw.noCheckout);
  if (noCheckout.error) return { error: noCheckout.error };
  return { config: {
      enabled,
      capacity: Math.floor(capacityRaw),
      pollIntervalMs: Math.floor(pollRaw),
      workspaces,
      noCheckout: noCheckout.config!,
      recovery: {
        autoBlockOnExhaustion: !isRecord(recoveryRaw) || recoveryRaw.autoBlockOnExhaustion !== false,
      },
      ...(typeof agentId === "string" ? { agentId: agentId.trim() } : {}),
      ...(typeof dispatchInterval === "string" ? { dispatchInterval } : {}),
      ...(nudge ? { nudge } : {}),
  } };
}
