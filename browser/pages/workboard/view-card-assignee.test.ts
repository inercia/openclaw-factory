import "../../test/dom.setup.ts";
import { expectDefined } from "@openclaw/normalization-core";
import { describe, expect, it } from "vitest";
import type { ControlUiAgentPickerProps } from "openclaw/plugin-sdk/control-ui";
import {
  createFactoryCard,
  createFactoryTestClient,
} from "../../lib/workboard/test/index-helpers.ts";
import { waitForFast } from "../../test/wait-for.ts";
import { createFactoryView, requireButton } from "./view.test-support.ts";

const agentsList = {
  defaultId: "main",
  agents: [{ id: "main" }, { id: "writer", name: "Writer" }],
};

function drawerAgentPicker(container: HTMLElement) {
  return expectDefined(
    container.querySelector<HTMLElement & ControlUiAgentPickerProps>(
      ".factory-detail__agent-picker [data-test-agent-picker]",
    ),
    "drawer agent picker",
  );
}

function openAssignmentDrawer(client: ReturnType<typeof createFactoryTestClient>) {
  const view = createFactoryView({ agentsList, client });
  const card = createFactoryCard({ id: "assign-fixture", title: "Assign me" });
  view.state.cards = [card];
  view.state.detailCardId = card.id;
  view.state.workspaceId = "openclaw-beads";
  view.renderView();
  return view;
}

describe("Factory card assignment", () => {
  for (const viewMode of ["board", "list"] as const) {
    it(`updates the assignee row without remounting in ${viewMode} view`, () => {
      const { state, container, renderView } = createFactoryView({ agentsList });
      state.viewMode = viewMode;
      const card = createFactoryCard({
        id: "assignment-fixture",
        title: "Assignment fixture",
      });
      state.cards = [card];
      renderView();

      const article = container.querySelector<HTMLElement>(".factory-card");
      expect(article).not.toBeNull();
      expect(article?.querySelector(".factory-card__session")).toBeNull();

      state.cards = [{ ...card, agentId: "writer", updatedAt: card.updatedAt + 1 }];
      renderView({ agentsList });
      expect(container.querySelector(".factory-card")).toBe(article);
      expect(article?.querySelector(".factory-card__session")?.textContent).toContain("Writer");
      expect(article?.querySelector(".factory-agent-avatar")).not.toBeNull();

      state.cards = [{ ...card, agentId: undefined, updatedAt: card.updatedAt + 2 }];
      renderView({ agentsList });
      expect(container.querySelector(".factory-card")).toBe(article);
      expect(article?.querySelector(".factory-card__session")).toBeNull();
    });
  }

  it("keeps the stored agent and offers a retry when the assignment is refused", async () => {
    let attempts = 0;
    const client = createFactoryTestClient((method) => {
      expect(method).toBe("factory.cards.update");
      attempts += 1;
      if (attempts === 1) {
        return Promise.reject(
          Object.assign(
            new Error("The store is busy; the change was not applied. Retry in a moment."),
            { code: "BUSY" },
          ),
        );
      }
      return Promise.resolve({
        card: createFactoryCard({
          id: "assign-fixture",
          title: "Assign me",
          agentId: "writer",
          updatedAt: 2,
        }),
      });
    });
    const view = openAssignmentDrawer(client);

    // The optimistic value is shown while the write is in flight.
    drawerAgentPicker(view.container).onSelect("writer");
    await waitForFast(() => expect(attempts).toBe(1));

    // Nothing was persisted: the drawer keeps the stored (empty) assignee and
    // says so, even though the optimistic patch briefly showed the new one.
    await waitForFast(() => expect(view.state.cards[0]?.agentId).toBeUndefined());
    expect(view.state.error).toContain("was not applied");
    const alert = expectDefined(
      view.container.querySelector<HTMLElement>(".factory-detail__property-error"),
      "assignment refusal",
    );
    expect(alert.textContent).toContain("The assignment was not saved");
    // A remounted picker cannot keep showing the value the store refused.
    expect(drawerAgentPicker(view.container).value).toBe("");

    requireButton(alert, "Retry").click();
    await waitForFast(() => expect(attempts).toBe(2));
    await waitForFast(() => expect(view.state.cards[0]?.agentId).toBe("writer"));
    await waitForFast(() =>
      expect(view.container.querySelector(".factory-detail__property-error")).toBeNull(),
    );
    expect(drawerAgentPicker(view.container).value).toBe("writer");
  });
});
