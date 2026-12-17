/**
 * Read-safe inventory and composition contract for production prompt families.
 * Prompt bodies are intentionally absent so fixed, authoritative prompts do not
 * become operator configuration through the Settings read projection.
 */

import { templateProtectedSlots } from "./template.ts";
import {
  withFactoryPromptIdentity,
  type FactoryPromptIdentity,
} from "./delivery-actors.ts";

export type PromptVisibility = "settings" | "inventory" | "hidden";
export type PromptEditability = "editable" | "editable-envelope" | "fixed";
export type PromptSafety = "wording" | "protected" | "authoritative";
export type PromptRole = "primary" | "reviewer" | "integrator" | "notification" | "system";
export type PromptSettingsKey =
  | "startWork"
  | "unblock"
  | "resumeWork"
  | "discuss"
  | "deliveryNudge"
  | "wakeUp"
  | "verification"
  | "actions";

export interface PromptCatalogEntry {
  readonly id: string;
  readonly family: string;
  readonly visibility: PromptVisibility;
  readonly editability: PromptEditability;
  readonly role: PromptRole;
  readonly requiredFacts: readonly string[];
  readonly requiredSlots: readonly string[];
  readonly protectedPrefixes: readonly string[];
  readonly protectedSuffixes: readonly string[];
  readonly operatorValue: string;
  readonly safety: PromptSafety;
  readonly callSites: readonly string[];
  readonly settingsKey?: PromptSettingsKey;
}

const lifecycle = (
  id: string,
  settingsKey: PromptSettingsKey,
  operatorValue: string,
  requiredFacts: readonly string[],
  protectedSuffixes: readonly string[],
  callSites: readonly string[],
  editability: PromptEditability = "editable-envelope",
): PromptCatalogEntry => ({
  id,
  family: "lifecycle",
  visibility: "settings",
  editability,
  role: "primary",
  settingsKey,
  requiredFacts,
  requiredSlots: settingsKey === "deliveryNudge"
    ? ["nextAction"]
    : settingsKey === "wakeUp"
      ? ["ticketId"]
      : settingsKey === "verification"
        ? ["ticketId", "sha"]
        : [],
  protectedPrefixes: [],
  protectedSuffixes,
  operatorValue,
  safety: editability === "editable" ? "wording" : "protected",
  callSites,
});

const fixed = (
  id: string,
  family: string,
  role: PromptRole,
  requiredFacts: readonly string[],
  protectedSuffixes: readonly string[],
  callSites: readonly string[],
  visibility: PromptVisibility = "hidden",
  operatorValue = "None",
): PromptCatalogEntry => ({
  id,
  family,
  visibility,
  editability: "fixed",
  role,
  requiredFacts,
  requiredSlots: [],
  protectedPrefixes: [],
  protectedSuffixes,
  operatorValue,
  safety: "authoritative",
  callSites,
});

const phase = (
  id: string,
  phaseName: string,
  role: PromptRole,
  requiredFacts: readonly string[],
): PromptCatalogEntry => fixed(
  id,
  "delivery-phase",
  role,
  requiredFacts,
  ["phase-guards", "blocked-ticket-procedure", "factory-identity"],
  [`ticket-phase-dispatcher:${phaseName}`, `scheduler-delivery:${phaseName}`],
);

