import "../../test/dom.setup.ts";
import { describe, expect, it, vi } from "vitest";

import { waitForFast } from "../../test/wait-for.ts";
import { mountPage } from "./workboard-page.test-support.ts";
import {
  deliveryAgentPickerOptions,
  deliveryDraftViolation,
} from "./view-dashboard-settings.tsx";

describe("deliveryAgentPickerOptions", () => {
  const roster = [
    { id: "programador", name: "Programador" },
    { id: "reviewer" },
  ];

  it("starts with the ticket assignee and lists every roster agent", () => {
    const { options, unknown } = deliveryAgentPickerOptions(roster, "");
    expect(options).toEqual([
      { value: "", label: "Agent assigned to the ticket" },
      { value: "programador", label: "Programador (programador)" },
      { value: "reviewer", label: "reviewer" },
    ]);
    expect(unknown).toBe(false);
  });

  it("treats an absent or inherited selection as the ticket assignee", () => {
    expect(deliveryAgentPickerOptions(roster, undefined).options[0]).toEqual({
      value: "",
      label: "Agent assigned to the ticket",
    });
    expect(deliveryAgentPickerOptions(roster, "  ").unknown).toBe(false);
  });

  it("keeps a stored agent outside the roster selectable and reports it", () => {
    const { options, unknown } = deliveryAgentPickerOptions(roster, "retired");
    expect(unknown).toBe(true);
    expect(options.at(-1)).toEqual({
      value: "retired",
      label: "retired (not available)",
    });
  });
});

describe("deliveryDraftViolation", () => {
  it("accepts the default staged combination", () => {
    expect(deliveryDraftViolation({
      execution: "linked_session_prompt",
      trigger: "automatic",
      handoff: "staged",
      required: false,
    })).toBeUndefined();
    expect(deliveryDraftViolation({
      execution: "manual",
      trigger: "explicit",
      handoff: "staged",
      required: true,
    })).toBeUndefined();
  });

  it("requires linked-session execution for inline handoff", () => {
    expect(deliveryDraftViolation({
      execution: "manual",
      trigger: "explicit",
      handoff: "inline",
      required: false,
    })).toBe("inline_execution");
  });

  it("requires an automatic trigger for inline handoff with review", () => {
    expect(deliveryDraftViolation({
      execution: "linked_session_prompt",
      trigger: "explicit",
      handoff: "inline",
      required: true,
    })).toBe("inline_review");
    expect(deliveryDraftViolation({
      execution: "linked_session_prompt",
      trigger: "automatic",
      handoff: "inline",
      required: true,
    })).toBeUndefined();
  });

  it("rejects an automatic trigger with manual execution", () => {
    expect(deliveryDraftViolation({
      execution: "manual",
      trigger: "automatic",
      handoff: "staged",
      required: false,
    })).toBe("automatic_execution");
  });
});

type TestDeliveryPolicy = {
  schemaVersion: 1 | 2;
  integrationMode: "direct_merge" | "pull_request";
  targetBranch: string;
  review: {
    required: boolean;
    reviewer: "either" | "agent" | "human" | "both";
    independent: boolean;
    maxRounds: number;
    agent?: string;
  };
  integration: {
    execution: "linked_session_prompt" | "manual";
    trigger: "explicit" | "automatic";
    handoff: "staged" | "inline";
    agent?: string;
  };
  pullRequest: {
    merge: "manual" | "automatic";
    method: "merge" | "squash" | "rebase";
  };
  cleanup: { afterIntegration: "manual" | "automatic" };
};

function basePolicy(overrides: Partial<TestDeliveryPolicy> = {}): TestDeliveryPolicy {
  return {
    schemaVersion: 2,
    integrationMode: "direct_merge",
    targetBranch: "main",
    review: { required: false, reviewer: "both", independent: false, maxRounds: 5 },
    integration: { execution: "linked_session_prompt", trigger: "automatic", handoff: "staged" },
    pullRequest: { merge: "manual", method: "merge" },
    cleanup: { afterIntegration: "manual" },
    ...overrides,
  };
}

function deliveryState(policy: TestDeliveryPolicy) {
  return {
    workspaceId: "alpha",
    projectId: "aaaaaaaa-1111-4111-8111-111111111111",
    status: "setup_required" as const,
    setupReason: "fresh",
    policy,
    revision: "1",
    initialized: true,
    problems: [],
    statusCustom: "",
    canSave: true,
    migrationAvailable: policy.schemaVersion === 1,
  };
}

