// @vitest-environment node
import "../../test/host.setup.ts";
import { createDeferred } from "openclaw/plugin-sdk/concurrency-runtime";
import { expect, it } from "vitest";

import { updateFactoryCardProperties } from "./mutations.ts";
import { getFactoryState } from "./runtime.ts";
import { createFactoryCard, createFactoryTestClient } from "./test/index-helpers.ts";

function setup(responses: Parameters<typeof createFactoryTestClient>[0]) {
  const host = {};
  const client = createFactoryTestClient(responses);
  const state = getFactoryState(host);
  const card = createFactoryCard({ id: "ob-1", title: "Old title", status: "open" });
  state.cards = [card];
  return { ctx: { host, client }, state, card };
}

it("shows the optimistic value before bd answers and keeps the confirmed one", async () => {
  const deferred = createDeferred<unknown>();
  const { ctx, state, card } = setup(() => deferred.promise);

  const pending = updateFactoryCardProperties({
    ...ctx,
    card,
    patch: { title: "New title" },
  });
  await Promise.resolve();

  // The person sees the new title while the write is still in flight.
  expect(state.cards[0]?.title).toBe("New title");
  expect(state.busyCardIds.has(card.id)).toBe(true);

  deferred.resolve({ card: { ...card, title: "New title", updatedAt: 2 } });
  await expect(pending).resolves.toBe(true);
  expect(state.cards[0]?.title).toBe("New title");
  expect(state.busyCardIds.size).toBe(0);
});

it("rolls back to the observed card when the write is rejected", async () => {
  const { ctx, state, card } = setup(() =>
    Promise.reject(new Error("bd refused the update")),
  );

  const result = await updateFactoryCardProperties({
    ...ctx,
    card,
    patch: { title: "New title", priority: "high" },
  });

  expect(result).toBe(false);
  expect(state.cards[0]?.title).toBe("Old title");
  expect(state.cards[0]?.priority).toBe(card.priority);
  expect(state.error).toContain("bd refused the update");
  expect(state.busyCardIds.size).toBe(0);
});

it("keeps the value the store accepted when the write's card is missing", async () => {
  // The transport answers without a card when a landed write's follow-up read
  // fails. That is not a failed write: reverting here would show the old
  // assignee while the store holds the new one.
  const { ctx, state, card } = setup((method) =>
    method === "factory.cards.update"
      ? Promise.resolve({ card: null })
      : Promise.resolve({
          cards: [{ ...card, agentId: "writer", updatedAt: 2 }],
          statuses: ["open", "closed"],
        }),
  );

  const result = await updateFactoryCardProperties({
    ...ctx,
    card,
    patch: { agentId: "writer" },
  });

  expect(result).toBe(true);
  // The canonical reload carries the persisted assignee, not a reverted one.
  expect(state.cards[0]?.agentId).toBe("writer");
  expect(state.mutationReadiness).toBe("ready");
  expect(state.error).toBeNull();
});

it("joins an identical write while the first is still pending", async () => {
  const deferred = createDeferred<unknown>();
  const { ctx, state, card } = setup(() => deferred.promise);

  const first = updateFactoryCardProperties({ ...ctx, card, patch: { title: "First" } });
  await Promise.resolve();
  const second = updateFactoryCardProperties({
    ...ctx,
    card,
    patch: { title: "Second" },
  });
  await Promise.resolve();

  // One request: the duplicate intent shares the in-flight promise.
  expect(ctx.client.request).toHaveBeenCalledTimes(1);
  expect(state.cards[0]?.title).toBe("First");

  deferred.resolve({ card: { ...card, title: "First", updatedAt: 2 } });
  await expect(first).resolves.toBe(true);
  await expect(second).resolves.toBe(true);
  expect(ctx.client.request).toHaveBeenCalledTimes(1);
  expect(state.busyCardIds.size).toBe(0);
});

it("reports a conflicting write instead of sending it", async () => {
  const deferred = createDeferred<unknown>();
  const { ctx, state, card } = setup(() => deferred.promise);

  const first = updateFactoryCardProperties({ ...ctx, card, patch: { title: "First" } });
  await Promise.resolve();
  const second = await updateFactoryCardProperties({
    ...ctx,
    card,
    patch: { priority: "high" },
  });

  // A different intent is not merged into the running write: it is refused and
  // the operator is told which action owns the ticket.
  expect(second).toBe(false);
  expect(ctx.client.request).toHaveBeenCalledTimes(1);
  expect(state.error).toContain("is already saving");
  expect(state.cards[0]?.priority).toBe(card.priority);

  deferred.resolve({ card: { ...card, title: "First", updatedAt: 2 } });
  await expect(first).resolves.toBe(true);
  expect(state.busyCardIds.size).toBe(0);
});
