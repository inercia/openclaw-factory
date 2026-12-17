import { describe, expect, it } from "vitest";

import {
  DEFAULT_PROMPT_ACTIONS,
  PROMPT_TEMPLATE_KEYS,
  allowedPlaceholders,
  effectiveActions,
  effectiveTemplate,
  newActionTitle,
  promptDraft,
  promptPreview,
  promptRows,
  promptSource,
  promptTextError,
  resolvePrompts,
  type DashboardPromptSlice,
} from "./prompt-settings.ts";
import { DEFAULT_PROMPTS } from "./prompts.ts";

const titles = {
  startWork: "Start work",
  unblock: "Unblock",
  resumeWork: "Resume work",
  discuss: "Discussion session",
  deliveryNudge: "Delivery nudge",
  wakeUp: "Retained session wake-up",
  verification: "Exact-SHA verification",
};

function storeSlice(
  prompts: DashboardPromptSlice["prompts"],
  sources: DashboardPromptSlice["sources"],
): DashboardPromptSlice {
  return { prompts, sources };
}

describe("prompt settings model", () => {
  it("resolves store over plugin over built-in default", () => {
    const store = storeSlice({ startWork: "store start {{ticketId}}" }, {});
    const plugin = { startWork: "plugin start", unblock: "plugin unblock" };

    expect(effectiveTemplate(store, plugin, "startWork")).toBe("store start {{ticketId}}");
    expect(effectiveTemplate(store, plugin, "unblock")).toBe("plugin unblock");
    expect(effectiveTemplate(store, plugin, "resumeWork")).toBe(DEFAULT_PROMPTS.resumeWork);
    expect(effectiveTemplate(undefined, undefined, "startWork")).toBe(DEFAULT_PROMPTS.startWork);
  });

  it("lets an empty store action list disable the plugin actions", () => {
    const plugin = { actions: DEFAULT_PROMPT_ACTIONS };
    expect(effectiveActions(undefined, plugin)).toBe(DEFAULT_PROMPT_ACTIONS);
    expect(effectiveActions(storeSlice({ actions: [] }, {}), plugin)).toEqual([]);
  });

  it("resolves every template and the actions in one call", () => {
    const resolved = resolvePrompts(
      { unblock: "plugin unblock" },
      storeSlice({ resumeWork: "store resume" }, {}),
    );
    expect(resolved.startWork).toBe(DEFAULT_PROMPTS.startWork);
    expect(resolved.unblock).toBe("plugin unblock");
    expect(resolved.resumeWork).toBe("store resume");
    expect(resolved.actions).toBe(DEFAULT_PROMPT_ACTIONS);
  });

  it("reports the source of each row", () => {
    const store = storeSlice({}, {
      "prompts.startWork": "store",
      "prompts.unblock": "plugin",
      "prompts.resumeWork": "default",
      "prompts.actions": "store",
    });
    expect(promptSource(store, "startWork")).toBe("store");
    expect(promptSource(store, "unblock")).toBe("plugin");
    expect(promptSource(store, "resumeWork")).toBe("default");
    expect(promptSource(store, "actions")).toBe("store");
    expect(promptSource(undefined, "actions")).toBe("default");
  });

  it("builds compact rows in lifecycle order, then the actions", () => {
    const store = storeSlice(
      {
        startWork: "Work on {{ticketId}}: {{title}}",
        actions: [
          { title: "Check status", icon: "search", text: "Assess {{ticketId}}", confirm: false },
          { title: "Decompose", text: "Split {{ticketId}}", confirm: true },
        ],
      },
      { "prompts.actions": "store" },
    );
    const rows = promptRows(store, undefined, titles);
    expect(rows.map((row) => row.id)).toEqual([
      "startWork",
      "unblock",
      "resumeWork",
      "discuss",
      "deliveryNudge",
      "wakeUp",
      "verification",
      "action:0",
      "action:1",
    ]);
    expect(rows[0]).toMatchObject({ icon: "play", title: "Start work", source: "default" });
    expect(rows[0]!.preview).toBe("Work on {{ticketId}}: {{title}}");
    expect(rows[3]).toMatchObject({ icon: "message-plus", title: "Discussion session" });
    expect(rows[4]).toMatchObject({ icon: "clock", title: "Delivery nudge", source: "default" });
    expect(rows[5]).toMatchObject({ icon: "clock", title: "Retained session wake-up" });
    expect(rows[6]).toMatchObject({ icon: "check", title: "Exact-SHA verification" });
    expect(rows[7]).toMatchObject({ icon: "search", title: "Check status", source: "store" });
    expect(rows[8]).toMatchObject({ icon: "sparkles", title: "Decompose" });
  });

  it("collapses whitespace and truncates a preview to one line", () => {
    expect(promptPreview("  one\n\ntwo   three ")).toBe("one two three");
    const long = promptPreview("x".repeat(200));
    expect(long.length).toBe(80);
    expect(long.endsWith("…")).toBe(true);
  });

  it("reports the plugin's placeholder error for an unknown name", () => {
    expect(promptTextError("Work on {{ticketId}}", allowedPlaceholders("startWork"))).toBeUndefined();
    expect(promptTextError("Work on {{slug}}", allowedPlaceholders("startWork"))).toBe(
      "Unknown prompt placeholder: {{slug}}",
    );
    // An unblock-only placeholder is not valid in a resume template.
    expect(promptTextError("{{questions}}", allowedPlaceholders("resumeWork"))).toBe(
      "Unknown prompt placeholder: {{questions}}",
    );
  });

  it("validates the supported conditional syntax in browser settings", () => {
    expect(
      promptTextError(
        '{{#if (eq status "open")}}{{title}}{{else}}No title{{/if}}',
        allowedPlaceholders("startWork"),
      ),
    ).toBeUndefined();
    expect(
      promptTextError("{{#each title}}{{this}}{{/each}}", allowedPlaceholders("startWork")),
    ).toBe("Unsupported prompt helper: each");
    expect(promptTextError("{{#if title}}open", allowedPlaceholders("startWork"))).toContain(
      "Malformed prompt template",
    );
    expect(promptTextError(
      "No protected action",
      allowedPlaceholders("deliveryNudge"),
      "deliveryNudge",
    )).toContain("unconditional {{nextAction}}");
  });

  it("exposes the same placeholder sets the renderer uses", () => {
    expect(allowedPlaceholders("startWork")).toContain("description");
    expect(allowedPlaceholders("unblock")).toContain("questions");
    expect(allowedPlaceholders("resumeWork")).not.toContain("priority");
    expect(allowedPlaceholders("verification")).toContain("sha");
    expect(allowedPlaceholders("verification")).not.toContain("actor");
    expect(allowedPlaceholders("wakeUp")).not.toContain("actor");
    expect(allowedPlaceholders("action")).toEqual(allowedPlaceholders("startWork"));
  });

  it("drafts the effective values and adds a unique action title", () => {
    const draft = promptDraft(storeSlice({ unblock: "store unblock" }, {}), undefined);
    expect(draft.templates.startWork).toBe(DEFAULT_PROMPTS.startWork);
    expect(draft.templates.unblock).toBe("store unblock");
    expect(draft.actions).toEqual(DEFAULT_PROMPT_ACTIONS);
    expect(newActionTitle([])).toBe("New action");
    expect(newActionTitle([{ title: "New action" }])).toBe("New action 2");
    expect(newActionTitle([{ title: "New action" }, { title: "New action 2" }])).toBe(
      "New action 3",
    );
  });

  it("keeps the lifecycle key list stable", () => {
    expect(PROMPT_TEMPLATE_KEYS).toEqual([
      "startWork",
      "unblock",
      "resumeWork",
      "discuss",
      "deliveryNudge",
      "wakeUp",
      "verification",
    ]);
  });
});
