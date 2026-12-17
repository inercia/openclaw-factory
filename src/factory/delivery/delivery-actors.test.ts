import { describe, expect, it } from "vitest";
import {
  deliveryActor,
  operatorActor,
  parseDeliveryActor,
  withFactoryPromptIdentity,
  withoutFactoryPromptIdentity,
} from "../../shared/delivery-actors.ts";

describe("delivery actors", () => {
  it.each(["primary", "reviewer", "integrator"] as const)("formats and parses %s actors", (role) => {
    const actor = deliveryActor(role, "writer", "agent:writer:factory:role:one");
    expect(actor).toBe(`openclaw-${role}:writer:agent:writer:factory:role:one`);
    expect(parseDeliveryActor(actor)).toEqual({
      kind: "agent",
      role,
      agentId: "writer",
      sessionKey: "agent:writer:factory:role:one",
    });
  });

  it("formats and parses operator actors", () => {
    const actor = operatorActor("profile-1");
    expect(actor).toBe("openclaw-operator:profile-1");
    expect(parseDeliveryActor(actor)).toEqual({ kind: "operator", profileId: "profile-1" });
  });

  it("keeps Gateway agent, role, assignee and audit actor explicit", () => {
    const actor = deliveryActor("integrator", "programador", "agent:programador:factory:integration");
    const prompt = withFactoryPromptIdentity([
      "# Integrate ticket ob-1",
      "## Context",
      "Ticket context.",
      "## Objective",
      "Land the verified source.",
      "## Steps",
      "Merge it.",
    ].join("\n\n"), { actor, assignee: "owner" });
    expect(prompt).toMatch(/^# Integrate ticket ob-1/);
    expect(prompt.indexOf("## Objective")).toBeLessThan(prompt.indexOf("# Factory identity contract"));
    expect(prompt.indexOf("# Factory identity contract")).toBeLessThan(prompt.indexOf("## Steps"));
    expect(prompt).toContain("Gateway agent: `programador`");
    expect(prompt).toContain("Session role: `integrator`");
    expect(prompt).toContain("Ticket assignee: `owner`");
    expect(prompt).toContain(`Beads actor: \`${actor}\``);
    expect(prompt).toContain("does not grant another role's permissions");
    expect(withoutFactoryPromptIdentity(prompt)).not.toContain("Factory identity contract");
    expect(withoutFactoryPromptIdentity(prompt)).toContain("## Steps\n\nMerge it.");
  });

  it("keeps a custom one-line action visible before identity", () => {
    const actor = deliveryActor("primary", "programador", "agent:programador:factory:primary");
    const prompt = withFactoryPromptIdentity("Go work on ob-1", { actor, assignee: "programador" });
    expect(prompt).toMatch(/^Go work on ob-1\n\n# Factory identity contract/);
    expect(withoutFactoryPromptIdentity(prompt)).toBe("Go work on ob-1");
  });

  it("refuses a role actor that does not match its stated role", () => {
    const actor = deliveryActor("primary", "programador", "agent:programador:factory:primary");
    expect(() => withFactoryPromptIdentity("# Review", {
      actor,
      assignee: "programador",
      role: "reviewer",
    })).toThrow(/does not match/);
  });

  it.each([
    "",
    "factory-reviewer-ticket",
    "openclaw-unknown:writer:agent:writer:one",
    "openclaw-reviewer::agent:writer:one",
    "openclaw-reviewer:writer:",
    "openclaw-reviewer: :agent:writer:one",
    "openclaw-reviewer:writer:agent:writer:one two",
    "openclaw-operator:",
    "openclaw-operator: ",
    "openclaw-operator:profile:extra",
    "prefix-openclaw-reviewer:writer:agent:writer:one",
  ])("rejects malformed actor %j", (actor) => {
    expect(parseDeliveryActor(actor)).toBeUndefined();
  });
});
