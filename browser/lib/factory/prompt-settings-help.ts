import {
  BOARD_PROMPT_PLACEHOLDERS,
  PLUGIN_PROMPT_PLACEHOLDERS,
  boardPromptValues,
  pluginPromptValues,
  type PromptBoardContext,
  type PromptPluginContext,
} from "../../../src/shared/prompt-context.ts";
import {
  TemplateError,
  renderTemplate,
  templatePlaceholders,
  type TemplateValue,
} from "../../../src/shared/template.ts";
import { allowedPlaceholders, type PromptTemplateKey } from "./prompt-settings.ts";
import {
  buildActionPrompt,
  buildDeliveryNudgePrompt,
  buildDiscussPrompt,
  buildResumePrompt,
  buildStartPrompt,
  buildUnblockPrompt,
  buildVerificationPrompt,
} from "../../../src/shared/prompts.ts";
import { buildWakeUpNudgePrompt } from "../../../src/shared/nudge-policy.ts";
import type { LifecyclePolicyPromptFacts } from "../../../src/shared/lifecycle-policy-prompt.ts";
import { withoutFactoryPromptIdentity } from "../../../src/shared/delivery-actors.ts";

export type PromptEditorKind = PromptTemplateKey | "action";

export interface PromptVariableGroup {
  readonly id: "ticket" | "plugin" | "board";
  readonly variables: readonly string[];
}

export interface PromptPreviewVariable {
  readonly name: string;
  readonly display: string;
  readonly state: "available" | "empty" | "false" | "unavailable";
}

export interface PromptPreviewResult {
  readonly output?: string;
  /** Exact operator-authored envelope after sample substitution. */
  readonly editableOutput?: string;
  /** Server-injected identity/fact prefix, when the prompt is composed. */
  readonly injectedFacts?: string;
  /** Immutable suffix containing bounded lifecycle and role authority. */
  readonly fixedSuffix?: string;
  readonly error?: string;
  readonly variables: readonly PromptPreviewVariable[];
}

const SAMPLE_PLUGIN: PromptPluginContext = {
  delivery: {
    defaults: {
      integrationMode: "direct_merge",
      targetBranch: "main",
      review: {
        required: false,
        reviewer: "agent",
        independent: true,
        maxRounds: 5,
        agent: null,
      },
      cleanup: { afterIntegration: "manual" },
      integration: {
        execution: "linked_session_prompt",
        trigger: "automatic",
        handoff: "staged",
        recovery: "agent",
        agent: null,
      },
      pullRequest: { merge: "manual", method: "merge" },
    },
    reconciler: { mode: "observe", maxTransitionsPerPass: 25 },
  },
  sessions: {
    group: "factory-workers",
    wakeUpEnabled: true,
    archiveOnDeparture: true,
    archiveOnDepartureIdleMs: 60_000,
    openAfterStart: true,
    worktree: "required",
    worktreeBaseRef: "main",
    worktreeName: null,
  },
  scheduler: {
    enabled: true,
    capacity: 3,
    pollIntervalMs: 30_000,
    dispatchInterval: null,
    workspaces: ["openclaw-beads"],
    recovery: { autoBlockOnExhaustion: true },
  },
  nudge: {
    enabled: true,
    idleMinutes: 30,
    inProgressMinutes: 120,
    maxPerTicket: 3,
    cooldownMinutes: 60,
  },
  deferrals: { autoWake: true, pollIntervalMs: 60_000 },
  prompts: {
    startWorkConfigured: false,
    unblockConfigured: false,
    resumeWorkConfigured: false,
    discussConfigured: false,
    deliveryNudgeConfigured: false,
    wakeUpConfigured: false,
    verificationConfigured: false,
    actionCount: 3,
  },
};

