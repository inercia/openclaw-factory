import type { PromptBoardContext, PromptSettingSource } from "../../shared/prompt-context.ts";
import type { DashboardSettingsResolution } from "./dashboard-settings.ts";
import type { SnapshotView } from "./snapshots.ts";
import type { DeliveryPolicyState } from "../delivery/delivery-policy.ts";
import { resolveDeliveryRequirements } from "../delivery/delivery-policy.ts";
import type { WorkspaceDisplay } from "./workspaces.ts";
import type { FactorySessionsConfig, FactorySchedulerConfig } from "../plugin/config.ts";
import { DEFAULT_NUDGE_POLICY } from "../../shared/nudge-policy.ts";

export interface PromptBoardContextInput {
  readonly workspaceId: string;
  readonly ticketId: string;
  readonly snapshot: SnapshotView;
  readonly settings: DashboardSettingsResolution;
  readonly policy: DeliveryPolicyState;
  readonly workspaceDisplay?: WorkspaceDisplay;
  readonly pluginColumns?: { readonly hidePinnedAndHookedWhenEmpty: boolean; readonly autoCollapseEmpty: boolean };
  readonly pluginScheduler?: FactorySchedulerConfig;
  readonly pluginSessions?: FactorySessionsConfig;
  readonly pluginDeferrals?: { readonly autoWake: boolean };
}

const source = (
  settings: DashboardSettingsResolution,
  key: keyof DashboardSettingsResolution["sources"],
): PromptSettingSource => settings.sources[key];

/**
 * Builds one immutable prompt-safe snapshot. No raw config object, host path,
 * credential, prompt body or unrelated workspace record crosses this boundary.
 */