/** Complete production inventory established by the preceding source audit. */
export const PROMPT_CATALOG = [
  lifecycle("ticket.start", "startWork", "Implementation framing", ["ticket", "assignee", "actor"], ["bounded-parallelization", "lifecycle-policy", "blocked-ticket-procedure", "factory-identity", "workspace-guidance"], ["ticket-phase-dispatcher:open", "browser:manual-start", "scheduler:start"]),
  lifecycle("ticket.resume", "resumeWork", "Resume framing", ["ticket", "assignee", "actor", "status"], ["bounded-parallelization", "lifecycle-policy", "blocked-ticket-procedure", "factory-identity"], ["ticket-phase-dispatcher:resume", "browser:manual-resume"]),
  lifecycle("ticket.unblock", "unblock", "Answer-assessment framing", ["ticket", "assignee", "actor", "blocked-text", "answers"], ["bounded-parallelization", "lifecycle-policy", "blocked-ticket-procedure", "factory-identity"], ["ticket-phase-dispatcher:unblock", "browser:unblock"]),
  lifecycle("ticket.discuss", "discuss", "Read-only discussion framing", ["ticket", "board", "workspace-label"], [], ["ticket-phase-dispatcher:discuss", "browser:discuss"], "editable"),
  lifecycle("ticket.action", "actions", "Board-specific contextual actions", ["ticket", "assignee", "actor"], ["action-class-guidance", "factory-identity"], ["ticket-phase-dispatcher:action", "browser:action"]),
  lifecycle("delivery.nudge", "deliveryNudge", "Wording around a server-built recovery action", ["ticket", "assignee", "phase", "blocker", "retry", "action", "sha", "branch", "next-action"], ["delivery-requirements", "blocked-ticket-procedure", "factory-identity"], ["scheduler-recovery:delivery-blocker"]),
  lifecycle("session.wake-up", "wakeUp", "Retained-session wake-up wording", ["ticket", "assignee", "status"], ["bounded-parallelization", "lifecycle-policy", "blocked-ticket-procedure", "factory-identity"], ["scheduler-recovery:idle", "ticket-phase-dispatcher:wake-up"]),
  lifecycle("delivery.verification", "verification", "Exact-source verification wording", ["ticket", "assignee", "source-sha", "target-branch"], ["bounded-parallelization", "blocked-ticket-procedure", "factory-identity"], ["ticket-phase-dispatcher:verify", "browser:verify"]),
  fixed("delivery.blocker.verification", "blocker-recovery", "primary", ["ticket", "assignee", "actor", "blocker", "source-sha", "target-branch"], ["blocked-ticket-procedure", "factory-identity"], ["delivery-recovery:request-verification", "scheduler-recovery:delivery-nudge"]),
  fixed("delivery.blocker.review", "blocker-recovery", "reviewer", ["ticket", "assignee", "actor", "blocker", "source-sha"], ["blocked-ticket-procedure", "factory-identity"], ["delivery-recovery:request-review", "scheduler-recovery:delivery-nudge"]),
  fixed("delivery.blocker.integration", "blocker-recovery", "integrator", ["ticket", "assignee", "actor", "blocker", "source-sha", "target-branch", "mode"], ["blocked-ticket-procedure", "factory-identity"], ["delivery-recovery:request-integration", "scheduler-recovery:delivery-nudge"]),
  fixed("delivery.blocker.open-session", "blocker-recovery", "primary", ["ticket", "assignee", "actor", "blocker", "source-sha"], ["blocked-ticket-procedure", "factory-identity"], ["delivery-recovery:open-session", "scheduler-recovery:delivery-nudge"]),
  phase("delivery.phase.evidence", "evidence", "primary", ["ticket", "actor", "source-sha", "policy", "handoff"]),
  phase("delivery.phase.implementation", "implementation", "primary", ["ticket", "actor", "policy", "handoff"]),
  phase("delivery.phase.requested-changes", "requested-changes", "primary", ["ticket", "actor", "source-sha", "review-findings"]),
  phase("delivery.phase.blocked-answer", "blocked-answer", "primary", ["ticket", "actor", "answer", "blocker"]),
  phase("delivery.phase.blocked-delivery", "blocked-delivery", "primary", ["ticket", "actor", "blocker", "policy"]),
  phase("delivery.phase.review", "review", "reviewer", ["ticket", "actor", "source-sha", "policy"]),
  phase("delivery.phase.publication", "publication", "primary", ["ticket", "actor", "source-sha", "repository", "target-branch"]),
  phase("delivery.phase.pr-changes", "pr-changes", "primary", ["ticket", "actor", "pull-request", "findings"]),
  phase("delivery.phase.pr-checks-failed", "pr-checks-failed", "primary", ["ticket", "actor", "pull-request", "failed-checks"]),
  phase("delivery.phase.integration", "integration", "integrator", ["ticket", "actor", "source-sha", "target-branch", "policy"]),
  fixed("delivery.integration.direct", "integration", "integrator", ["ticket", "actor", "repository", "worktree", "source-sha", "target-sha", "target-branch"], ["target-guards", "blocked-ticket-procedure", "factory-identity"], ["browser:integrate", "scheduler-delivery:integrate"]),
  fixed("delivery.integration.pull-request", "integration", "integrator", ["ticket", "actor", "publication", "source-sha", "target-branch"], ["provider-state-guards", "blocked-ticket-procedure", "factory-identity"], ["browser:integrate", "scheduler-delivery:integrate"]),
  fixed("delivery.integration.reconcile", "integration-reconcile", "integrator", ["ticket", "actor", "source-sha", "target-branch", "observed-target"], ["close-once-guards", "factory-identity"], ["integration-reconciliation:close", "delivery-recovery:reconcile"]),
  fixed("delivery.integration.conflict-recovery", "integration-recovery", "integrator", ["ticket", "actor", "attempt", "integration-worktree", "source-sha", "target-sha", "conflicts"], ["custody-guards", "blocked-ticket-procedure", "factory-identity"], ["integration-host:conflict-recovery"]),
  fixed("scheduler.open-dispatch-recovery", "scheduler-recovery", "primary", ["ticket", "actor", "session", "blocker"], ["blocked-ticket-procedure", "factory-identity"], ["scheduler-recovery:open-dispatch"]),
  fixed("scheduler.provider-recovery", "provider-recovery", "primary", ["ticket", "actor", "episode", "receipt", "provider-error"], ["idempotency-guards", "blocked-ticket-procedure", "factory-identity"], ["scheduler-provider-recovery:replay-or-reconcile"]),
  fixed("delivery.human-review-notification", "review-notification", "notification", ["ticket", "reviewer-profile", "source-sha", "decision", "rationale"], ["decision-authority", "no-bypass"], ["delivery-review-write:notify-primary"]),
  fixed("plugin.workflow-guidance", "workflow-hook", "system", ["role", "actor", "ticket", "worktree-when-known"], [], ["plugin:before_prompt_build"]),
] as const satisfies readonly PromptCatalogEntry[];

