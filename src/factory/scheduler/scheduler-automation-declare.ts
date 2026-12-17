import { resolve } from "node:path";
import { extractErrorCode } from "openclaw/plugin-sdk/error-runtime";

export const FACTORY_SCHEDULER_AUTOMATION_KEY = "factory:scheduler";
const AUTOMATION_NAME = "Factory automatic scheduler";
const AUTOMATION_DESCRIPTION = "Dispatches ready Factory tickets while the scheduler is playing.";
const DEFAULT_DISPATCH_INTERVAL = "1m";
// Two attempts plus one short wait stay below Code Mode's 30 s outer limit,
// while allowing longer than the CLI's 10 s default for a busy Gateway.
const STATUS_TIMEOUT_MS = 12_000;
const AUTOMATION_STALE_EVAL_MS = 5 * 60_000;

export interface FactorySchedulerAutomationOptions {
  readonly enabled: boolean;
  /** Remove the managed declaration only for an explicit scheduler.enabled=false. */
  readonly removeManaged?: boolean;
  readonly agentId?: string;
  readonly dispatchInterval?: string;
  readonly workspaceIds: readonly string[];
  readonly pluginRoot: string;
  readonly group?: string;
  readonly archiveIdleMs: number;
  readonly archiveOnDeparture: boolean;
  /** Only an explicit operator Repair may re-enable an operator-paused job. */
  readonly repair?: boolean;
}

export type SchedulerAutomationState =
  | "declared"
  | "missing"
  | "paused-by-operator"
  | "owner-required"
  | "unavailable"
  | "duplicate"
  | "error";

export interface SchedulerAutomationStatus {
  readonly state: SchedulerAutomationState;
  readonly id?: string;
  readonly enabled?: boolean;
  readonly health?: "healthy" | "disabled" | "unhealthy" | "unknown";
  readonly healthReason?: "auto-disabled" | "run-failed" | "stalled" | "inconsistent" | "unreadable" | "service-unavailable";
  readonly reason?: string;
  readonly lastAction?: "declared" | "updated" | "restarted" | "unchanged" | "removed" | "none";
  readonly changedFields?: readonly string[];
  readonly at?: string;
  /** Result of the service-owned bounded recovery attempt, when one applies. */
  readonly repair?: {
    readonly state: "attempted" | "recovered" | "failed";
    readonly attempts: number;
    readonly attemptedAt?: string;
    readonly reason?: string;
  };
}

export interface FactorySchedulerCronJob {
  readonly id: string;
  readonly declarationKey?: string;
  readonly name?: string;
  readonly description?: string;
  readonly agentId?: string;
  readonly sessionKey?: string;
  readonly owner?: { readonly agentId?: string; readonly sessionKey?: string };
  readonly enabled?: boolean;
  readonly schedule?: {
    readonly kind?: string;
    readonly everyMs?: number;
    readonly anchorMs?: number;
    readonly expr?: string;
    readonly tz?: string;
  };
  readonly sessionTarget?: string;
  readonly wakeMode?: string;
  readonly trigger?: { readonly script?: string };
  readonly payload?: {
    readonly kind?: string;
    readonly argv?: readonly string[];
    readonly timeoutSeconds?: number;
  };
  readonly delivery?: { readonly mode?: string };
  readonly state?: {
    readonly autoDisabled?: unknown;
    readonly consecutiveErrors?: number;
    readonly lastTriggerEvalAtMs?: number;
    readonly triggerState?: { readonly at?: number };
    readonly runningAtMs?: number;
  };
  readonly lastRunStatus?: string;
  readonly lastRunAtMs?: number;
  readonly updatedAtMs?: number;
}

export interface FactorySchedulerCronCreate {
  readonly declarationKey: string;
  readonly name: string;
  readonly description: string;
  readonly agentId: string;
  readonly enabled: boolean;
  readonly schedule: { readonly kind: "every"; readonly everyMs: number };
  readonly sessionTarget: "isolated";
  readonly wakeMode: "now";
  readonly trigger: { readonly script: string };
  readonly payload: {
    readonly kind: "command";
    readonly argv: readonly string[];
    readonly timeoutSeconds: number;
  };
  readonly delivery: { readonly mode: "none" };
}

