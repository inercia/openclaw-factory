import "../../test/dom.setup.ts";
import { describe, expect, it } from "vitest";
import { createFactoryCard } from "../../lib/workboard/test/index-helpers.ts";
import { createFactoryView } from "./view.test-support.ts";

const CARD_ID = "ob-card-152";

function ticketMetadata(parentId?: string) {
  return {
    tickets: {
      status: "open",
      type: "task",
      ...(parentId ? { parentId } : {}),
      dependencyCount: 0,
      dependentCount: 0,
      commentCount: 0,
    },
  };
}

describe("Factory card ID", () => {
  for (const viewMode of ["board", "list"] as const) {
    it(`keeps an ID-only reference row in ${viewMode} view`, () => {
      const { state, container, renderView } = createFactoryView();
      state.viewMode = viewMode;
      state.cards = [
        createFactoryCard({
          id: CARD_ID,
          title: "A useful ticket title",
          metadata: ticketMetadata(),
        }),
      ];

      renderView();

      const card = container.querySelector<HTMLElement>(".factory-card");
      const title = card?.querySelector<HTMLElement>(
        viewMode === "list" ? ".factory-list-row__title" : ".factory-card__title",
      );
      const row = title?.nextElementSibling;
      const id = row?.querySelector<HTMLElement>(".factory-card__id");

      expect(row?.classList.contains("factory-card__reference-row")).toBe(true);
      expect(row?.children).toHaveLength(1);
      expect(id?.classList.contains("factory-card__id")).toBe(true);
      expect(id?.textContent).toBe(CARD_ID);
    });

    it(`places the ID before the cross-column parent in ${viewMode} view`, () => {
      const parentId = "ob-parent-with-a-long-reference-id";
      const childId = "ob-child-with-a-long-reference-id";
      const { state, container, renderView } = createFactoryView();
      state.viewMode = viewMode;
      state.cards = [
        createFactoryCard({
          id: parentId,
          title: "Parent in another column",
          status: "in_progress",
          metadata: ticketMetadata(),
        }),
        createFactoryCard({
          id: childId,
          title: "Child ticket",
          metadata: ticketMetadata(parentId),
        }),
      ];

      renderView();

      const card = container.querySelector<HTMLElement>(
        `.factory-column__item[data-card-id="${childId}"] .factory-card`,
      );
      const row = card?.querySelector<HTMLElement>(".factory-card__reference-row");
      const references = row?.children;
      const id = references?.[0] as HTMLElement | undefined;
      const parent = references?.[1] as HTMLElement | undefined;

      expect(references).toHaveLength(2);
      expect(id?.classList.contains("factory-card__id")).toBe(true);
      expect(id?.classList.contains("factory-truncate")).toBe(true);
      expect(id?.textContent).toBe(childId);
      expect(parent?.classList.contains("factory-card__parent-marker")).toBe(true);
      expect(parent?.classList.contains("factory-truncate")).toBe(true);
      expect(parent?.textContent).toBe(`Child of ${parentId}`);
      expect(parent?.getAttribute("title")).toBe(`Child of ${parentId}`);
    });
  }
});
