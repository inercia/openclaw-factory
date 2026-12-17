// @vitest-environment node
import "../../test/host.setup.ts";
import { expect, it } from "vitest";
import { refreshFactory } from "../workboard/loading.ts";
import { getFactoryState } from "../workboard/runtime.ts";
import { createFactoryTestClient } from "../workboard/test/index-helpers.ts";

it("asks the store for a fresh snapshot on a manual refresh, not a poll view", async () => {
  const host = {};
  const client = createFactoryTestClient({ "factory.cards.list": { cards: [], boards: [] } });

  expect(await refreshFactory({ host, client, source: "manual" })).toBe(true);

  // The transport only forces a gateway re-read when the list call asks for it;
  // without this the card can show a snapshot captured before an assignment
  // made outside the board (ob-3i5.66).
  expect(client.request.mock.calls[0]).toEqual(["factory.cards.list", { refresh: true }]);
  expect(getFactoryState(host).loaded).toBe(true);
});

it("keeps the last delivery policy when a secondary policy read is busy", async () => {
  const host = {};
  const state = getFactoryState(host);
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
  const prior = state.deliveryPolicy;
  const client = createFactoryTestClient({
    "factory.cards.list": {
      cards: [],
      boards: [],
      deliveryError: { code: "BUSY", message: "The board is busy; retrying" },
    },
  });

  expect(await refreshFactory({ host, client, source: "live" })).toBe(true);
  expect(state.deliveryPolicy).toBe(prior);
  expect(state.deliveryPolicyError).toBe("The board is busy; retrying");
});