export interface FactorySchedulerCronPatch {
  name?: string;
  description?: string;
  agentId?: string;
  enabled?: boolean;
  schedule?: FactorySchedulerCronCreate["schedule"];
  sessionTarget?: FactorySchedulerCronCreate["sessionTarget"];
  wakeMode?: FactorySchedulerCronCreate["wakeMode"];
  trigger?: FactorySchedulerCronCreate["trigger"];
  payload?: FactorySchedulerCronCreate["payload"];
  delivery?: FactorySchedulerCronCreate["delivery"];
}

export interface FactorySchedulerCronService {
  list(options?: { readonly includeDisabled?: boolean }): Promise<FactorySchedulerCronJob[]>;
  add(input: FactorySchedulerCronCreate): Promise<unknown>;
  update(id: string, patch: FactorySchedulerCronPatch): Promise<unknown>;
  remove(id: string): Promise<{ readonly removed?: boolean } | unknown>;
}

export interface FactorySchedulerAutomationReconcileResult {
  readonly action: "declared" | "updated" | "unchanged" | "removed" | "disabled" | "restarted";
  readonly automation: SchedulerAutomationStatus;
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function automationHealth(
  job: FactorySchedulerCronJob,
  nowMs = Date.now(),
): Pick<SchedulerAutomationStatus, "health" | "healthReason" | "reason"> {
  if (job.enabled === false) return { health: "disabled" };
  const state = job.state ?? {};
  if (state.autoDisabled !== undefined) {
    return {
      health: "unhealthy",
      healthReason: "auto-disabled",
      reason: "the automation was automatically disabled",
    };
  }
  const consecutiveErrors = state.consecutiveErrors;
  const lastEvalAt = state.lastTriggerEvalAtMs ?? state.triggerState?.at;
  const lastRunAt = job.lastRunAtMs;
  if ((consecutiveErrors !== undefined && (!Number.isFinite(consecutiveErrors) || consecutiveErrors < 0)) ||
      (lastEvalAt !== undefined && (!Number.isFinite(lastEvalAt) || lastEvalAt < 0)) ||
      (lastRunAt !== undefined && (!Number.isFinite(lastRunAt) || lastRunAt < 0)) ||
      (state.runningAtMs !== undefined && (!Number.isFinite(state.runningAtMs) || state.runningAtMs < 0))) {
    return {
      health: "unknown",
      healthReason: "unreadable",
      reason: "the automation timing state was not readable",
    };
  }
  // A running retry supersedes retained outcome fields from the previous run;
  // the next completed run will restore an authoritative healthy/unhealthy
  // observation. Malformed timing and operator disablement still win above.
  if (state.runningAtMs !== undefined) return { health: "healthy" };
  if ((consecutiveErrors ?? 0) > 0) {
    return {
      health: "unhealthy",
      healthReason: "run-failed",
      reason: "the latest scheduler automation run failed",
    };
  }
  if (job.lastRunStatus === "error" && !(lastEvalAt !== undefined && lastRunAt !== undefined && lastEvalAt > lastRunAt)) {
    return {
      health: "unhealthy",
      healthReason: "run-failed",
      reason: "the latest scheduler automation run failed",
    };
  }
  if (job.lastRunStatus !== undefined &&
      job.lastRunStatus !== "error" && job.lastRunStatus !== "ok" && job.lastRunStatus !== "skipped") {
    return {
      health: "unknown",
      healthReason: "unreadable",
      reason: "the latest automation run state was not readable",
    };
  }
  if (lastEvalAt === undefined) {
    return {
      health: "unknown",
      healthReason: "unreadable",
      reason: "the automation has not reported a trigger evaluation",
    };
  }
  const interval = job.schedule?.everyMs;
  const staleAfter = Math.max(
    AUTOMATION_STALE_EVAL_MS,
    typeof interval === "number" && Number.isFinite(interval) ? interval * 5 : 0,
  );
  if (nowMs - lastEvalAt > staleAfter) {
    return {
      health: "unhealthy",
      healthReason: "stalled",
      reason: "the scheduler automation trigger has stalled",
    };
  }
  return { health: "healthy" };
}

export function parseDispatchInterval(value: string | undefined): number {
  const raw = value?.trim() || DEFAULT_DISPATCH_INTERVAL;
  const match = /^([1-9][0-9]*)(ms|s|m|h)$/.exec(raw);
  if (!match) throw new Error("scheduler.dispatchInterval must use ms, s, m or h");
  const amount = Number(match[1]);
  const multiplier = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000 }[match[2]!];
  const result = amount * multiplier!;
  if (!Number.isSafeInteger(result) || result < 1_000) {
    throw new Error("scheduler.dispatchInterval must be at least 1000ms");
  }
  return result;
}

