import "../../test/dom.setup.ts";
import { expectDefined } from "@openclaw/normalization-core";
import { expect, it } from "vitest";
import {
  createFactoryCard,
  createFactoryTestClient,
} from "../../lib/workboard/test/index-helpers.ts";
import { waitForFast } from "../../test/wait-for.ts";
import {
  buttonByLabel,
  createFactoryView,
  openCardMenu,
  toast,
} from "./view.test-support.ts";

it("shows a refused reclassification message without losing the no-checkout draft", async () => {
  const message =
    "Close this non-code ticket and file a code ticket before changing its checkout metadata.";
  const card = createFactoryCard({
    title: "Investigate the host",
    status: "in_progress",
    metadata: {
      tickets: {
        status: "in_progress",
        type: "task",
        integrationChoice: "none",
        dependencyCount: 0,
        dependentCount: 0,
        commentCount: 0,
      },
    },
  });
  const client = createFactoryTestClient(async () => {
    throw new Error(message);
  });
  const { state, container, renderView } = createFactoryView({ client });
  state.cards = [card];
  renderView();
  const menu = openCardMenu(container.querySelector(".factory-card")!);
  expectDefined(buttonByLabel(menu, "Edit ticket"), "Edit ticket").click();
  renderView();
  state.draftTitle = "Investigate the host and preserve the draft";
  state.draftRepository = "/srv/openclaw-factory";
  renderView();
  container
    .querySelector<HTMLFormElement>(".factory-draft")!
    .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  await waitForFast(() => expect(state.error).toContain(message));
  renderView();
  expect(state.draftOpen).toBe(true);
  expect(state.draftTitle).toBe("Investigate the host and preserve the draft");
  expect(state.draftRepository).toBe("/srv/openclaw-factory");
  expect(toast(container.querySelector("[data-test-dialog]")!)?.textContent).toContain(message);
  expect(client.request).toHaveBeenCalledWith(
    "factory.cards.update",
    expect.objectContaining({
      patch: expect.objectContaining({ repository: "/srv/openclaw-factory" }),
    }),
  );
});
