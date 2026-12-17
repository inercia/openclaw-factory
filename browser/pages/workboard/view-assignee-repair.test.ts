import "../../test/dom.setup.ts";
import { createComponent, render } from "@solidjs/web";
import { flush } from "solid-js";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { AssigneeRepair } from "./view-assignee-repair.tsx";
import { createLoadedFactoryState, createFactoryRenderProps } from "./view.test-support.ts";
import { createFactoryCard } from "../../lib/workboard/test/index-helpers.ts";
import { waitForFast } from "../../test/wait-for.ts";

afterEach(() => vi.restoreAllMocks());
function mount(options: { enabled?: boolean; bulk?: boolean; statuses?: string[] } = {}) {
  const { host, state } = createLoadedFactoryState();
  state.workspaceId = "alpha";
  const raw = "writer-task-20261118";
  const cards = [createFactoryCard({ id: "fx-1", agentId: raw }), createFactoryCard({ id: "fx-2", agentId: raw })];
  const onRefresh = vi.fn();
  let index = 0;
  const requestGateway = vi.fn(async () => ({ result: { status: options.statuses?.[index++] ?? "repaired" } }));
  const factory = createFactoryRenderProps(host, {
    canWrite: true, canRepairAssignees: options.enabled !== false, requestGateway, onRefresh,
    agentsList: { defaultId: "writer", agents: [{ id: "writer" }] },
  });
  const container = document.createElement("div");
  document.body.append(container);
  const dispose = render(() => createComponent(AssigneeRepair, {
    factory, cards: options.bulk ? cards : [cards[0]!], bulk: options.bulk,
  }), container);
  onTestFinished(() => { dispose(); container.remove(); });
  flush();
  return { container, requestGateway, onRefresh, raw };
}

it("registers no repair control when disabled", () => {
  const h = mount({ enabled: false });
  expect(h.container.querySelector("button")).toBeNull();
  expect(h.requestGateway).not.toHaveBeenCalled();
});

it("does not write when confirmation is declined", () => {
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  const h = mount();
  h.container.querySelector("button")!.click();
  expect(confirm).toHaveBeenCalledWith(expect.stringContaining("fx-1: " + h.raw + " → writer"));
  expect(h.requestGateway).not.toHaveBeenCalled();
});

it("sends exactly the observed assignee and issue confirmation", async () => {
  vi.spyOn(window, "confirm").mockReturnValue(true);
  const h = mount();
  h.container.querySelector("button")!.click();
  await waitForFast(() => expect(h.container.textContent).toContain("fx-1: repaired"));
  expect(h.requestGateway).toHaveBeenCalledExactlyOnceWith("factory.write.issue.repairAssignee", {
    workspaceId: "alpha", issueId: "fx-1", expectedAssignee: h.raw, confirmation: "fx-1",
  });
  expect(h.onRefresh).toHaveBeenCalledOnce();
});

it("reports busy and conflict bulk results without retrying", async () => {
  vi.spyOn(window, "confirm").mockReturnValue(true);
  const h = mount({ bulk: true, statuses: ["busy", "conflict"] });
  expect(h.container.textContent).toContain("Repair detected assignees");
  h.container.querySelector("button")!.click();
  await waitForFast(() => expect(h.container.textContent).toContain("fx-2: conflict"));
  expect(h.container.textContent).toContain("fx-1: busy");
  expect(h.requestGateway).toHaveBeenCalledTimes(2);
});