export function buildPromptBoardContext(input: PromptBoardContextInput): PromptBoardContext {
  const board = input.snapshot.boards.find((candidate) =>
    candidate.issues.some((issue) => issue.id === input.ticketId),
  );
  const unfiledIssue = input.snapshot.unfiled.find((issue) => issue.id === input.ticketId);
  const issue = board?.issues.find((candidate) => candidate.id === input.ticketId) ?? unfiledIssue;
  const unfiled = unfiledIssue !== undefined;
  const sessions = input.pluginSessions || input.settings.sessions
    ? { ...(input.pluginSessions ?? {}), ...(input.settings.sessions ?? {}) }
    : undefined;
  const nudge = input.pluginScheduler?.nudge ?? DEFAULT_NUDGE_POLICY;
  const effectiveNudge = {
    ...nudge,
    ...(input.settings.nudge ?? {}),
  };
  const policy = input.policy.status === "initialized" ? input.policy.policy : undefined;
  const requirementDiagnostic = issue?.requirementError ?? issue?.integrationChoiceError ??
    board?.deliveryDefaults.diagnostic;
  const requirements = policy && issue && !requirementDiagnostic
    ? resolveDeliveryRequirements(policy, {
        ...(issue.integrationChoice ? { choice: issue.integrationChoice } : {}),
        overrides: {
          ...(issue.requireVerification !== undefined
            ? { requireVerification: issue.requireVerification }
            : {}),
          ...(issue.requireIntegration !== undefined
            ? { requireIntegration: issue.requireIntegration }
            : {}),
        },
        defaults: {
          ...(board?.deliveryDefaults.requireVerification !== undefined
            ? { requireVerification: board.deliveryDefaults.requireVerification }
            : {}),
          ...(board?.deliveryDefaults.requireIntegration !== undefined
            ? { requireIntegration: board.deliveryDefaults.requireIntegration }
            : {}),
        },
      })
    : undefined;
  const factsAvailable = Boolean(
    policy && issue && requirements && !requirements.diagnostic &&
    input.snapshot.health === "ok" && input.snapshot.source === "live",
  );
  const policyDiagnostic = !policy
    ? `Delivery policy is ${input.policy.status}`
    : !issue
      ? "Ticket facts could not be resolved"
      : requirementDiagnostic ?? requirements?.diagnostic;
  const actionCount = input.settings.prompts?.actions?.length ?? 0;
  const availability: PromptBoardContext["availability"] = board
    ? input.snapshot.health === "ok" && input.snapshot.source === "live" ? "available" : "unavailable"
    : unfiled && input.snapshot.health === "ok" && input.snapshot.source === "live"
      ? "unfiled"
      : "unavailable";
  const available = availability === "available" || availability === "unfiled";
  const diagnosticCount = input.settings.diagnostics.length + input.snapshot.diagnostics.length +
    (input.workspaceDisplay?.diagnostics?.length ?? 0) +
    (board?.deliveryDefaults.diagnostic ? 1 : 0);
  return {
    available,
    availability,
    ...(!available
      ? { diagnostic: "Board details could not be verified for this dispatch" }
      : !factsAvailable && policyDiagnostic
        ? { diagnostic: policyDiagnostic }
        : {}),
    workspace: {
      id: input.workspaceId,
      ...(input.workspaceDisplay?.name ? { name: input.workspaceDisplay.name } : {}),
      ...(input.workspaceDisplay?.icon ? { icon: input.workspaceDisplay.icon } : {}),
      ...(input.workspaceDisplay?.description ? { description: input.workspaceDisplay.description } : {}),
    },
    ...(board
      ? {
          identity: {
            key: board.key,
            epicId: board.epicId,
            name: board.name,
            ...(board.icon ? { icon: board.icon } : {}),
            ...(board.color ? { color: board.color } : {}),
            markerNamespace: board.markerNamespace,
          },
        }
      : {}),
    display: {
      ...(input.workspaceDisplay?.columns.hideEmpty !== undefined
        ? { hideEmpty: input.workspaceDisplay.columns.hideEmpty }
        : {}),
      ...(input.workspaceDisplay?.columns.autoCollapseEmpty !== undefined
        ? { autoCollapseEmpty: input.workspaceDisplay.columns.autoCollapseEmpty }
        : {}),
    },
    sessions: sessions ? { ...sessions } : {},
    scheduler: {
      enabled: input.pluginScheduler?.enabled === true,
      ...(input.settings.schedulerCapacity !== undefined
        ? { capacity: input.settings.schedulerCapacity }
        : input.pluginScheduler?.capacity !== undefined
          ? { capacity: input.pluginScheduler.capacity }
          : {}),
      cleanupOrphanSessions: input.settings.schedulerCleanupOrphanSessions,
      autoCloseCompletedEpics: input.settings.schedulerAutoCloseCompletedEpics,
      autoIntegrate: input.settings.schedulerAutoIntegrate,
      unblockWhenDependenciesClosed: input.settings.schedulerUnblockWhenDependenciesClosed,
    },
    nudge: {
      enabled: effectiveNudge.enabled && sessions?.wakeUpEnabled !== false,
      idleMinutes: effectiveNudge.idleMinutes,
      inProgressMinutes: effectiveNudge.inProgressMinutes,
      maxPerTicket: effectiveNudge.maxPerTicket,
      cooldownMinutes: effectiveNudge.cooldownMinutes,
    },
    deferrals: {
      ...(input.settings.deferrals?.autoWake !== undefined
        ? { autoWake: input.settings.deferrals.autoWake }
        : input.pluginDeferrals?.autoWake !== undefined
          ? { autoWake: input.pluginDeferrals.autoWake }
          : {}),
    },
    prompts: {
      startWork: source(input.settings, "prompts.startWork"),
      unblock: source(input.settings, "prompts.unblock"),
      resumeWork: source(input.settings, "prompts.resumeWork"),
      discuss: source(input.settings, "prompts.discuss"),
      deliveryNudge: source(input.settings, "prompts.deliveryNudge"),
      wakeUp: source(input.settings, "prompts.wakeUp"),
      verification: source(input.settings, "prompts.verification"),
      actions: source(input.settings, "prompts.actions"),
      actionCount,
    },
    delivery: {
      factsStatus: factsAvailable ? "available" : "unavailable",
      policyStatus: input.policy.status,
      ...(input.policy.status === "initialized"
        ? {
            policyRevision: input.policy.revision,
            requirementsRevision: [
              input.policy.revision,
              issue?.updatedAt ?? "",
              board?.updatedAt ?? "",
              String(input.snapshot.generation),
            ].join(":"),
          }
        : {}),
      ...(policy
        ? {
            targetBranch: policy.targetBranch,
            reviewer: policy.review.reviewer,
            reviewIndependent: policy.review.independent,
            reviewMaxRounds: policy.review.maxRounds,
            cleanupAfterIntegration: policy.cleanup.afterIntegration,
            integrationExecution: policy.integration.execution,
            integrationTrigger: policy.integration.trigger,
            ...(policy.integration.handoff ? { integrationHandoff: policy.integration.handoff } : {}),
            ...(policy.integration.recovery ? { integrationRecovery: policy.integration.recovery } : {}),
          }
        : {}),
      ...(requirements && !requirements.diagnostic
        ? {
            integrationMode: requirements.mode,
            reviewRequired: requirements.review,
            requireVerification: requirements.verification,
            requireIntegration: requirements.integration,
          }
        : {}),
    },
    sources: {
      workspaceName: input.workspaceDisplay?.overrides?.name ? "store" : "default",
      workspaceIcon: input.workspaceDisplay?.overrides?.icon ? "store" : "default",
      workspaceDescription: input.workspaceDisplay?.overrides?.description ? "store" : "default",
      displayHideEmpty: input.workspaceDisplay?.overrides?.hideEmpty
        ? "store"
        : input.pluginColumns?.hidePinnedAndHookedWhenEmpty !== undefined ? "plugin" : "default",
      displayAutoCollapseEmpty: input.workspaceDisplay?.overrides?.autoCollapseEmpty
        ? "store"
        : input.pluginColumns?.autoCollapseEmpty !== undefined ? "plugin" : "default",
      sessionsGroup: source(input.settings, "sessions.group"),
      sessionsWakeUp: source(input.settings, "sessions.wakeUpEnabled"),
      sessionsArchiveOnDeparture: source(input.settings, "sessions.archiveOnDeparture"),
      sessionsArchiveIdle: source(input.settings, "sessions.archiveOnDepartureIdleMs"),
      sessionsOpenAfterStart: source(input.settings, "sessions.openAfterStart"),
      sessionsWorktree: source(input.settings, "sessions.worktree"),
      sessionsWorktreeBaseRef: source(input.settings, "sessions.worktreeBaseRef"),
      sessionsWorktreeName: source(input.settings, "sessions.worktreeName"),
      schedulerCleanupOrphanSessions: source(input.settings, "scheduler.cleanupOrphanSessions"),
      schedulerAutoCloseCompletedEpics: source(input.settings, "scheduler.autoCloseCompletedEpics"),
      schedulerAutoIntegrate: source(input.settings, "scheduler.autoIntegrate"),
      schedulerUnblockWhenDependenciesClosed: source(
        input.settings,
        "scheduler.unblockWhenDependenciesClosed",
      ),
      schedulerCapacity: source(input.settings, "scheduler.capacity"),
      schedulerNudgeIdle: source(input.settings, "scheduler.nudgeIdleMinutes"),
      schedulerNudgeInProgress: source(input.settings, "scheduler.nudgeInProgressMinutes"),
      deferralsAutoWake: source(input.settings, "deferrals.autoWake"),
    },
    diagnosticCount,
  };
}
