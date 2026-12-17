import "../../test/dom.setup.ts";
import { describe, expect, it, vi } from "vitest";

import type { DeliveryPolicy } from "../../../src/shared/delivery-policy.ts";
import type { DeliverySetupState } from "../../../src/shared/delivery-setup.ts";
import { waitForFast } from "../../test/wait-for.ts";
import { mountPage } from "./workboard-page.test-support.ts";

const policy: DeliveryPolicy = {
  schemaVersion: 2,
  integrationMode: "direct_merge",
  targetBranch: "main",
  review: { required: false, reviewer: "both", independent: false, maxRounds: 5 },
  integration: { execution: "manual", trigger: "explicit", handoff: "staged" },
  cleanup: { afterIntegration: "manual" },
  pullRequest: { merge: "manual", method: "merge" },
};

const setupRequired: DeliverySetupState = {
  workspaceId: "alpha",
  projectId: "aaaaaaaa-1111-4111-8111-111111111111",
  status: "setup_required",
  setupReason: "fresh",
  policy,
  revision: null,
  initialized: false,
  problems: [],
  statusCustom: "",
  canSave: true,
};

function openDashboardSettings(container: Element) {
  const item = [...container.querySelectorAll<HTMLButtonElement>(
    ".factory-settings-menu button[role=menuitem]",
  )].find((button) => button.textContent?.trim() === "Dashboard settings");
  item?.click();
}

/** The page opens on General; delivery assertions need its own tab (ob-3i5.110.31). */
async function openDeliveryTab(container: Element) {
  openDashboardSettings(container);
  await waitForFast(() =>
    expect(container.querySelector(".factory-settings-page h1")?.textContent)
      .toBe("Dashboard settings"));
  const selected = container.querySelector(
    '.factory-settings-page [role="tab"][aria-selected="true"]',
  );
  expect(selected?.textContent?.trim()).toBe("General");
  const delivery = [...container.querySelectorAll<HTMLButtonElement>(
    '.factory-settings-page [role="tab"]',
  )].find((tab) => tab.textContent?.trim() === "Delivery");
  expect(delivery).toBeTruthy();
  delivery!.click();
  await waitForFast(() =>
    expect(container.querySelector("#factory-dashboard-settings-delivery")).not.toBeNull());
}

