import { createComponent, render } from "@solidjs/web";
import { createSignal, flush } from "solid-js";
import { describe, expect, it, vi } from "vitest";
import "../../test/dom.setup.ts";
import type { ViewerDeliveryRequirements } from "../../lib/factory/types.ts";
import {
  createFactoryCard,
  createFactoryTestClient,
} from "../../lib/workboard/test/index-helpers.ts";
import { waitForFast } from "../../test/wait-for.ts";
import { createFactoryRenderProps, createFactoryView } from "./view.test-support.ts";
import {
  DeliveryRequirementEditor,
  DraftDeliveryRequirements,
} from "./view-delivery-requirements.tsx";

function settings(overrides: Partial<ViewerDeliveryRequirements> = {}): ViewerDeliveryRequirements {
  return {
    policy: "initialized",
    overrides: {},
    board: {},
    requirements: { verification: true, integration: true, review: false, mode: "direct_merge" },
    ...overrides,
  };
}

function requirementRow(container: HTMLElement, label: string): HTMLElement {
  const rows = Array.from(container.querySelectorAll<HTMLElement>(".factory-requirement"));
  const row = rows.find((entry) => entry.textContent?.includes(label));
  if (!row) throw new Error(`Missing requirement row: ${label}`);
  return row;
}

function selector(row: HTMLElement): HTMLSelectElement {
  const select = row.querySelector<HTMLSelectElement>("select");
  if (!select) throw new Error("Missing requirement selector");
  return select;
}

function option(row: HTMLElement, label: string): HTMLOptionElement {
  const entry = Array.from(selector(row).options).find(
    (candidate) => candidate.textContent?.trim() === label,
  );
  if (!entry) throw new Error(`Missing option: ${label}`);
  return entry;
}

function selectOption(row: HTMLElement, label: string): void {
  const select = selector(row);
  select.value = option(row, label).value;
  select.dispatchEvent(new Event("change", { bubbles: true }));
}

function setupEditor(options: {
  readonly card?: ReturnType<typeof createFactoryCard>;
  readonly writable?: boolean;
  readonly response?: ViewerDeliveryRequirements | Error;
}) {
  const card = options.card ?? createFactoryCard({ status: "open" });
  const client = createFactoryTestClient((method) => {
    if (method === "factory.cards.deliveryRequirements") {
      if (options.response instanceof Error) throw options.response;
      return Promise.resolve(options.response ?? settings());
    }
    if (method === "factory.cards.update") return Promise.resolve({ card });
    throw new Error(`Unexpected request: ${method}`);
  });
  const view = createFactoryView({ client });
  const props = createFactoryRenderProps(view.host, { client, canWrite: true });
  const container = document.createElement("div");
  const dispose = render(
    () =>
      createComponent(DeliveryRequirementEditor, {
        factory: props,
        card,
        writable: options.writable !== false,
        busy: false,
        live: false,
      }),
    container,
  );
  return { client, container, dispose };
}