function deliveryOptions(policy: TestDeliveryPolicy) {
  const state = deliveryState(policy);
  const save = vi.fn(async (next: unknown) => ({ ...state, policy: next }));
  const options = {
    canWrite: true,
    requestTransport: {
      request: async (method: string) =>
        method === "factory.cards.list" ? { cards: [], boards: [], statuses: [] } : {},
    },
    stores: {
      list: async () => [
        {
          id: "alpha",
          name: "Alpha",
          icon: "kanban",
          columns: { hideEmpty: true, autoCollapseEmpty: false },
        },
      ],
      select: vi.fn(),
    },
    delivery: { read: async () => state, save },
  };
  return { options, save };
}

async function openDeliverySettings(policy: TestDeliveryPolicy) {
  const { options, save } = deliveryOptions(policy);
  const mounted = mountPage({ connected: true, options: options as never });
  await waitForFast(() => expect(mounted.factory.state.loaded).toBe(true));
  const trigger = document.querySelector<HTMLButtonElement>(".factory-settings");
  expect(trigger).not.toBeNull();
  trigger!.click();
  await waitForFast(() =>
    expect(document.body.querySelector('[role="menuitem"]')).not.toBeNull(),
  );
  const item = [...document.body.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(
    (entry) => entry.textContent?.includes("Dashboard"),
  );
  expect(item).toBeTruthy();
  item!.click();
  await waitForFast(() =>
    expect(document.querySelector(".factory-settings-page")).not.toBeNull(),
  );
  const tab = [...document.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(
    (entry) => entry.textContent?.trim() === "Delivery",
  );
  expect(tab).toBeTruthy();
  tab!.click();
  await waitForFast(() =>
    expect(document.querySelector("#factory-dashboard-settings-delivery")).not.toBeNull(),
  );
  return { save, section: document.querySelector("#factory-dashboard-settings-delivery")! };
}

type PickerElement = HTMLElement & {
  options: Array<{ value: string; label: string }>;
  value: string;
  disabled?: boolean;
  onSelect: (value: string) => void;
};

function pickerCount(label: string): number {
  return [...document.querySelectorAll<PickerElement>("[data-test-select-picker]")].filter(
    (element) => element.accessibleLabel === label || element.getAttribute("aria-label") === label,
  ).length;
}

function picker(label: string): PickerElement {
  const found = [...document.querySelectorAll<PickerElement>("[data-test-select-picker]")].find(
    (element) => element.accessibleLabel === label || element.getAttribute("aria-label") === label,
  );
  expect(found).toBeTruthy();
  return found!;
}

function saveButton(): HTMLButtonElement {
  const found = [...document.querySelectorAll<HTMLButtonElement>(".factory-settings-page button")].find(
    (button) => button.textContent?.trim() === "Save",
  );
  expect(found).toBeTruthy();
  return found!;
}

describe("delivery agent selectors", () => {
  it("shows pull-request merge controls only for pull-request delivery and saves v2 keys", async () => {
    const { save } = await openDeliverySettings(basePolicy());
    expect(pickerCount("Pull request merge")).toBe(0);
    picker("Delivery mode").onSelect("pull_request");
    await waitForFast(() => expect(pickerCount("Pull request merge")).toBe(1));
    picker("Pull request merge").onSelect("automatic");
    picker("Pull request merge method").onSelect("squash");
    await waitForFast(() => expect(picker("Pull request merge").value).toBe("automatic"));
    await waitForFast(() => expect(picker("Pull request merge method").value).toBe("squash"));
    saveButton().click();
    await waitForFast(() => expect(save).toHaveBeenCalled());
    expect(save.mock.calls[0]![0]).toMatchObject({
      schemaVersion: 2,
      pullRequest: { merge: "automatic", method: "squash" },
    });
  });

  it("shows and saves the maximum review rounds input", async () => {
    const { save } = await openDeliverySettings(basePolicy());
    const input = document.querySelector<HTMLInputElement>("#factory-setting-maximum-review-rounds");
    expect(input?.value).toBe("5");
    expect(input?.min).toBe("1");
    expect(input?.max).toBe("20");
    saveButton().click();
    await waitForFast(() => expect(save).toHaveBeenCalled());
    expect(save.mock.calls[0]![0]).toMatchObject({ schemaVersion: 2, review: { maxRounds: 5 } });
  });

  it("shows the schema v1 upgrade notice", async () => {
    await openDeliverySettings(basePolicy({ schemaVersion: 1 }));
    expect(document.querySelector("#factory-dashboard-settings-delivery")!.textContent).toContain(
      "Policy schema v1 - save to upgrade",
    );
    expect(document.querySelector("#factory-dashboard-settings-delivery")!.textContent).toContain(
      "Agent and human",
    );
    expect(picker("Reviewer").value).toBe("both");
  });

  it("shows help text on the delivery rows", async () => {
    await openDeliverySettings(basePolicy());
    const text = document.body.textContent ?? "";
    expect(text).toContain("Direct merge integrates into the target branch");
    expect(text).toContain("Branch that finished work is integrated into");
    expect(text).toContain("Who may review");
    expect(text).toContain("must be approved in review");
    expect(text).toContain("different session and execution from implementation");
    expect(text).toContain("assigned agent may review its own implementation");
  });

  it("offers the ticket assignee first and every roster agent after", async () => {
    await openDeliverySettings(basePolicy());
    const review = picker("Review agent");
    const integration = picker("Integration agent");

    for (const select of [review, integration]) {
      expect(select.options[0]).toEqual({
        value: "",
        label: "Agent assigned to the ticket",
      });
      expect(select.options.map((option) => option.value)).toEqual(["", "main", "writer"]);
      expect(select.value).toBe("");
      expect(select.disabled).toBe(false);
    }
  });

  it("saves both agent keys through the delivery policy", async () => {
    const { save } = await openDeliverySettings(basePolicy());
    picker("Review agent").onSelect("writer");
    picker("Integration agent").onSelect("main");
    await waitForFast(() => expect(picker("Review agent").value).toBe("writer"));
    await waitForFast(() => expect(picker("Integration agent").value).toBe("main"));

    saveButton().click();
    await waitForFast(() => expect(save).toHaveBeenCalled());
    expect(save.mock.calls[0]![0]).toMatchObject({
      review: { agent: "writer" },
      integration: { agent: "main" },
    });
  });

  it("round-trips the assignee default without writing an agent key", async () => {
    const { save } = await openDeliverySettings(
      basePolicy({
        review: { required: true, reviewer: "either", independent: false },
        integration: { execution: "linked_session_prompt", trigger: "automatic", handoff: "staged" },
      }),
    );
    expect(picker("Review agent").value).toBe("");
    expect(picker("Integration agent").value).toBe("");
    saveButton().click();
    await waitForFast(() => expect(save).toHaveBeenCalled());
    const policy = save.mock.calls[0]![0] as { review: Record<string, unknown>; integration: Record<string, unknown> };
    expect("agent" in policy.review).toBe(false);
    expect("agent" in policy.integration).toBe(false);
  });

  it("disables the review agent while a human reviews", async () => {
    await openDeliverySettings(
      basePolicy({
        review: { required: true, reviewer: "human", independent: false, agent: "writer" },
      }),
    );
    expect(picker("Review agent").disabled).toBe(true);
    expect(picker("Review agent").value).toBe("writer");
    expect(document.querySelector("#factory-dashboard-settings-delivery")!.textContent).toContain(
      "Ignored while the reviewer is a human.",
    );
  });

  it("keeps the integration agent configurable for inline handoff", async () => {
    await openDeliverySettings(
      basePolicy({
        integration: {
          execution: "linked_session_prompt",
          trigger: "automatic",
          handoff: "inline",
          agent: "writer",
        },
      }),
    );
    expect(picker("Integration agent").disabled).toBe(false);
    expect(picker("Integration agent").value).toBe("writer");
    expect(document.querySelector("#factory-dashboard-settings-delivery")!.textContent).toContain(
      "Inline handoff changes when the dedicated integrator starts",
    );
  });

  it("keeps an unknown stored agent selected and saves it unchanged", async () => {
    const { save } = await openDeliverySettings(
      basePolicy({
        review: { required: true, reviewer: "either", independent: false, agent: "retired" },
      }),
    );
    const review = picker("Review agent");
    expect(review.value).toBe("retired");
    expect(review.options.at(-1)).toEqual({
      value: "retired",
      label: "retired (not available)",
    });
    expect(document.querySelector("#factory-dashboard-settings-delivery")!.textContent).toContain(
      "not in the current roster",
    );

    saveButton().click();
    await waitForFast(() => expect(save).toHaveBeenCalled());
    expect(save.mock.calls[0]![0]).toMatchObject({ review: { agent: "retired" } });
  });
});