const CATALOG_BY_ID = new Map(PROMPT_CATALOG.map((item) => [item.id, item]));
const CATALOG_BY_SETTINGS_KEY = new Map(
  PROMPT_CATALOG.flatMap((item) => item.settingsKey ? [[item.settingsKey, item] as const] : []),
);

export function promptCatalogInventory(): readonly PromptCatalogEntry[] {
  return PROMPT_CATALOG;
}

export function promptCatalogEntry(id: string): PromptCatalogEntry | undefined {
  return CATALOG_BY_ID.get(id);
}

/** Runtime guard for the read-only Settings projection. */
export function isPromptCatalogEntry(value: unknown): value is PromptCatalogEntry {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  const strings = (candidate: unknown) => Array.isArray(candidate) &&
    candidate.every((part) => typeof part === "string");
  return typeof row.id === "string" && typeof row.family === "string" &&
    ["settings", "inventory", "hidden"].includes(String(row.visibility)) &&
    ["editable", "editable-envelope", "fixed"].includes(String(row.editability)) &&
    ["primary", "reviewer", "integrator", "notification", "system"].includes(String(row.role)) &&
    ["wording", "protected", "authoritative"].includes(String(row.safety)) &&
    typeof row.operatorValue === "string" && strings(row.requiredFacts) &&
    strings(row.requiredSlots) && strings(row.protectedPrefixes) &&
    strings(row.protectedSuffixes) && strings(row.callSites) &&
    (row.settingsKey === undefined || ["startWork", "unblock", "resumeWork", "discuss", "deliveryNudge", "wakeUp", "verification", "actions"].includes(String(row.settingsKey)));
}

