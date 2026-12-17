import "../../test/dom.setup.ts";
import { describe, expect, it, vi } from "vitest";
import {
  createFactoryCard,
  createFactoryTestClient,
} from "../../lib/workboard/test/index-helpers.ts";
import { waitForFast } from "../../test/wait-for.ts";
import { createFactoryView } from "./view.test-support.ts";

const DETAIL_ID = "card-1";

function detailIssue() {
  return {
    id: DETAIL_ID,
    title: "Open ticket",
    issueType: "task",
    status: "open",
    priority: 2,
    labels: [],
    dependencyCount: 4,
    dependentCount: 0,
    commentCount: 0,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    related: [
      { id: "card-parent", title: "Parent ticket", dependencyType: "parent-child" },
      { id: "card-blocker", title: "Blocker ticket", dependencyType: "blocks" },
      { id: "card-conditional", title: "Conditional blocker", dependencyType: "conditional-blocks" },
      { id: "card-related", title: "Related ticket", dependencyType: "related" },
      { id: "card-relates-to", title: "Relates-to ticket", dependencyType: "relates-to" },
      { id: "card-legacy", title: "Legacy ticket" },
      { id: "card-custom", title: "Custom ticket", dependencyType: "duplicates" },
    ],
  };
}

/**
 * The drawer reads the body and each relation's status through the same client,
 * so the fake answers by issue id and keeps the relation rows independent of
 * the status pills.
 */
function setup() {
  const issue = detailIssue();
  const client = createFactoryTestClient((method, params) => {
    if (method !== "factory.cards.get") return undefined;
    const issueId = (params as { issueId?: string }).issueId;
    if (issueId === DETAIL_ID) return { issue };
    const related = issue.related.find((entry) => entry.id === issueId);
    return {
      issue: {
        ...issue,
        id: issueId,
        title: related?.title ?? "Related ticket",
        related: [],
      },
    };
  });
  const view = createFactoryView({ client });
  const card = createFactoryCard({ id: DETAIL_ID, title: "Open ticket" });
  view.state.cards = [card];
  view.state.detailCardId = DETAIL_ID;
  view.renderView();
  return { ...view, client };
}

function relationRows(container: HTMLElement): HTMLButtonElement[] {
  return Array.from(
    container.querySelectorAll<HTMLButtonElement>(
      ".factory-detail__relations .factory-detail__child",
    ),
  );
}

function kindIcon(row: HTMLButtonElement): HTMLElement {
  const icon = row.querySelector<HTMLElement>(".factory-detail__child-relation");
  if (!icon) throw new Error("relation row lacks a kind icon");
  return icon;
}

describe("ticket viewer relations", () => {
  it("shows each known relation kind with an icon, tooltip and accessible name", async () => {
    const { container } = setup();
    await waitForFast(() => expect(relationRows(container)).toHaveLength(7));
    const [parent, blocker, conditional, related, relatesTo] = relationRows(container);

    for (const [row, kind, label, id] of [
      [parent, "parent-child", "Parent of this ticket", "card-parent"],
      [blocker, "blocks", "Blocks this ticket", "card-blocker"],
      [conditional, "conditional-blocks", "Conditionally blocks this ticket", "card-conditional"],
      [related, "related", "Related to this ticket", "card-related"],
      [relatesTo, "relates-to", "Relates to this ticket", "card-relates-to"],
    ] as const) {
      expect(row).toBeDefined();
      const icon = kindIcon(row!);
      expect(icon.classList.contains(`factory-detail__child-relation--${kind}`)).toBe(true);
      expect(icon.getAttribute("title")).toBe(label);
      expect(icon.querySelector('[role="tooltip"]')?.textContent).toBe(label);
      expect(icon.querySelector('[role="tooltip"]')?.getAttribute("popover")).toBe("manual");
      expect(icon.querySelector("svg")).not.toBeNull();
      expect(row!.getAttribute("aria-label")).toContain(label);
      // The row keeps the information it had before the kind was added.
      expect(row!.querySelector(".factory-detail__child-title")?.textContent).toBeTruthy();
      expect(row!.querySelector(".factory-detail__child-id")?.textContent).toBe(id);
    }
  });

  it("marks missing and unfamiliar kinds as unknown without borrowing a specific icon", async () => {
    const { container } = setup();
    await waitForFast(() => expect(relationRows(container)).toHaveLength(7));
    const [, , , , , legacy, custom] = relationRows(container);

    for (const [row, expected] of [
      [legacy, "Related to this ticket (kind: unknown)"],
      [custom, "Related to this ticket (kind: duplicates)"],
    ] as const) {
      const icon = kindIcon(row!);
      expect(icon.classList.contains("factory-detail__child-relation--unknown")).toBe(true);
      expect(icon.classList.contains("factory-detail__child-relation--blocks")).toBe(false);
      expect(icon.classList.contains("factory-detail__child-relation--parent-child")).toBe(false);
      expect(icon.getAttribute("title")).toBe(expected);
      expect(icon.querySelector('[role="tooltip"]')?.textContent).toBe(expected);
      expect(row!.getAttribute("aria-label")).toContain(expected);
    }
  });

  it("keeps a relation row navigable", async () => {
    const { container, state } = setup();
    await waitForFast(() => expect(relationRows(container)).toHaveLength(7));
    const blocker = relationRows(container)[1]!;

    blocker.click();

    await waitForFast(() => expect(state.detailCardId).toBe("card-blocker"));
  });

  it("opens the same relation tooltip from keyboard focus and pointer hover", async () => {
    const { container } = setup();
    await waitForFast(() => expect(relationRows(container)).toHaveLength(7));
    const row = relationRows(container)[0]!;
    const tooltip = kindIcon(row).querySelector<HTMLElement>('[role="tooltip"]')!;
    const show = vi.spyOn(tooltip, "showPopover").mockImplementation(() => {});

    row.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    expect(show).toHaveBeenCalledTimes(1);

    show.mockClear();
    row.dispatchEvent(new Event("pointerleave", { bubbles: true }));
    row.dispatchEvent(new Event("pointerenter", { bubbles: true }));
    await waitForFast(() => expect(show).toHaveBeenCalledTimes(1));
  });
});