/** Argv of one dispatch run; the process delivers its own prompts. */
export function buildSchedulerDispatchArgv(
  options: Pick<FactorySchedulerAutomationOptions, "pluginRoot" | "group" | "archiveIdleMs" | "archiveOnDeparture">,
  workspaceId: string,
): string[] {
  const args = [
    process.execPath,
    resolve(options.pluginRoot, "dist", "scheduler", "dispatch.mjs"),
    "--workspace",
    workspaceId,
  ];
  if (options.group) args.push("--group", options.group);
  if (!options.archiveOnDeparture) args.push("--no-archive-on-departure");
  args.push("--archive-idle-ms", String(options.archiveIdleMs));
  return args;
}

/** One workspace runs directly; several run in sequence through one shell. */
export function buildSchedulerCommandArgv(
  options: Pick<FactorySchedulerAutomationOptions, "workspaceIds" | "pluginRoot" | "group" | "archiveIdleMs" | "archiveOnDeparture">,
): string[] {
  const workspaceIds = [...new Set(options.workspaceIds)].filter(Boolean);
  if (workspaceIds.length === 1) return buildSchedulerDispatchArgv(options, workspaceIds[0]!);
  const shellQuote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;
  return [
    "sh",
    "-c",
    [
      "dispatch_status=0",
      ...workspaceIds.map((id) =>
        buildSchedulerDispatchArgv(options, id).map(shellQuote).join(" ") + " || dispatch_status=$?",
      ),
      'exit "$dispatch_status"',
    ].join("; "),
  ];
}

export function buildSchedulerTriggerScript(options: FactorySchedulerAutomationOptions): string {
  const workspaceIds = [...new Set(options.workspaceIds)].filter(Boolean);
  return [
    "// Managed by the Factory plugin. Read-only scheduler gate.",
    `const workspaces = ${JSON.stringify(workspaceIds)};`,
    "const stateProbe = await exec({",
    "  command: \"node -e 'const fs=require(\\\"node:fs\\\");const p=(process.env.OPENCLAW_STATE_DIR||process.env.HOME+\\\"/.openclaw\\\")+\\\"/factory-scheduler-automation.json\\\";try{const s=JSON.parse(fs.readFileSync(p,\\\"utf8\\\"));process.stdout.write(Array.isArray(s.pendingArchives)&&s.pendingArchives.length?\\\"pending\\\":\\\"\\\")}catch{}'\",",
    "  timeoutMs: 5000,",
    "});",
    "const cleanupPending = stateProbe.status === \"completed\" && stateProbe.exitCode === 0 && String(stateProbe.aggregated || \"\").includes(\"pending\");",
    "for (const workspace of workspaces) {",
    "  const params = JSON.stringify({ workspaceId: workspace });",
    "  let r;",
    "  let unavailable = false;",
    "  for (let attempt = 0; attempt < 2; attempt += 1) {",
    "    try {",
    `      r = await exec({ command: "openclaw gateway call factory.scheduler.status --params " + JSON.stringify(params) + " --json --timeout ${STATUS_TIMEOUT_MS}", timeoutMs: ${STATUS_TIMEOUT_MS + 1_000} });`,
    "    } catch (error) {",
    "      r = { status: \"failed\", exitCode: 1, aggregated: String(error && error.message || error) };",
    "    }",
    "    const output = String(r.aggregated || \"\");",
    "    unavailable = /UNAVAILABLE|PluginInstanceUnavailableError|timed?\\s*out|timeout/i.test(output);",
    "    if (r.status === \"completed\" && r.exitCode === 0) break;",
    "    if (!unavailable || attempt === 1) break;",
    "    await exec({ command: \"sleep 2\", timeoutMs: 5000 });",
    "  }",
    "  if (unavailable && (!r || r.status !== \"completed\" || r.exitCode !== 0)) {",
    "    return { fire: false, state: { observed: \"unavailable\", pending: 0, workspace, at: Date.now() } };",
    "  }",
    "  if (!r || r.status !== \"completed\" || r.exitCode !== 0) {",
    "    throw new Error(\"factory.scheduler.status failed for \" + workspace + \": \" + String(r.aggregated || \"\").slice(0, 400));",
    "  }",
    "  const payload = JSON.parse(r.aggregated);",
    "  const scheduler = payload.scheduler || {};",
    "  const open = scheduler.state === \"playing\" || scheduler.state === \"blocked\";",
    "  const captured = !scheduler.workspaceId || scheduler.workspaceId === workspace;",
    "  const pending = Number.isFinite(scheduler.pending) ? scheduler.pending : 0;",
    "  // The status projection is diagnostic. Its tracked set can lag the dispatcher state,",
    "  // so an open scheduler must always get a bounded fresh pass before it can be declared idle.",
    "  if (captured && (open || cleanupPending)) {",
    "    return { fire: true, state: { observed: cleanupPending && !open ? \"cleanup\" : scheduler.state, pending, workspace, at: Date.now() } };",
    "  }",
    "}",
    "return { fire: false, state: { observed: \"paused\", pending: 0, at: Date.now() } };",
    "",
  ].join("\n");
}