const SAMPLE_BOARD: PromptBoardContext = {
  available: true,
  availability: "available",
  workspace: {
    id: "openclaw-beads",
    name: "OpenClaw Beads",
    description: "",
  },
  identity: {
    key: "openclaw-beads",
    epicId: "ob-3i5",
    name: "OpenClaw Beads",
    markerNamespace: "openclawFactory",
  },
  display: { hideEmpty: true, autoCollapseEmpty: false },
  sessions: {
    group: "factory-workers",
    wakeUpEnabled: true,
    archiveOnDeparture: true,
    archiveOnDepartureIdleMs: 60_000,
    openAfterStart: true,
    worktree: "required",
    worktreeBaseRef: "main",
  },
  scheduler: {
    enabled: true,
    capacity: 2,
    cleanupOrphanSessions: false,
    autoCloseCompletedEpics: true,
    autoIntegrate: false,
  },
  nudge: {
    enabled: true,
    idleMinutes: 45,
    inProgressMinutes: 180,
    maxPerTicket: 3,
    cooldownMinutes: 60,
  },
  deferrals: { autoWake: true },
  prompts: {
    startWork: "store",
    unblock: "plugin",
    resumeWork: "default",
    discuss: "default",
    deliveryNudge: "plugin",
    wakeUp: "default",
    verification: "default",
    actions: "store",
    actionCount: 3,
  },
  delivery: {
    factsStatus: "available",
    policyStatus: "initialized",
    policyRevision: "v2:preview",
    requirementsRevision: "v2:preview:sample-ticket:sample-board:1",
    integrationMode: "direct_merge",
    targetBranch: "main",
    reviewRequired: false,
    reviewer: "agent",
    reviewIndependent: true,
    reviewMaxRounds: 5,
    cleanupAfterIntegration: "manual",
    integrationExecution: "linked_session_prompt",
    integrationTrigger: "automatic",
    integrationHandoff: "staged",
    integrationRecovery: "agent",
    requireVerification: true,
    requireIntegration: true,
  },
  sources: {
    workspaceName: "store",
    workspaceIcon: "default",
    workspaceDescription: "store",
    displayHideEmpty: "store",
    displayAutoCollapseEmpty: "plugin",
    sessionsGroup: "plugin",
    sessionsWakeUp: "default",
    sessionsArchiveOnDeparture: "default",
    sessionsArchiveIdle: "default",
    sessionsOpenAfterStart: "default",
    sessionsWorktree: "plugin",
    schedulerAutoIntegrate: "plugin",
    schedulerCapacity: "store",
    deferralsAutoWake: "default",
  },
  diagnosticCount: 0,
};

const SAMPLE_TICKET: Readonly<Record<string, TemplateValue>> = {
  ticketId: "ob-314",
  title: "Support conditional prompts",
  board: "openclaw-beads",
  status: "open",
  priority: "P2",
  assignee: "programador",
  type: "task",
  // Production start/action list payloads intentionally do not carry bodies.
  description: "",
  acceptance: "",
  labels: ", labels area:product",
  actor: "openclaw-primary:programador:preview",
  blockedText: "Independent review is pending.",
  questions: "Does this satisfy the requested syntax?",
  workspace: "openclaw-factory",
  phase: "ready_to_integrate",
  blocker: "review",
  blockerMessage: "An independent review is required.",
  action: "review",
  sha: "73bf03d9b448",
  branch: "main",
  attempt: 1,
  limit: 3,
  nextAction: "Request the required independent review.",
};

const SAMPLE_LIFECYCLE_POLICY: LifecyclePolicyPromptFacts = {
  status: "initialized",
  policyRevision: "v2:settings-preview",
  integrationMode: "direct_merge",
  requireVerification: true,
  requireIntegration: true,
  reviewRequired: false,
  handoff: "staged",
};

export const PROMPT_SYNTAX_EXAMPLES = [
  '{{#if title}}Ticket: {{title}}{{else}}Untitled ticket{{/if}}',
  '{{#if (eq plugin.delivery.defaults.integrationMode "pull_request")}}Open a PR{{else}}Merge directly{{/if}}',
  "{{#unless board.delivery.reviewRequired}}No review gate is required.{{/unless}}",
] as const;

/** Structured variable schema for the selected prompt contract. */
export function promptVariableGroups(kind: PromptEditorKind): readonly PromptVariableGroup[] {
  const allowed = allowedPlaceholders(kind);
  return [
    { id: "ticket", variables: allowed.filter((name) => !name.includes(".")) },
    { id: "plugin", variables: allowed.filter((name) => name.startsWith("plugin.")) },
    { id: "board", variables: allowed.filter((name) => name.startsWith("board.")) },
  ];
}

