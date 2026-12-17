import { DEFAULT_NUDGE_POLICY } from "../../shared/nudge-policy.ts";
import type { PromptPluginContext } from "../../shared/prompt-context.ts";
import {
  readPromptsConfig,
  readSchedulerConfig,
  readSessionsConfig,
  type FactoryPluginConfig,
} from "./config.ts";

/** Canonical, allowlisted effective plugin namespace for prompt rendering. */
export function buildPromptPluginContext(config: FactoryPluginConfig): PromptPluginContext {
  const sessions = config.sessions ?? readSessionsConfig({}).config!;
  const scheduler = config.scheduler ?? readSchedulerConfig({}).config!;
  const prompts = config.prompts ?? readPromptsConfig({}).config!;
  const nudge = scheduler.nudge ?? DEFAULT_NUDGE_POLICY;
  const defaults = config.deliveryDefaults;
  return {
    delivery: {
      defaults: {
        integrationMode: defaults.integrationMode,
        targetBranch: defaults.targetBranch,
        review: {
          required: defaults.review.required,
          reviewer: defaults.review.reviewer,
          independent: defaults.review.independent,
          maxRounds: defaults.review.maxRounds,
          agent: defaults.review.agent ?? null,
        },
        cleanup: { afterIntegration: defaults.cleanup.afterIntegration },
        integration: {
          execution: defaults.integration.execution,
          trigger: defaults.integration.trigger,
          handoff: defaults.integration.handoff ?? "staged",
          recovery: defaults.integration.recovery ?? "agent",
          agent: defaults.integration.agent ?? null,
        },
        pullRequest: {
          merge: defaults.pullRequest.merge,
          method: defaults.pullRequest.method,
        },
      },
      reconciler: { ...config.deliveryReconciler },
    },
    sessions: {
      group: sessions.group,
      wakeUpEnabled: sessions.wakeUpEnabled,
      archiveOnDeparture: sessions.archiveOnDeparture,
      archiveOnDepartureIdleMs: sessions.archiveOnDepartureIdleMs,
      openAfterStart: sessions.openAfterStart,
      worktree: sessions.worktree,
      worktreeBaseRef: sessions.worktreeBaseRef ?? null,
      worktreeName: sessions.worktreeName ?? null,
    },
    scheduler: {
      enabled: scheduler.enabled,
      capacity: scheduler.capacity,
      pollIntervalMs: scheduler.pollIntervalMs,
      dispatchInterval: scheduler.dispatchInterval ?? null,
      workspaces: [...scheduler.workspaces],
      recovery: { autoBlockOnExhaustion: scheduler.recovery.autoBlockOnExhaustion },
    },
    nudge: {
      enabled: nudge.enabled,
      idleMinutes: nudge.idleMinutes,
      inProgressMinutes: nudge.inProgressMinutes,
      maxPerTicket: nudge.maxPerTicket,
      cooldownMinutes: nudge.cooldownMinutes,
    },
    deferrals: {
      autoWake: config.deferrals.autoWake,
      pollIntervalMs: config.deferrals.pollIntervalMs,
    },
    prompts: {
      startWorkConfigured: prompts.startWork !== undefined,
      unblockConfigured: prompts.unblock !== undefined,
      resumeWorkConfigured: prompts.resumeWork !== undefined,
      discussConfigured: prompts.discuss !== undefined,
      deliveryNudgeConfigured: prompts.deliveryNudge !== undefined,
      wakeUpConfigured: prompts.wakeUp !== undefined,
      verificationConfigured: prompts.verification !== undefined,
      actionCount: prompts.actions?.length ?? 0,
    },
  };
}
