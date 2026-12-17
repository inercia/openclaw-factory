import "../../test/dom.setup.ts";
import { flush } from "solid-js";
import { describe, expect, it, vi } from "vitest";

import { createFactoryCard, createFactoryTestClient } from "../../lib/workboard/test/index-helpers.ts";
import { waitForFast } from "../../test/wait-for.ts";
import { createFactoryView } from "./view.test-support.ts";

describe("delivery busy state", () => {
  it("keeps loaded evidence on screen while a read retries and recovers", async () => {
    const card = createFactoryCard({ status: "in_review" });
    let served = "1111111111111111111111111111111111111111";
    let injectBusy = false;
    const client = createFactoryTestClient((method) => {
      if (method === "factory.cards.deliveryStatus") {
        // One busy answer, then the next read serves the recovered source. Only
        // the evidence panel retries; the card action does not poll.
        if (injectBusy) {
          injectBusy = false;
          served = "2222222222222222222222222222222222222222";
          throw Object.assign(new Error("The board is busy; retrying"), { code: "BUSY" });
        }
        return {
          headSha: served,
          blockers: [],
          diagnostics: [],
          legacy: false,
        };
      }
      if (method === "factory.cards.get") return card;
      if (method === "factory.cards.comments") return [];
      return {};
    });
    const { state, container, renderView } = createFactoryView({ client });
    state.cards = [card];
    state.detailCardId = card.id;
    state.deliveryPolicy = {
      status: "initialized",
      policy: {
        integrationMode: "direct_merge",
        targetBranch: "main",
        review: { required: false, reviewer: "either", independent: false },
        cleanup: { afterIntegration: "manual" },
        integration: { execution: "manual", trigger: "explicit" },
      },
    };
    renderView();
    await waitForFast(() => expect(container.textContent).toContain("111111111111"));

    injectBusy = true;
    vi.useFakeTimers();
    try {
      state.cards = [{ ...card, updatedAt: card.updatedAt + 1 }];
      renderView();
      await Promise.resolve();
      await Promise.resolve();
      flush();
      expect(container.textContent).toContain("Delivery status is busy; retrying");
      expect(container.textContent).toContain("111111111111");
      expect(state.cards).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(2_000);
      flush();
      expect(container.textContent).toContain("222222222222");
    } finally {
      vi.useRealTimers();
    }
  });
});