/** Rejects conditional, duplicated or missing server-owned envelope slots. */
export function assertPromptEnvelopeSlots(settingsKey: PromptSettingsKey, template: string): void {
  const item = CATALOG_BY_SETTINGS_KEY.get(settingsKey);
  if (!item || item.requiredSlots.length === 0) return;
  const slots = templateProtectedSlots(template);
  for (const required of item.requiredSlots) {
    if (slots.filter((slot) => slot === required).length !== 1) {
      throw new TypeError(`prompts.${settingsKey} must contain exactly one unconditional {{${required}}} protected slot`);
    }
  }
}

export type PromptEnvelopeBlockId =
  | "bounded-parallelization"
  | "action-class-guidance"
  | "verification-evidence"
  | "lifecycle-policy"
  | "delivery-policy"
  | "phase-guards"
  | "delivery-requirements"
  | "target-guards"
  | "provider-state-guards"
  | "custody-guards"
  | "retained-session-authority"
  | "blocked-ticket-procedure"
  | "workspace-guidance"
  | "factory-identity";

export interface PromptEnvelopeBlock {
  readonly id: PromptEnvelopeBlockId;
  readonly text: string;
}

const BLOCK_ORDER = [
  "bounded-parallelization",
  "action-class-guidance",
  "verification-evidence",
  "lifecycle-policy",
  "delivery-policy",
  "phase-guards",
  "delivery-requirements",
  "target-guards",
  "provider-state-guards",
  "custody-guards",
  "retained-session-authority",
  "blocked-ticket-procedure",
  "workspace-guidance",
] as const;

const normalizedPromptPart = (text: string): string => text
  .replace(/\r\n?/g, "\n")
  .replace(/\s+$/, "")
  .replace(/^\s+/, "")
  .replace(/\n{3,}/g, "\n\n");

function blockRank(id: string): number {
  const index = BLOCK_ORDER.indexOf(id as typeof BLOCK_ORDER[number]);
  return index < 0 ? BLOCK_ORDER.length : index;
}

/**
 * Composes operator wording with ordered, immutable server-owned blocks.
 *
 * Stable block IDs are the ownership boundary. Repeated composition removes an
 * identical protected block from the framing and emits it once in the canonical
 * order, so an envelope cannot accidentally grow another complete envelope when
 * builders or callers compose it twice.
 */
export function composePromptEnvelope(
  envelope: string,
  protectedBlocks: readonly PromptEnvelopeBlock[],
): string {
  const blocks = new Map<string, string>();
  for (const block of protectedBlocks) {
    const text = normalizedPromptPart(block.text);
    const existing = blocks.get(block.id);
    if (existing && existing !== text) {
      throw new TypeError(`Conflicting protected prompt blocks for ${block.id}`);
    }
    if (text && !existing) blocks.set(block.id, text);
  }
  let framing = normalizedPromptPart(envelope);
  for (const text of blocks.values()) {
    if (!text) continue;
    while (framing.includes(text)) {
      framing = normalizedPromptPart(framing.replace(text, ""));
    }
  }
  return [
    framing,
    ...[...blocks.entries()]
      .sort(([left], [right]) => blockRank(left) - blockRank(right) || left.localeCompare(right))
      .map(([, text]) => text),
  ].filter(Boolean)
    .join("\n\n");
}

/** Final composition boundary for every Factory role prompt. */
export function composeFactoryPrompt(
  framing: string,
  blocks: readonly PromptEnvelopeBlock[],
  identity: FactoryPromptIdentity,
): string {
  return withFactoryPromptIdentity(composePromptEnvelope(framing, blocks), identity);
}

/** Canonical comparison form for protected template slots and rendered tests. */
export function normalizePromptFragment(text: string): string {
  return normalizedPromptPart(text);
}