/** One authoritative job definition for service reconciliation. */
export function buildFactorySchedulerAutomationJob(
  options: FactorySchedulerAutomationOptions & { readonly agentId: string },
): FactorySchedulerCronCreate {
  const workspaceIds = [...new Set(options.workspaceIds)].filter(Boolean);
  if (workspaceIds.length === 0) {
    throw new Error("at least one configured workspace is required");
  }
  return {
    declarationKey: FACTORY_SCHEDULER_AUTOMATION_KEY,
    name: AUTOMATION_NAME,
    description: AUTOMATION_DESCRIPTION,
    agentId: options.agentId,
    enabled: true,
    schedule: { kind: "every", everyMs: parseDispatchInterval(options.dispatchInterval) },
    sessionTarget: "isolated",
    wakeMode: "now",
    trigger: { script: buildSchedulerTriggerScript({ ...options, workspaceIds }) },
    payload: {
      kind: "command",
      argv: buildSchedulerCommandArgv({ ...options, workspaceIds }),
      timeoutSeconds: 300,
    },
    delivery: { mode: "none" },
  };
}

/**
 * OpenClaw persists automation scripts without their final line ending. Ignore
 * only that storage normalization; whitespace inside (and at the end of a
 * meaningful line) remains part of the declaration and can still be drift.
 */
function canonicalSchedulerTriggerScript(script: string | undefined): string {
  return (script ?? "").replace(/[\r\n]+$/, "");
}

export function buildFactorySchedulerAutomationPatch(
  job: FactorySchedulerCronJob,
  desired: FactorySchedulerCronCreate,
): FactorySchedulerCronPatch | null {
  const patch: FactorySchedulerCronPatch = {};
  if (text(job.name) !== desired.name) patch.name = desired.name;
  if (text(job.description) !== desired.description) patch.description = desired.description;
  if (text(job.agentId) !== desired.agentId) patch.agentId = desired.agentId;
  if (job.schedule?.kind !== desired.schedule.kind || job.schedule.everyMs !== desired.schedule.everyMs) {
    patch.schedule = desired.schedule;
  }
  if (job.sessionTarget !== desired.sessionTarget) patch.sessionTarget = desired.sessionTarget;
  if (job.wakeMode !== desired.wakeMode) patch.wakeMode = desired.wakeMode;
  if (
    canonicalSchedulerTriggerScript(job.trigger?.script) !==
    canonicalSchedulerTriggerScript(desired.trigger.script)
  ) {
    patch.trigger = desired.trigger;
  }
  const argv = job.payload?.argv;
  if (
    job.payload?.kind !== desired.payload.kind ||
    job.payload.timeoutSeconds !== desired.payload.timeoutSeconds ||
    !Array.isArray(argv) ||
    argv.length !== desired.payload.argv.length ||
    argv.some((part, index) => part !== desired.payload.argv[index])
  ) {
    patch.payload = desired.payload;
  }
  if (job.delivery?.mode !== desired.delivery.mode) patch.delivery = desired.delivery;
  return Object.keys(patch).length ? patch : null;
}

function resultId(value: unknown): string | undefined {
  if (!isRecord(value)) return undefined;
  const direct = text(value.id);
  if (direct) return direct;
  return isRecord(value.job) ? text(value.job.id) || undefined : undefined;
}

function errorMessage(error: unknown): string {
  return error instanceof Error && error.message ? error.message : String(error);
}

function status(
  state: SchedulerAutomationState,
  lastAction: SchedulerAutomationStatus["lastAction"],
  details: Omit<SchedulerAutomationStatus, "state" | "lastAction" | "at"> = {},
): SchedulerAutomationStatus {
  return { state, lastAction, at: new Date().toISOString(), ...details };
}