describe("first-open delivery setup", () => {
  it("keeps a read-only board usable and reports setup", async () => {
    const page = mountPage({
      connected: true,
      options: {
        canWrite: false,
        requestTransport: { request: async (method) => method === "factory.cards.list" ? { cards: [], boards: [], statuses: [] } : {} },
        stores: { list: async () => [{ id: "alpha" }], select: vi.fn() },
        delivery: { read: async () => ({ ...setupRequired, canSave: false }), save: vi.fn() },
      },
    });
    await waitForFast(() => expect(page.factory.state.loaded).toBe(true));
    expect(page.container.querySelector(".factory-delivery-setup")).toBeNull();
    expect(page.container.querySelector(".factory")).not.toBeNull();
  });

  it("does not render a seeding warning inline", async () => {
    const page = mountPage({
      connected: true,
      options: {
        canWrite: false,
        requestTransport: { request: async (method) => method === "factory.cards.list" ? { cards: [], boards: [], statuses: [] } : {} },
        stores: { list: async () => [{ id: "alpha" }], select: vi.fn() },
        delivery: {
          read: async () => ({
            ...setupRequired,
            canSave: false,
            seedingReason: "delivery defaults not seeded: writes disabled",
          }),
          save: vi.fn(),
        },
      },
    });
    await waitForFast(() => expect(page.factory.state.loaded).toBe(true));
    expect(page.container.querySelector(".factory-delivery-setup")).toBeNull();
    expect(page.container.querySelector(".factory")).not.toBeNull();
  });

  it("saves the store-global policy through the authorized setup flow", async () => {
    const save = vi.fn(async () => ({ ...setupRequired, status: "ready" as const, initialized: true }));
    const page = mountPage({
      connected: true,
      options: {
        canWrite: true,
        requestTransport: { request: async (method) => method === "factory.cards.list" ? { cards: [], boards: [], statuses: [] } : {} },
        stores: { list: async () => [{ id: "alpha" }], select: vi.fn() },
        delivery: { read: async () => setupRequired, save },
      },
    });
    await waitForFast(() => expect(page.factory.state.loaded).toBe(true));
    await openDeliveryTab(page.container);
    page.container.querySelector<HTMLFormElement>(".factory-delivery-form")!.requestSubmit();
    await waitForFast(() => expect(save).toHaveBeenCalledTimes(1));
    expect(save).toHaveBeenCalledWith(policy, null);
    await waitForFast(() => expect(page.container.querySelector(".factory-delivery-setup")).toBeNull());
  });

  it("opens from the board settings callback while delivery is ready", async () => {
    const save = vi.fn();
    const page = mountPage({
      connected: true,
      options: {
        canWrite: true,
        requestTransport: { request: async (method) => method === "factory.cards.list" ? { cards: [], boards: [], statuses: [] } : {} },
        stores: { list: async () => [{ id: "alpha" }], select: vi.fn() },
        delivery: {
          read: async () => ({ ...setupRequired, status: "ready", initialized: true }),
          save,
        },
      },
    });
    await waitForFast(() => expect(page.factory.state.loaded).toBe(true));
    openDashboardSettings(page.container);
    await waitForFast(() =>
      expect(page.container.querySelector(".factory-settings-page h1")?.textContent)
        .toBe("Dashboard settings"));
    expect(save).not.toHaveBeenCalled();
  });

  it("opens read-only when the page cannot write", async () => {
    const save = vi.fn();
    const page = mountPage({
      connected: true,
      options: {
        canWrite: false,
        requestTransport: { request: async (method) => method === "factory.cards.list" ? { cards: [], boards: [], statuses: [] } : {} },
        stores: { list: async () => [{ id: "alpha" }], select: vi.fn() },
        delivery: { read: async () => setupRequired, save },
      },
    });
    await waitForFast(() => expect(page.factory.state.loaded).toBe(true));
    await openDeliveryTab(page.container);
    expect(page.container.querySelector<HTMLInputElement>(
      ".factory-dashboard-settings input.settings-input",
    )?.closest<HTMLFieldSetElement>("fieldset")?.disabled).toBe(true);
    expect(page.container.querySelector<HTMLButtonElement>(
      '.factory-dashboard-settings button[type="submit"]',
    )).toBeNull();
    expect(save).not.toHaveBeenCalled();
  });

  it("opens read-only when the loaded delivery policy cannot be saved", async () => {
    const page = mountPage({
      connected: true,
      options: {
        canWrite: true,
        requestTransport: { request: async (method) => method === "factory.cards.list" ? { cards: [], boards: [], statuses: [] } : {} },
        stores: { list: async () => [{ id: "alpha" }], select: vi.fn() },
        delivery: {
          read: async () => ({ ...setupRequired, canSave: false }),
          save: vi.fn(),
        },
      },
    });
    await waitForFast(() => expect(page.factory.state.loaded).toBe(true));
    openDashboardSettings(page.container);
    await waitForFast(() => expect(page.container.querySelector(".factory-dashboard-settings")).not.toBeNull());
    expect(page.container.querySelector<HTMLButtonElement>(
      '.factory-dashboard-settings button[type="submit"]',
    )).toBeNull();
    expect(page.container.querySelector(".factory-dashboard-settings__read-only")).not.toBeNull();
  });

  it("shows a delivery load error without crashing before state is loaded", async () => {
    const page = mountPage({
      connected: true,
      options: {
        canWrite: true,
        requestTransport: { request: async (method) => method === "factory.cards.list" ? { cards: [], boards: [], statuses: [] } : {} },
        stores: { list: async () => [{ id: "alpha" }], select: vi.fn() },
        delivery: {
          read: async () => { throw new Error("delivery unavailable"); },
          save: vi.fn(),
        },
      },
    });
    await waitForFast(() => expect(page.factory.state.loaded).toBe(true));
    expect(page.container.querySelector(".factory-delivery-setup")).toBeNull();
    expect(page.container.querySelector(".factory")).not.toBeNull();
    await openDeliveryTab(page.container);
    await waitForFast(() => expect(page.container.querySelector(".factory-dashboard-settings")?.textContent)
      .toContain("delivery unavailable"));
    expect(page.container.querySelector(".factory-dashboard-settings [role=alert]")).not.toBeNull();
  });

  it("populates the open dialog when a pending delivery read completes", async () => {
    let resolveRead: ((state: DeliverySetupState) => void) | undefined;
    const pendingRead = new Promise<DeliverySetupState>((resolve) => {
      resolveRead = resolve;
    });
    const page = mountPage({
      connected: true,
      options: {
        canWrite: true,
        requestTransport: { request: async (method) => method === "factory.cards.list" ? { cards: [], boards: [], statuses: [] } : {} },
        stores: { list: async () => [{ id: "alpha" }], select: vi.fn() },
        delivery: { read: async () => pendingRead, save: vi.fn() },
      },
    });
    await waitForFast(() => expect(page.factory.state.loaded).toBe(true));
    openDashboardSettings(page.container);
    await waitForFast(() =>
      expect(page.container.querySelector(".factory-settings-page h1")?.textContent)
        .toBe("Dashboard settings"));
    const deliveryTab = [...page.container.querySelectorAll<HTMLButtonElement>(
      '.factory-settings-page [role="tab"]',
    )].find((tab) => tab.textContent?.trim() === "Delivery");
    expect(deliveryTab).toBeTruthy();
    deliveryTab!.click();
    await waitForFast(() => expect(page.container.querySelector(".factory-dashboard-settings")?.textContent)
      .toContain("Delivery settings are loading"));
    resolveRead?.(setupRequired);
    await waitForFast(() => expect(page.container.querySelector<HTMLInputElement>(
      ".factory-dashboard-settings input.settings-input",
    )?.value).toBe("main"));
  });

  it("keeps a busy policy read silent without hiding the board", async () => {
    const read = vi.fn()
      .mockRejectedValueOnce(Object.assign(new Error("The board is busy; retrying"), { code: "BUSY" }))
      .mockResolvedValue(setupRequired);
    const page = mountPage({
      connected: true,
      options: {
        canWrite: false,
        requestTransport: {
          request: async (method) => method === "factory.cards.list"
            ? { cards: [], boards: [], statuses: [] }
            : {},
        },
        stores: { list: async () => [{ id: "alpha" }], select: vi.fn() },
        delivery: { read, save: vi.fn() },
      },
    });

    await waitForFast(() => expect(page.factory.state.loaded).toBe(true));
    await waitForFast(() => expect(read).toHaveBeenCalledTimes(2));
    expect(page.container.querySelector(".factory-delivery-setup")).toBeNull();
    expect(page.container.querySelector(".factory")).not.toBeNull();
  });

});
