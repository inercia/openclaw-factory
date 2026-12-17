import { describe, expect, it } from "vitest";
import "../../test/dom.setup.ts";
import { boardRequirementState } from "../../lib/workboard/requirement-state.ts";
import { createFactoryCard, createFactoryTestClient } from "../../lib/workboard/test/index-helpers.ts";
import { waitForFast } from "../../test/wait-for.ts";
import { buttonByLabel, createFactoryView } from "./view.test-support.ts";

const BULK = "factory.cards.deliveryRequirements.bulk";
const SINGLE = "factory.cards.deliveryRequirements";

type Request = { method: string; params: unknown };

function card(id: string, updatedAt = 1, overrides: Record<string, unknown> = {}) {
  return createFactoryCard({
    id,
    title: `Ticket ${id}`,
    status: "open",
    updatedAt,
    ...(Object.keys(overrides).length > 0 ? { metadata: overrides as never } : {}),
  });
}

function entry(id: string, extras: Record<string, unknown> = {}) {
  return {
    issueId: id,
    policy: "initialized",
    overrides: {},
    board: {},
    requirements: { verification: true, integration: true, review: false, mode: "direct_merge" },
    ...extras,
  };
}

/** A client that answers a bulk read with one entry per requested id. */
function bulkClient(requests: Request[], answer: (id: string) => unknown = (id) => entry(id)) {
  return createFactoryTestClient((method, params) => {
    requests.push({ method, params });
    if (method !== BULK) return undefined;
    const ids = (params as { ids: string[] }).ids;
    return {
      byIssueId: Object.fromEntries(ids.map((id) => [id, answer(id)])),
    };
  });
}

describe("board requirement loading", () => {
  it("reads the visible open cards in one bulk call and never per card", async () => {
    const requests: Request[] = [];
    const client = bulkClient(requests);
    const { state, host, renderView } = createFactoryView({ client, canWrite: true });
    state.cards = [card("ob-1"), card("ob-2"), card("ob-3"), card("ob-4")];
    state.cards[3]!.status = "closed";
    renderView();

    await waitForFast(() => {
      expect(requests.filter((request) => request.method === BULK)).toHaveLength(1);
    });
    const bulk = requests.filter((request) => request.method === BULK);
    expect(bulk[0]?.params).toEqual({ ids: ["ob-1", "ob-2", "ob-3"] });
    expect(requests.some((request) => request.method === SINGLE)).toBe(false);
    expect([...boardRequirementState(host).settings().keys()]).toEqual(["ob-1", "ob-2", "ob-3"]);
  });

  it("falls back to one read per open card when the bulk read fails", async () => {
    const requests: Request[] = [];
    const client = createFactoryTestClient((method, params) => {
      requests.push({ method, params });
      if (method === BULK) throw new Error("BUSY");
      if (method === SINGLE) return entry((params as { id: string }).id);
      return undefined;
    });
    const { state, host, renderView } = createFactoryView({ client, canWrite: true });
    state.cards = [card("ob-1"), card("ob-2")];
    renderView();

    await waitForFast(() => {
      expect(boardRequirementState(host).status()).toBe("failed");
      const singles = requests.filter((request) => request.method === SINGLE);
      // The eager card menu falls back to its own read once.
      expect(singles.map((request) => (request.params as { id: string }).id)).toEqual(["ob-1"]);
    });
    // The failure is not retried: the fallback read is not repeated by a pass.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(requests.filter((request) => request.method === SINGLE)).toHaveLength(1);
  });

  it("keeps the completion label the bulk read resolves for a ticket with overrides", async () => {
    const requests: Request[] = [];
    const client = bulkClient(requests, (id) =>
      entry(id, {
        overrides: { requireIntegration: false },
        requirements: { verification: true, integration: false, review: false, mode: "direct_merge" },
      }),
    );
    const { state, renderView, container } = createFactoryView({ client, canWrite: true });
    state.cards = [card("ob-1", 1, { tickets: { requireIntegration: false } })];
    state.loaded = true;
    renderView();

    await waitForFast(() => {
      expect(buttonByLabel(container, "Complete")).not.toBeNull();
    });
    const closeActions = [...container.querySelectorAll("button")].filter(
      (button) => button.textContent?.trim() === "Close",
    );
    expect(closeActions).toHaveLength(0);
    expect(requests.some((request) => request.method === SINGLE)).toBe(false);
  });

  it("keeps Close when the ticket and the bulk answer still require integration", async () => {
    const requests: Request[] = [];
    const client = bulkClient(requests);
    const { state, renderView, container } = createFactoryView({ client, canWrite: true });
    state.cards = [card("ob-1", 1, { tickets: { requireIntegration: true } })];
    state.loaded = true;
    renderView();

    await waitForFast(() => {
      const closeActions = [...container.querySelectorAll("button")].filter(
        (button) => button.textContent?.trim() === "Close",
      );
      expect(closeActions).toHaveLength(1);
    });
    expect(buttonByLabel(container, "Complete")).toBeNull();
    expect(requests.some((request) => request.method === SINGLE)).toBe(false);
  });

  it("ignores a stale bulk answer when a newer revision already answered", async () => {
    const pending: { resolve: (value: unknown) => void; reject: (reason: unknown) => void }[] = [];
    const client = createFactoryTestClient((method) => {
      if (method !== BULK) return undefined;
      return new Promise((resolve, reject) => pending.push({ resolve, reject }));
    });
    const { state, host, renderView } = createFactoryView({ client, canWrite: true });
    state.cards = [card("ob-1", 1), card("ob-2", 1)];
    renderView();
    await waitForFast(() => expect(pending).toHaveLength(1));

    // A newer board revision changes a card while the first read is in flight.
    state.cards = [card("ob-1", 2), card("ob-2", 1), card("ob-3", 1)];
    renderView();
    await waitForFast(() => expect(pending).toHaveLength(2));

    pending[1]?.resolve({
      byIssueId: {
        "ob-1": entry("ob-1", { overrides: { requireIntegration: false } }),
        "ob-2": entry("ob-2", { overrides: { requireIntegration: false } }),
        "ob-3": entry("ob-3", { overrides: { requireIntegration: false } }),
      },
    });
    await waitForFast(() => expect(boardRequirementState(host).status()).toBe("ready"));

    // The older request settles last; its answer must not replace the newer one.
    pending[0]?.resolve({
      byIssueId: {
        "ob-1": entry("ob-1", { overrides: { requireIntegration: true } }),
        "ob-2": entry("ob-2", { overrides: { requireIntegration: true } }),
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    const settings = boardRequirementState(host).settings();
    expect(settings.get("ob-1")?.overrides).toEqual({ requireIntegration: false });
    expect(settings.size).toBe(3);
  });
});