/**
 * Read-only description of the managed job family.
 *
 * Reconciliation and the fresh focus check must agree on every status, so the
 * classification lives here once and never mutates a job.
 */
export function describeFactorySchedulerAutomation(
  managed: readonly FactorySchedulerCronJob[],
  options: Pick<FactorySchedulerAutomationOptions, "agentId">,
  nowMs = Date.now(),
): { readonly status: SchedulerAutomationStatus; readonly existing?: FactorySchedulerCronJob } {
  if (managed.length > 1) {
    return {
      status: status("duplicate", "none", {
        reason: `${managed.length} automations use ${FACTORY_SCHEDULER_AUTOMATION_KEY}: ${managed.map((job) => job.id).join(", ")}`,
      }),
    };
  }
  if (!text(options.agentId)) {
    return {
      status: status("owner-required", "none", {
        reason: "configure scheduler.agentId or agents.defaults.systemAgent.agentId",
      }),
    };
  }
  const existing = managed[0];
  if (!existing) {
    return {
      status: status("missing", "none", {
        reason: "the scheduler automation is not declared",
      }),
    };
  }
  if (existing.enabled === false) {
    return {
      existing,
      status: status("paused-by-operator", "unchanged", {
        id: existing.id,
        enabled: false,
        health: "disabled",
        reason: "the scheduler automation was paused by an operator",
      }),
    };
  }
  const health = automationHealth(existing, nowMs);
  return {
    existing,
    status: status(health.health === "unhealthy" ? "error" : "declared", "unchanged", {
      id: existing.id,
      enabled: existing.enabled,
      ...health,
    }),
  };
}

/**
 * Fresh, strictly read-only health of the managed automation.
 *
 * One `cron.list` and no mutation: this is the focus/presentation check, while
 * `reconcileFactorySchedulerAutomation` stays the only path that declares,
 * repairs or re-enables a job. A failed list throws so the caller keeps its last
 * known state instead of reporting the automation healthy.
 */
export async function inspectFactorySchedulerAutomation(params: {
  readonly cron: FactorySchedulerCronService | null;
  readonly options: Pick<FactorySchedulerAutomationOptions, "agentId" | "enabled"> &
    Partial<Omit<FactorySchedulerAutomationOptions, "agentId" | "enabled">>;
  readonly nowMs?: number;
}): Promise<SchedulerAutomationStatus> {
  const cron = params.cron;
  if (!cron) {
    return status("unavailable", "none", {
      reason: "the host did not provide scheduler automation capabilities",
    });
  }
  if (!params.options.enabled) {
    return status("unavailable", "none", {
      reason: "scheduler.enabled is false",
    });
  }
  const jobs = await cron.list({ includeDisabled: true });
  const managed = jobs.filter((job) => job.declarationKey === FACTORY_SCHEDULER_AUTOMATION_KEY);
  const description = describeFactorySchedulerAutomation(managed, params.options, params.nowMs);
  const existing = description.existing;
  if (description.status.health === "disabled" || !existing || !text(params.options.agentId)) {
    return description.status;
  }
  if (!Array.isArray(params.options.workspaceIds) || !params.options.workspaceIds.length ||
      typeof params.options.pluginRoot !== "string" ||
      typeof params.options.archiveIdleMs !== "number" ||
      typeof params.options.archiveOnDeparture !== "boolean") {
    return description.status;
  }
  const desired = buildFactorySchedulerAutomationJob({
    enabled: true,
    agentId: text(params.options.agentId),
    workspaceIds: params.options.workspaceIds,
    pluginRoot: params.options.pluginRoot,
    archiveIdleMs: params.options.archiveIdleMs,
    archiveOnDeparture: params.options.archiveOnDeparture,
    ...(params.options.dispatchInterval ? { dispatchInterval: params.options.dispatchInterval } : {}),
    ...(params.options.group ? { group: params.options.group } : {}),
  });
  const patch = buildFactorySchedulerAutomationPatch(existing, desired);
  if (!patch) return description.status;
  return status("error", "none", {
    id: existing.id,
    enabled: existing.enabled,
    health: "unhealthy",
    healthReason: "inconsistent",
    reason: "the scheduler automation declaration differs from the managed configuration",
    changedFields: Object.keys(patch),
  });
}