/** Representative, deterministic values used only by the local Settings preview. */
export function promptPreviewValues(
  plugin: PromptPluginContext | undefined,
  actionCount = (plugin ?? SAMPLE_PLUGIN).prompts.actionCount,
): Readonly<Record<string, TemplateValue>> {
  const board = {
    ...SAMPLE_BOARD,
    prompts: { ...SAMPLE_BOARD.prompts, actionCount },
  };
  return {
    ...SAMPLE_TICKET,
    ...boardPromptValues(board, SAMPLE_BOARD.identity?.key),
    ...pluginPromptValues(plugin ?? SAMPLE_PLUGIN),
  };
}

function variableDisplay(value: TemplateValue): PromptPreviewVariable["display"] {
  if (value === undefined) return "unavailable";
  if (value === null) return "empty (null)";
  if (value === "") return "empty string";
  if (value === false) return "false";
  return JSON.stringify(value);
}

function variableState(value: TemplateValue): PromptPreviewVariable["state"] {
  if (value === undefined) return "unavailable";
  if (value === null || value === "") return "empty";
  if (value === false) return "false";
  return "available";
}

/** Validates and renders with the exact shared runtime parser and renderer. */
export function previewPromptTemplate(
  kind: PromptEditorKind,
  template: string,
  plugin: PromptPluginContext | undefined,
  actionCount?: number,
): PromptPreviewResult {
  const allowed = allowedPlaceholders(kind);
  const values = promptPreviewValues(plugin, actionCount);
  try {
    const output = renderTemplate(template, values, allowed);
    const names = [...new Set(templatePlaceholders(template))];
    const variables = names.map((name) => {
      const value = Object.hasOwn(values, name) ? values[name] : undefined;
      return { name, display: variableDisplay(value), state: variableState(value) };
    });
    const previewBoard: PromptBoardContext = {
      ...SAMPLE_BOARD,
      prompts: {
        ...SAMPLE_BOARD.prompts,
        actionCount: actionCount ?? (plugin ?? SAMPLE_PLUGIN).prompts.actionCount,
      },
    };
    const context = { board: previewBoard, plugin: plugin ?? SAMPLE_PLUGIN };
    if (kind === "startWork") {
      const composed = buildStartPrompt(template, {
        id: String(SAMPLE_TICKET.ticketId), title: String(SAMPLE_TICKET.title), issueType: "task",
        status: String(SAMPLE_TICKET.status), priority: 2, labels: [],
        assignee: String(SAMPLE_TICKET.assignee), integrationChoice: undefined,
        integrationChoiceError: undefined,
      }, String(SAMPLE_TICKET.actor), SAMPLE_BOARD.identity?.key, context, SAMPLE_LIFECYCLE_POLICY);
      return splitProtectedPreview(composed, output, variables);
    }
    if (kind === "action") {
      const composed = buildActionPrompt(template, "Assess", {
        id: String(SAMPLE_TICKET.ticketId), title: String(SAMPLE_TICKET.title), issueType: "task",
        status: String(SAMPLE_TICKET.status), priority: 2, labels: [],
        assignee: String(SAMPLE_TICKET.assignee), integrationChoice: undefined,
        integrationChoiceError: undefined,
      }, String(SAMPLE_TICKET.actor), SAMPLE_BOARD.identity?.key, context);
      return splitProtectedPreview(composed, output, variables);
    }
    if (kind === "resumeWork") {
      const composed = buildResumePrompt(template, {
        id: String(SAMPLE_TICKET.ticketId), title: String(SAMPLE_TICKET.title),
        status: String(SAMPLE_TICKET.status), assignee: String(SAMPLE_TICKET.assignee),
      }, String(SAMPLE_TICKET.actor), SAMPLE_BOARD.identity?.key, context, SAMPLE_LIFECYCLE_POLICY);
      return splitProtectedPreview(composed, output, variables);
    }
    if (kind === "discuss") {
      const composed = buildDiscussPrompt(template, {
        id: String(SAMPLE_TICKET.ticketId), title: String(SAMPLE_TICKET.title),
        assignee: String(SAMPLE_TICKET.assignee),
      }, {
        boardKey: SAMPLE_BOARD.identity?.key, workspace: String(SAMPLE_TICKET.workspace), context,
      });
      return splitProtectedPreview(composed, output, variables);
    }
    if (kind === "unblock") {
      const composed = buildUnblockPrompt(template, {
        ticketId: String(SAMPLE_TICKET.ticketId), title: String(SAMPLE_TICKET.title),
        blockedText: String(SAMPLE_TICKET.blockedText), boardKey: SAMPLE_BOARD.identity?.key,
        status: String(SAMPLE_TICKET.status), assignee: String(SAMPLE_TICKET.assignee),
        actor: String(SAMPLE_TICKET.actor),
        answers: [{ question: String(SAMPLE_TICKET.questions), answer: "Yes." }], context,
        lifecyclePolicy: SAMPLE_LIFECYCLE_POLICY,
      });
      return splitProtectedPreview(composed, output, variables);
    }
    if (kind === "deliveryNudge") {
      const composed = buildDeliveryNudgePrompt(template, {
        ticketId: String(SAMPLE_TICKET.ticketId), title: String(SAMPLE_TICKET.title),
        assignee: String(SAMPLE_TICKET.assignee), phase: String(SAMPLE_TICKET.phase),
        blocker: String(SAMPLE_TICKET.blocker), blockerMessage: String(SAMPLE_TICKET.blockerMessage),
        action: String(SAMPLE_TICKET.action), sha: String(SAMPLE_TICKET.sha),
        branch: String(SAMPLE_TICKET.branch), attempt: Number(SAMPLE_TICKET.attempt),
        limit: Number(SAMPLE_TICKET.limit), nextAction: String(SAMPLE_TICKET.nextAction),
        actor: String(SAMPLE_TICKET.actor), context,
      });
      return splitProtectedPreview(composed, output, variables);
    }
    if (kind === "wakeUp") {
      const composed = buildWakeUpNudgePrompt({
        ticketId: String(SAMPLE_TICKET.ticketId),
        title: String(SAMPLE_TICKET.title),
        status: String(SAMPLE_TICKET.status),
        assignee: String(SAMPLE_TICKET.assignee),
        actor: String(SAMPLE_TICKET.actor),
        context,
        lifecyclePolicy: SAMPLE_LIFECYCLE_POLICY,
      }, template);
      return splitProtectedPreview(composed, output, variables);
    }
    if (kind === "verification") {
      const composed = buildVerificationPrompt({
        ticketId: String(SAMPLE_TICKET.ticketId),
        title: String(SAMPLE_TICKET.title),
        assignee: String(SAMPLE_TICKET.assignee),
        sha: String(SAMPLE_TICKET.sha),
        branch: String(SAMPLE_TICKET.branch),
        actor: String(SAMPLE_TICKET.actor),
        context,
      }, template);
      return splitProtectedPreview(composed, output, variables);
    }
    return {
      output,
      variables,
    };
  } catch (error) {
    if (error instanceof TemplateError || error instanceof TypeError) {
      return { error: error.message, variables: [] };
    }
    throw error;
  }
}