describe("delivery requirement editor", () => {
  it("shows the three levels and the effective value with its origin", async () => {
    const { container, dispose } = setupEditor({ response: settings() });
    try {
      await waitForFast(() =>
        expect(container.textContent).toContain("Effective: Required · store default"));
      const verification = requirementRow(container, "Require verification");
      const select = selector(verification);
      expect(select.value).toBe("inherit");
      expect(select.labels?.[0]?.textContent).toBe("Require verification");
      expect(Array.from(select.options).map((entry) => entry.textContent)).toEqual([
        "Inherit",
        "Required",
        "Not required",
      ]);
      // The tooltip explains the requirement, not just its level.
      expect(option(verification, "Required").title).toContain("CHECK");
    } finally {
      dispose();
      container.remove();
    }
  });

  it("writes an override and resets it to inherit", async () => {
    const overrideCard = createFactoryCard({
      status: "open",
      metadata: {
        tickets: {
          status: "open",
          type: "task",
          requireIntegration: true,
          dependencyCount: 0,
          dependentCount: 0,
          commentCount: 0,
        },
      },
    });
    const { client, container, dispose } = setupEditor({
      card: overrideCard,
      response: settings({ overrides: { requireIntegration: true } }),
    });
    try {
      await waitForFast(() =>
        expect(requirementRow(container, "Require integration").textContent)
          .toContain("set on this ticket"));
      const integration = requirementRow(container, "Require integration");
      selectOption(integration, "Not required");
      await waitForFast(() =>
        expect(client.request).toHaveBeenCalledWith(
          "factory.cards.update",
          expect.objectContaining({ patch: { requireIntegration: false } }),
        ));
    } finally {
      dispose();
      container.remove();
    }
  });

  it("resets an override to the inherited value", async () => {
    const overrideCard = createFactoryCard({
      status: "open",
      metadata: {
        tickets: {
          status: "open",
          type: "task",
          requireVerification: true,
          dependencyCount: 0,
          dependentCount: 0,
          commentCount: 0,
        },
      },
    });
    const { client, container, dispose } = setupEditor({
      card: overrideCard,
      response: settings({
        overrides: { requireVerification: true },
        board: { requireVerification: false },
      }),
    });
    try {
      await waitForFast(() =>
        expect(requirementRow(container, "Require verification").textContent)
          .toContain("set on this ticket"));
      selectOption(requirementRow(container, "Require verification"), "Inherit");
      await waitForFast(() =>
        expect(client.request).toHaveBeenCalledWith(
          "factory.cards.update",
          expect.objectContaining({ patch: { requireVerification: null } }),
        ));
    } finally {
      dispose();
      container.remove();
    }
  });

  it("names the board default an inherited value comes from", async () => {
    const { container, dispose } = setupEditor({
      response: settings({
        board: { requireVerification: false },
        requirements: { verification: false, integration: true, review: false, mode: "direct_merge" },
      }),
    });
    try {
      await waitForFast(() =>
        expect(requirementRow(container, "Require verification").textContent)
          .toContain("Effective: Not required · inherited from the board default"));
      expect(container.textContent).toContain("Completion records no CHECK");
    } finally {
      dispose();
      container.remove();
    }
  });

  it("disables every option read-only", async () => {
    const { container, dispose } = setupEditor({ writable: false });
    try {
      await waitForFast(() => expect(container.textContent).toContain("Effective:"));
      const selects = Array.from(container.querySelectorAll<HTMLSelectElement>(
        ".factory-requirement__select",
      ));
      expect(selects).toHaveLength(2);
      expect(selects.every((select) => select.disabled)).toBe(true);
    } finally {
      dispose();
      container.remove();
    }
  });

  it("keeps requirements visible during refresh and rejects a previous ticket", async () => {
    let finishRefresh!: (value: ViewerDeliveryRequirements) => void;
    const refresh = new Promise<ViewerDeliveryRequirements>((resolve) => {
      finishRefresh = resolve;
    });
    let finishReplacement!: (value: ViewerDeliveryRequirements) => void;
    const replacement = new Promise<ViewerDeliveryRequirements>((resolve) => {
      finishReplacement = resolve;
    });
    const initialCard = createFactoryCard({ id: "card-a" });
    const nextCard = createFactoryCard({ id: "card-b" });
    let readCount = 0;
    const client = createFactoryTestClient((method, params) => {
      if (method !== "factory.cards.deliveryRequirements") {
        throw new Error(`Unexpected request: ${method}`);
      }
      readCount += 1;
      if (readCount === 1) {
        return Promise.resolve(settings({
          overrides: { requireVerification: false },
          requirements: { verification: false, integration: true, review: false, mode: "direct_merge" },
        }));
      }
      if ((params as { id?: unknown }).id === "card-a") return refresh;
      return replacement;
    });
    const view = createFactoryView({ client });
    const baseProps = createFactoryRenderProps(view.host, { client, canWrite: true });
    const [revision, setRevision] = createSignal(0);
    const [card, setCard] = createSignal(initialCard);
    const factory = new Proxy(baseProps, {
      get(target, key) {
        if (key === "revision") return revision();
        return Reflect.get(target, key);
      },
    });
    const componentProps = new Proxy({
      factory,
      card: initialCard,
      writable: true,
      busy: false,
      live: false,
    }, {
      get(target, key) {
        if (key === "card") return card();
        return Reflect.get(target, key);
      },
    }) as Parameters<typeof DeliveryRequirementEditor>[0];
    const container = document.createElement("div");
    const dispose = render(
      () => createComponent(DeliveryRequirementEditor, componentProps),
      container,
    );
    try {
      await waitForFast(() => expect(container.textContent).toContain("records no CHECK"));
      const verification = requirementRow(container, "Require verification");
      expect(selector(verification).value).toBe("not_required");

      setRevision((value) => value + 1);
      flush();
      await waitForFast(() => expect(readCount).toBe(2));
      expect(container.textContent).toContain("records no CHECK");
      expect(selector(verification).value).toBe("not_required");

      setCard(nextCard);
      flush();
      await waitForFast(() => expect(readCount).toBe(3));
      expect(container.querySelector(".factory-requirement__summary")).toBeNull();
      expect(selector(verification).value).toBe("inherit");

      finishRefresh(settings({
        overrides: { requireVerification: false },
        requirements: { verification: false, integration: true, review: false, mode: "direct_merge" },
      }));
      await Promise.resolve();
      flush();
      expect(container.querySelector(".factory-requirement__summary")).toBeNull();

      finishReplacement(settings({
        overrides: { requireVerification: true },
        requirements: { verification: true, integration: true, review: false, mode: "direct_merge" },
      }));
      await waitForFast(() => expect(container.textContent).toContain("records a CHECK"));
      expect(selector(verification).value).toBe("required");
    } finally {
      dispose();
      container.remove();
    }
  });
});