/** Converge only the job family declared by Factory. */
export async function reconcileFactorySchedulerAutomation(params: {
  readonly cron: FactorySchedulerCronService | null;
  readonly options: FactorySchedulerAutomationOptions;
}): Promise<FactorySchedulerAutomationReconcileResult> {
  const cron = params.cron;
  if (!cron) {
    return {
      action: "disabled",
      automation: status("unavailable", "none", {
        reason: "the host did not provide scheduler automation capabilities",
      }),
    };
  }

  try {
    const jobs = await cron.list({ includeDisabled: true });
    const managed = jobs.filter((job) => job.declarationKey === FACTORY_SCHEDULER_AUTOMATION_KEY);
    if (!params.options.enabled) {
      if (!params.options.removeManaged) {
        return {
          action: "disabled",
          automation: status("unavailable", "none", {
            reason: "scheduler.enabled is not explicitly false",
          }),
        };
      }
      for (const job of managed) await cron.remove(job.id);
      return {
        action: managed.length ? "removed" : "disabled",
        automation: status("unavailable", managed.length ? "removed" : "none", {
          reason: "scheduler.enabled is false",
        }),
      };
    }
    const inspection = describeFactorySchedulerAutomation(managed, params.options);
    if (inspection.status.state === "duplicate") {
      return { action: "disabled", automation: inspection.status };
    }
    const agentId = text(params.options.agentId);
    if (!agentId) {
      return { action: "disabled", automation: inspection.status };
    }
    const desired = buildFactorySchedulerAutomationJob({ ...params.options, agentId });
    const existing = inspection.existing;
    if (!existing) {
      try {
        const added = await cron.add(desired);
        const id = resultId(added);
        return {
          action: "declared",
          automation: status("declared", "declared", {
            enabled: true,
            health: "unknown",
            healthReason: "unreadable",
            reason: "the automation has not reported a trigger evaluation",
            ...(id ? { id } : {}),
          }),
        };
      } catch (error) {
        if (extractErrorCode(error) === "AGENT_SELECTION_REQUIRED") {
          return {
            action: "disabled",
            automation: status("owner-required", "none", {
              reason: "the host could not select an agent for the scheduler automation",
            }),
          };
        }
        throw error;
      }
    }

    const patch = buildFactorySchedulerAutomationPatch(existing, desired);
    if (patch) await cron.update(existing.id, patch);

    const autoDisabled = isRecord(existing.state) && existing.state.autoDisabled !== undefined;
    const explicitlyRestart = params.options.repair === true || autoDisabled;
    if (existing.enabled === false && !explicitlyRestart) {
      if (patch) await cron.list({ includeDisabled: true });
      return {
        action: patch ? "updated" : "unchanged",
        automation: status("paused-by-operator", patch ? "updated" : "unchanged", {
          id: existing.id,
          enabled: false,
          health: "disabled",
          reason: "the scheduler automation was paused by an operator",
          ...(patch ? { changedFields: Object.keys(patch) } : {}),
        }),
      };
    }

    if (explicitlyRestart) {
      await cron.update(existing.id, { enabled: true });
      const after = await cron.list({ includeDisabled: true });
      const readBack = after.find((job) => job.id === existing.id) ?? existing;
      return {
        action: "restarted",
        automation: status("declared", "restarted", {
          id: existing.id,
          enabled: readBack?.enabled,
          ...automationHealth(readBack),
          ...(patch ? { changedFields: Object.keys(patch) } : {}),
        }),
      };
    }

    let readBack = existing;
    if (patch) {
      const after = await cron.list({ includeDisabled: true });
      readBack = after.find((job) => job.id === existing.id) ?? existing;
    }
    const health = automationHealth(readBack);

    return {
      action: patch ? "updated" : "unchanged",
      automation: status(health.health === "unhealthy" ? "error" : "declared", patch ? "updated" : "unchanged", {
        id: existing.id,
        enabled: readBack.enabled,
        ...health,
        ...(patch ? { changedFields: Object.keys(patch) } : {}),
      }),
    };
  } catch (error) {
    if (extractErrorCode(error) === "AGENT_SELECTION_REQUIRED") {
      return {
        action: "disabled",
        automation: status("owner-required", "none", {
          reason: "the host could not select an agent for the scheduler automation",
        }),
      };
    }
    return {
      action: "disabled",
      automation: status("error", "none", { reason: errorMessage(error) }),
    };
  }
}
