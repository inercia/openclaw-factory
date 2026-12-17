import { describe, expect, it } from "vitest";

import {
  PROMPT_SYNTAX_EXAMPLES,
  previewPromptTemplate,
  promptSchemaContracts,
  promptVariableGroups,
} from "./prompt-settings-help.ts";

const kinds = ["startWork", "unblock", "resumeWork", "discuss", "deliveryNudge", "wakeUp", "verification", "action"] as const;

function requiredSlots(kind: (typeof kinds)[number], text: string): string {
  if (kind === "deliveryNudge") return `{{nextAction}} ${text}`;
  if (kind === "wakeUp") return `{{ticketId}} ${text}`;
  if (kind === "verification") return `{{ticketId}} {{sha}} ${text}`;
  return text;
}

describe("prompt settings help", () => {
  it("projects the selected contract into ticket, plugin and board groups", () => {
    for (const kind of kinds) {
      const groups = promptVariableGroups(kind);
      expect(groups.map((group) => group.id)).toEqual(["ticket", "plugin", "board"]);
      expect(groups[0]!.variables).toContain("title");
      expect(groups[0]!.variables.every((name) => !name.includes("."))).toBe(true);
      expect(groups[1]!.variables).toEqual(promptSchemaContracts.plugin);
      expect(groups[2]!.variables).toEqual(promptSchemaContracts.board);
    }
  });

  it("keeps the displayed examples valid for every prompt editor", () => {
    for (const kind of kinds) {
      for (const example of PROMPT_SYNTAX_EXAMPLES) {
        expect(previewPromptTemplate(kind, requiredSlots(kind, example), undefined).error).toBeUndefined();
      }
    }
  });

  it("uses the shared renderer for ticket, plugin and board conditions", () => {
    const result = previewPromptTemplate(
      "startWork",
      '{{#if title}}{{title}}{{/if}}: {{#if (eq plugin.delivery.defaults.integrationMode "pull_request")}}PR{{else}}direct{{/if}}; {{#unless board.delivery.reviewRequired}}ready{{/unless}}',
      undefined,
    );

    expect(result.error).toBeUndefined();
    expect(result.editableOutput).toBe("Support conditional prompts: direct; ready");
    expect(result.output).toContain("Factory identity contract");
    expect(result.fixedSuffix).toContain("Fixed live delivery policy");
    expect(result.fixedSuffix).toContain("ready_to_integrate");
  });

  it("labels unavailable, false and empty values without conflating them", () => {
    const result = previewPromptTemplate(
      "startWork",
      "{{board.workspace.icon}}|{{board.display.autoCollapseEmpty}}|{{board.workspace.description}}",
      undefined,
    );

    expect(result.editableOutput).toBe("|false|");
    expect(result.variables).toEqual([
      { name: "board.workspace.icon", display: "unavailable", state: "unavailable" },
      { name: "board.display.autoCollapseEmpty", display: "false", state: "false" },
      { name: "board.workspace.description", display: "empty string", state: "empty" },
    ]);
  });

  it("reports the shared parser's unknown helper and malformed-block errors", () => {
    expect(previewPromptTemplate("startWork", "{{#each title}}x{{/each}}", undefined).error)
      .toBe("Unsupported prompt helper: each");
    expect(previewPromptTemplate("startWork", "{{#if title}}x", undefined).error)
      .toContain("Malformed prompt template");
  });

  it("separates editable wording, injected facts and fixed suffixes for protected prompts", () => {
    const wake = previewPromptTemplate("wakeUp", "Wake {{ticketId}}", undefined);
    expect(wake.editableOutput).toBe("Wake ob-314");
    expect(wake.injectedFacts).toContain("Factory identity contract");
    expect(wake.injectedFacts).toContain("openclaw-primary:programador:preview");
    expect(wake.fixedSuffix).toContain("Fixed retained-session authority");
    expect(wake.fixedSuffix).toContain("If genuinely blocked");
    expect(wake.output).toContain("Wake ob-314");

    const verification = previewPromptTemplate(
      "verification",
      "Verify {{ticketId}} at {{sha}}",
      undefined,
    );
    expect(verification.editableOutput).toBe("Verify ob-314 at 73bf03d9b448");
    expect(verification.fixedSuffix).toContain("Fixed verification evidence");
    expect(verification.fixedSuffix).toContain("PROGRESS: CHECK: 73bf03d9b448");
    expect(verification.fixedSuffix).not.toContain("{{actor}}");
  });

  it.each(["startWork", "resumeWork", "unblock", "action", "discuss"] as const)(
    "previews final production composition for %s",
    (kind) => {
      const result = previewPromptTemplate(kind, requiredSlots(kind, "Prompt {{ticketId}}"), undefined);
      expect(result.error).toBeUndefined();
      expect(result.output).toContain("Prompt ob-314");
      expect(result.editableOutput).toContain("Prompt ob-314");
    },
  );
});
