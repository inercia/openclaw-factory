/**
 * Manual status moves that need a decision before they write.
 *
 * Every move entry point (drag and drop, the card menu, the status selector
 * and the arrow keys) shares one coordinator, so a transition is planned once
 * in the same place. Planning is pure: it reads the card the person acted on
 * and returns the confirmation to show, without touching the store. The page
 * renders that plan in one shared dialog and runs the chosen handler only
 * after the person answers; the backend guards stay authoritative.
 *
 * Adding another transition later means adding a rule here. Move entry points
 * and the shared dialog do not change: they render whatever plan the resolver
 * returns and execute its selected choice. Only rules registered in
 * `TRANSITION_RULES` affect production; an unmatched transition keeps the
 * behaviour its entry point already had.
 */

import type { FactoryStatus } from "@openclaw/factory-contract";

/** The facts a rule may judge. Everything here is read-only context. */
export interface TransitionContext {
  readonly cardId: string;
  readonly title: string;
  readonly from: FactoryStatus;
  readonly to: FactoryStatus;
  /** The holder the store reported, when the card names one. */
  readonly agentId?: string;
  /** Whether that holder is an agent this page knows. */
  readonly agentKnown: boolean;
  /** A session link the execution would reuse, as the caller can see it. */
  readonly linkedSession: boolean;
  /** Existing schedule metadata; a confirmed start runs now. */
  readonly scheduledAt?: number;
  readonly now?: number;
  /** Why execution cannot be offered, in the caller's own words. */
  readonly executionBlockedReason?: string | null;
}

/** The session workflow a confirmed execution reuses. */
export type TransitionExecution = "start" | "resume";

export type TransitionChoiceId = "execute" | "moveOnly";

/** One answer the confirmation offers. */
export interface TransitionChoice {
  readonly id: TransitionChoiceId;
  /** i18n key of the visible label. */
  readonly labelKey: string;
  /** i18n key of the sentence under the label. */
  readonly helpKey: string;
  readonly disabled: boolean;
  /** Why it cannot be chosen, already rendered by the caller. */
  readonly disabledReason?: string;
}

/** The confirmation a rule asks for, and the workflow its execute choice runs. */
export interface TransitionPlan {
  readonly ruleId: string;
  /** i18n keys for the shared dialog. */
  readonly titleKey: string;
  readonly summaryKey: string;
  readonly executionBodyKey: string;
  /** Extra sentences the dialog shows after the body, in order. */
  readonly noteKeys: readonly string[];
  readonly from: FactoryStatus;
  readonly to: FactoryStatus;
  readonly execution: TransitionExecution;
  readonly choices: readonly TransitionChoice[];
  /** A confirmation for one ticket never reaches its descendants. */
  readonly sessionScope: "acted-on-ticket";
}

/** One transition this coordinator owns. */
export interface TransitionRule {
  readonly id: string;
  /** Whether the rule owns this move; the first match wins. */
  matches(context: TransitionContext): boolean;
  /** The confirmation to show. Only called after `matches` returned true. */
  plan(context: TransitionContext): TransitionPlan;
}

/** A source status that can be moved into progress with a session decision. */
export const SESSION_START_SOURCES: readonly FactoryStatus[] = ["open", "blocked", "deferred"];

const SESSION_CHOICES = {
  start: { labelKey: "factory.startWork", helpKey: "factory.transitionStartHelp" },
  resume: { labelKey: "factory.resumeWork", helpKey: "factory.transitionResumeHelp" },
} as const;

/**
 * Opening, resuming and reviving a deferred ticket all land in progress, so
 * they share one confirmation. A blocked ticket or a ticket that already has
 * a linked session is resumed; anything else starts fresh work.
 */
const sessionStartRule: TransitionRule = {
  id: "session-start-to-in-progress",
  matches: (context) =>
    context.to === "in_progress" && SESSION_START_SOURCES.includes(context.from),
  plan: (context) => {
    const execution: TransitionExecution =
      context.from === "blocked" || context.linkedSession ? "resume" : "start";
    // An ordinary Start keeps the existing scheduled-time refusal, so say so
    // before the click instead of failing after the person chose it. A resume
    // was explicitly confirmed to run now and does not carry that refusal.
    // A confirmed move from deferred runs now by decision, so its stored
    // schedule does not block it; the note below says so.
    const scheduledForLater =
      execution === "start" &&
      context.from !== "deferred" &&
      typeof context.scheduledAt === "number" &&
      context.scheduledAt > (context.now ?? Date.now());
    const reason = context.executionBlockedReason;
    const blocked =
      reason !== undefined && reason !== null
        ? reason
        : scheduledForLater
          ? "Scheduled cards cannot start before their scheduled time."
          : null;
    const notes: string[] = [];
    // A confirmed start from deferred is a start now: say so, so the person
    // knows the stored schedule no longer decides when the work begins.
    if (context.from === "deferred") notes.push("factory.transitionDeferredNote");
    return {
      ruleId: "session-start-to-in-progress",
      titleKey: "factory.transitionTitle",
      summaryKey: "factory.transitionSummary",
      executionBodyKey:
        execution === "resume" ? "factory.transitionResumeBody" : "factory.transitionStartBody",
      noteKeys: notes,
      from: context.from,
      to: context.to,
      execution,
      choices: [
        {
          id: "execute",
          labelKey: SESSION_CHOICES[execution].labelKey,
          helpKey: SESSION_CHOICES[execution].helpKey,
          disabled: blocked !== null,
          ...(blocked ? { disabledReason: blocked } : {}),
        },
        {
          id: "moveOnly",
          labelKey: "factory.transitionMoveOnly",
          helpKey: "factory.transitionMoveOnlyHelp",
          disabled: false,
        },
      ],
      sessionScope: "acted-on-ticket",
    };
  },
};

/**
 * The production rules, in resolution order. The first match owns the move.
 * A transition that matches nothing keeps its previous behaviour.
 */
export const TRANSITION_RULES: readonly TransitionRule[] = [sessionStartRule];

/**
 * Resolves the confirmation for a manual move, or null when no rule owns it.
 * The table is consulted in order, so a rule added later cannot change the
 * meaning of one registered before it.
 */
export function planTransition(
  context: TransitionContext,
  rules: readonly TransitionRule[] = TRANSITION_RULES,
): TransitionPlan | null {
  for (const rule of rules) {
    if (rule.matches(context)) return rule.plan(context);
  }
  return null;
}

/** The execute choice of a plan, when the caller is about to run it. */
export function executeChoice(plan: TransitionPlan): TransitionChoice | undefined {
  return plan.choices.find((choice) => choice.id === "execute");
}
