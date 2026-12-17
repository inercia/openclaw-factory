import "../../test/dom.setup.ts";
import { flush } from "solid-js";
import { describe, expect, it } from "vitest";
import {
  createFactoryCard,
  createFactoryTestClient,
} from "../../lib/workboard/test/index-helpers.ts";
import { waitForFast } from "../../test/wait-for.ts";
import { createFactoryView } from "./view.test-support.ts";

/**
 * One open drawer must not turn every snapshot refresh into another comments
 * read (ob-3i5.195): the drawer, its session heading and the card menu all ask
 * for the same thread, and the live refresh republishes the board every few
 * seconds. The read is keyed by the ticket's comments version, so a republish
 * with the same version costs nothing and all surfaces share one store read.
 */
describe("ticket detail comments read pressure", () => {
  const issue = {
    id: "card-1",
    title: "Open ticket",
    issueType: "task",
    status: "open",
    priority: 2,
    labels: [],
    description: "",
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    related: [],
  };

  function setup() {
    let commentCount = 1;
    const commentsCalls: string[] = [];
    const client = createFactoryTestClient((method) => {
      if (method === "factory.cards.get") return { issue };
      if (method === "factory.cards.comments") {
        commentsCalls.push(method);
        return {
          comments: [
            {
              id: `c-${commentCount}`,
              text: `Comment ${commentCount}`,
              createdAt: "2026-01-01T00:00:00Z",
              author: "human",
            },
          ],
        };
      }
      return {};
    });
    const view = createFactoryView({ client, canWrite: true });
    const card = createFactoryCard({
      id: "card-1",
      title: "Open ticket",
      notes: "",
      labels: [],
      metadata: { tickets: { commentCount } },
    });
    view.state.cards = [card];
    view.state.detailCardId = card.id;
    view.state.detailTab = "overview";
    view.renderView();
    return {
      view,
      card,
      commentsCalls,
      readCount: () => commentsCalls.length,
      bumpCommentVersion: () => {
        commentCount += 1;
        view.state.cards = [
          {
            ...card,
            updatedAt: card.updatedAt + 1,
            metadata: { tickets: { commentCount } },
          },
        ];
        view.renderView();
      },
    };
  }

  async function settle() {
    flush();
    await new Promise((resolve) => setTimeout(resolve, 20));
    flush();
  }

  it("reads the thread once while snapshot refreshes republish the board", async () => {
    const { view, card, readCount } = setup();
    await waitForFast(() => expect(readCount()).toBe(1));
    await settle();

    // The live refresh replaces the card array with fresh objects, same ticket.
    for (let refresh = 0; refresh < 5; refresh += 1) {
      view.state.cards = [{ ...card }];
      view.renderView();
      await settle();
    }

    expect(readCount()).toBe(1);
    expect(view.container.querySelector("#factory-detail-tab-progress")).not.toBeNull();
  });

  it("reads once more when the ticket's comments version changes", async () => {
    const { bumpCommentVersion, readCount, view } = setup();
    await waitForFast(() => expect(readCount()).toBe(1));
    await settle();

    bumpCommentVersion();
    await waitForFast(() => expect(readCount()).toBe(2));

    // A later republish of the new version does not read a third time.
    const calls = readCount();
    for (let refresh = 0; refresh < 3; refresh += 1) {
      view.renderView();
      await settle();
    }
    expect(readCount()).toBe(calls);
  });
});