describe("draft delivery requirements", () => {
  function setupDraft(options: {
    readonly overrides?: { requireVerification?: boolean; requireIntegration?: boolean };
    readonly method?: string;
    readonly response?: ViewerDeliveryRequirements;
    readonly disabled?: boolean;
  }) {
    const onChange = vi.fn();
    const container = document.createElement("div");
    const client = createFactoryTestClient({
      "factory.cards.deliveryRequirements": options.response ?? settings(),
    });
    const view = createFactoryView({ client });
    const props = createFactoryRenderProps(view.host, { client, canWrite: true });
    const dispose = render(
      () =>
        createComponent(DraftDeliveryRequirements, {
          factory: props,
          overrides: () => options.overrides ?? {},
          method: options.method ?? "",
          disabled: options.disabled === true,
          onChange,
        }),
      container,
    );
    return { container, dispose, onChange };
  }

  it("edits the draft instead of writing the ticket", async () => {
    const { container, dispose, onChange } = setupDraft({});
    try {
      await waitForFast(() => expect(container.textContent).toContain("Effective:"));
      selectOption(requirementRow(container, "Require integration"), "Required");
      expect(onChange).toHaveBeenCalledWith("requireIntegration", true);
      selectOption(requirementRow(container, "Require integration"), "Inherit");
      expect(onChange).toHaveBeenLastCalledWith("requireIntegration", null);
    } finally {
      dispose();
      container.remove();
    }
  });

  it("explains why integration cannot be required with no method", async () => {
    const { container, dispose } = setupDraft({ method: "none" });
    try {
      await waitForFast(() => expect(container.textContent).toContain("Effective:"));
      const required = option(requirementRow(container, "Require integration"), "Required");
      expect(required.disabled).toBe(true);
      expect(required.title).toContain("No integration");
      expect(requirementRow(container, "Require integration").textContent)
        .toContain("chose no integration method");
    } finally {
      dispose();
      container.remove();
    }
  });
});