function splitProtectedPreview(
  composed: string,
  editableOutput: string,
  variables: readonly PromptPreviewVariable[],
): PromptPreviewResult {
  const normalized = editableOutput.replace(/\s+$/, "");
  const identityStart = composed.indexOf("# Factory identity contract");
  const nextHeading = /^#{1,6}\s+/gm;
  let identity = "";
  if (identityStart >= 0) {
    nextHeading.lastIndex = identityStart + "# Factory identity contract".length;
    const identityEnd = nextHeading.exec(composed)?.index ?? composed.length;
    identity = composed.slice(identityStart, identityEnd).trim();
  }
  const withoutIdentity = withoutFactoryPromptIdentity(composed);
  const start = withoutIdentity.indexOf(normalized);
  if (start < 0) throw new TypeError("Composed prompt did not preserve the editable envelope");
  const prefix = withoutIdentity.slice(0, start).trim();
  return {
    output: composed,
    editableOutput: normalized,
    injectedFacts: [prefix, identity].filter(Boolean).join("\n\n"),
    fixedSuffix: withoutIdentity.slice(start + normalized.length).trim(),
    variables,
  };
}

/** Namespaced schema source is exported from the shared contract, not copied in the UI. */
export const promptSchemaContracts = {
  plugin: PLUGIN_PROMPT_PLACEHOLDERS,
  board: BOARD_PROMPT_PLACEHOLDERS,
} as const;
