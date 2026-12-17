import { describe, expect, it } from "vitest";
import {
  executeChoice,
  planTransition,
  TRANSITION_RULES,
  type TransitionContext,
  type TransitionRule,
} from "./transitions.ts";

function context(overrides: Partial<TransitionContext> = {}): TransitionContext {
  return {
    cardId: "ticket-1",
    title: "Ship the thing",
    from: "open",
    to: "in_progress",
    agentKnown: true,
    linkedSession: false,
    ...overrides,
  };
}

/** A rule with no production effect, used only to prove the seam. */
const auditRule: TransitionRule = {
  id: "audit-only",
  matches: (entry) => entry.from === "open" && entry.to === "blocked",
  plan: (entry) => ({
    ruleId: "audit-only",
    titleKey: "factory.transitionTitle",
    summaryKey: "factory.transitionSummary",
    executionBodyKey: "factory.transitionStartBody",
    noteKeys: [],
    from: entry.from,
    to: entry.to,
    execution: "start",
    choices: [
      {
        id: "execute",
        labelKey: "factory.startWork",
        helpKey: "factory.transitionStartHelp",
        disabled: false,
      },
      {
        id: "moveOnly",
        labelKey: "factory.transitionMoveOnly",
        helpKey: "factory.transitionMoveOnlyHelp",
        disabled: false,
      },
    ],
    sessionScope: "acted-on-ticket",
  }),
};

describe("manual transition planning", () => {
  it.each(["open", "blocked", "deferred"] as const)(
    "offers one execution and Move only for %s into progress",
    (from) => {
      const plan = planTransition(context({ from }));
      expect(plan).toMatchObject({
        ruleId: "session-start-to-in-progress",
        from,
        to: "in_progress",
        sessionScope: "acted-on-ticket",
      });
      expect(plan?.choices.map((choice) => choice.id)).toEqual(["execute", "moveOnly"]);
    },
  );

  it("starts open work but resumes blocked work or a linked session", () => {
    expect(planTransition(context())?.execution).toBe("start");
    expect(planTransition(context({ from: "blocked" }))?.execution).toBe("resume");
    expect(planTransition(context({ linkedSession: true }))?.execution).toBe("resume");
  });

  it("explains an unassigned ticket and keeps Move only available", () => {
    const plan = planTransition(context({ executionBlockedReason: "No agent assigned" }));
    expect(executeChoice(plan!)).toMatchObject({
      disabled: true,
      disabledReason: "No agent assigned",
    });
    expect(plan?.choices.find((choice) => choice.id === "moveOnly")).toMatchObject({
      disabled: false,
    });
  });

  it("explains an existing future schedule that blocks an ordinary start", () => {
    const plan = planTransition(
      context({ from: "open", scheduledAt: 2_000, now: 1_000 }),
    );
    expect(executeChoice(plan!)).toMatchObject({
      disabled: true,
      disabledReason: "Scheduled cards cannot start before their scheduled time.",
    });
    // A confirmed resume runs now, so its schedule no longer gates it; a
    // confirmed move from deferred is also an explicit start-now decision.
    for (const from of ["blocked", "deferred"] as const) {
      const plan = planTransition(
        context({ from, scheduledAt: 2_000, now: 1_000 }),
      );
      expect(executeChoice(plan!)?.disabled).toBe(false);
    }
  });

  it("names the deferred schedule on a confirmed start", () => {
    const plan = planTransition(context({ from: "deferred" }));
    expect(plan?.noteKeys).toContain("factory.transitionDeferredNote");
    expect(planTransition(context({ from: "open" }))?.noteKeys).toEqual([]);
  });

  it("leaves every other transition unmatched so its entry point is unchanged", () => {
    expect(planTransition(context({ to: "closed" }))).toBeNull();
    expect(planTransition(context({ from: "in_progress", to: "blocked" }))).toBeNull();
    expect(planTransition(context({ from: "open", to: "open" }))).toBeNull();
    expect(planTransition(context({ from: "closed", to: "in_progress" }))).toBeNull();
  });

  it("resolves rules independently and keeps declared order", () => {
    const rules = [auditRule];
    const plan = planTransition(context({ to: "blocked" }), rules);
    expect(plan?.ruleId).toBe("audit-only");
    expect(plan?.execution).toBe("start");
    // The synthetic rule owns its own transition only. Alone, it changes no
    // production move; added to the table it neither reorders nor rewrites the
    // production rule, and unmatched moves stay unmatched.
    expect(planTransition(context(), rules)).toBeNull();
    expect(planTransition(context(), [...rules, ...TRANSITION_RULES])?.ruleId).toBe(
      "session-start-to-in-progress",
    );
    expect(planTransition(context({ to: "closed" }), rules)).toBeNull();
  });
});
