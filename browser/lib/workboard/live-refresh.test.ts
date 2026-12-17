import "../../test/host.setup.ts";
import { setTimeout as delay } from "node:timers/promises";
import { createDeferred } from "openclaw/plugin-sdk/concurrency-runtime";
// @vitest-environment node
import { afterEach, expect, it, vi } from "vitest";
import { waitForFast } from "../../test/wait-for.ts";
import { createFactoryCapability } from "./capability.ts";
import { normalizeFactoryChange } from "./change-payload.ts";
import {
  configureFactoryLiveRefresh,
  handleFactoryChanged,
  resumeFactoryLiveRefresh,
} from "./live-refresh.ts";
import { loadFactory } from "./loading.ts";
import { stopFactoryLiveRefresh, getFactoryState, subscribeFactory } from "./runtime.ts";
import { createFactoryCard, createFactoryTestClient } from "./test/index-helpers.ts";

const cardsResponse = (title?: string) => ({
  cards: title ? [createFactoryCard({ title })] : [],
  statuses: ["todo", "done"],
});

function setup(read: () => unknown = cardsResponse) {
  const host = {};
  const client = createFactoryTestClient((method) =>
    method === "factory.cards.list" ? read() : { tasks: [] },
  );
  configureFactoryLiveRefresh({ host, client });
  const listCalls = () =>
    client.request.mock.calls.filter(([method]) => method === "factory.cards.list").length;
  const waitForReads = (count = 1) => waitForFast(() => expect(listCalls()).toBe(count));
  return { host, client, state: getFactoryState(host), listCalls, waitForReads };
}

afterEach(() => vi.useRealTimers());

it("publishes read progress and completion through the owner's subscription", async () => {
  const result = createDeferred<unknown>();
  const host = createFactoryCapability();
  const state = host.state;
  const client = createFactoryTestClient(() => result.promise);
  const seen: Array<{ loading: boolean; title: string | undefined }> = [];
  const unsubscribe = host.subscribe(() =>
    seen.push({ loading: state.loading, title: state.cards[0]?.title }),
  );
  const pending = loadFactory({ host, client });
  expect(seen).toEqual([{ loading: true, title: undefined }]);
  result.resolve(cardsResponse("Admitted result"));
  await pending;
  expect(seen.at(-1)).toEqual({ loading: false, title: "Admitted result" });
  unsubscribe();
  const count = seen.length;
  await loadFactory({ host, client, force: true });
  expect(seen).toHaveLength(count);
});

it("validates the bounded invalidation payload", () => {
  const valid = { epoch: "epoch-a", revision: 1 };
  expect(normalizeFactoryChange(valid)).toEqual(valid);
  expect(normalizeFactoryChange({ ...valid, epoch: "" })).toBeNull();
  expect(normalizeFactoryChange({ ...valid, revision: 0 })).toBeNull();
  expect(normalizeFactoryChange({ ...valid, revision: Number.NaN })).toBeNull();
  expect(normalizeFactoryChange({ ...valid, cards: [] })).toBeNull();
  expect(normalizeFactoryChange({ ...valid, sessionsRevision: -1 })).toBeNull();
});

it("rereads canonical cards and ignores stale revisions", async () => {
  const { host, client, state, listCalls } = setup(() => cardsResponse("Updated elsewhere"));
  expect(handleFactoryChanged(host, { epoch: "epoch-a", revision: 2 })).toBe(true);
  await waitForFast(() => expect(state.cards[0]?.title).toBe("Updated elsewhere"));
  expect(handleFactoryChanged(host, { epoch: "epoch-a", revision: 1 })).toBe(false);
  expect(listCalls()).toBe(1);
  const diagnostics = "factory.cards.diagnostics.refresh";
  expect(client.request).not.toHaveBeenCalledWith(diagnostics, expect.anything());
});

it("coalesces revisions that arrive during a canonical read", async () => {
  const firstList = createDeferred<unknown>();
  let reads = 0;
  const { host, listCalls, waitForReads } = setup(() =>
    ++reads === 1 ? firstList.promise : cardsResponse(),
  );
  handleFactoryChanged(host, { epoch: "epoch-a", revision: 1 });
  await waitForReads();
  handleFactoryChanged(host, { epoch: "epoch-a", revision: 2 });
  handleFactoryChanged(host, { epoch: "epoch-a", revision: 3 });
  firstList.resolve(cardsResponse());

  await waitForReads(2);
  await Promise.resolve();
  expect(listCalls()).toBe(2);
});

it("defers during edits and resumes after the local draft closes", async () => {
  const onChange = vi.fn();
  const { host, client, state, waitForReads } = setup();
  subscribeFactory(host, onChange);
  Object.assign(state, { draftOpen: true, editingCardId: "card-1" });

  handleFactoryChanged(host, { epoch: "epoch-a", revision: 1 });
  await Promise.resolve();
  expect(client.request).not.toHaveBeenCalled();
  expect(onChange).not.toHaveBeenCalled();

  Object.assign(state, { draftOpen: false, editingCardId: null });
  resumeFactoryLiveRefresh(host);
  await waitForReads();
});

it("retries transient failures and treats a new epoch as authoritative", async () => {
  vi.useFakeTimers();
  const read = vi
    .fn()
    .mockRejectedValueOnce(new Error("temporarily unavailable"))
    .mockReturnValue(cardsResponse());
  const { host, client, listCalls, waitForReads } = setup(read);

  handleFactoryChanged(host, { epoch: "epoch-a", revision: 9 });
  await waitForReads();
  resumeFactoryLiveRefresh(host);
  configureFactoryLiveRefresh({ host, client });
  await Promise.resolve();
  expect(listCalls()).toBe(1);
  await vi.advanceTimersByTimeAsync(1000);
  expect(listCalls()).toBe(2);

  expect(handleFactoryChanged(host, { epoch: "epoch-b", revision: 1 })).toBe(true);
  await waitForReads(3);
  stopFactoryLiveRefresh(host);
});

it.each(["live", "direct"])("discards a %s read that completes after teardown", async (source) => {
  const list = createDeferred<unknown>();
  const { host, client, state, waitForReads } = setup(() => list.promise);
  const loading = source === "direct" ? loadFactory({ host, client, force: true }) : undefined;
  if (source === "live") {
    handleFactoryChanged(host, { epoch: "epoch-a", revision: 1 });
  }
  await waitForReads();
  stopFactoryLiveRefresh(host);
  list.resolve(cardsResponse("Must not apply"));
  await delay(0);
  if (loading) {
    await expect(loading).resolves.toBe(false);
  }
  expect(state.cards).toEqual([]);
  expect(state.loading).toBe(false);
});

it("retains cards on unchanged responses and still refreshes caller-scoped Sessions boards", async () => {
  const host = {};
  const state = getFactoryState(host);
  const revision = { epoch: "cards", revision: 1 };
  const card = createFactoryCard();
  const client = createFactoryTestClient({});
  const { request } = client;
  request.mockResolvedValueOnce({ cards: [card], boards: [], revision });
  request.mockResolvedValue({ unchanged: true, revision });
  await loadFactory({ host, client });
  await loadFactory({ host, client, force: true });
  expect(state.loaded).toBe(true);
  expect(state.cards).toEqual([card]);
  expect(request).toHaveBeenLastCalledWith("factory.cards.list", { sinceRevision: revision });
  configureFactoryLiveRefresh({ host, client });
  const change = { epoch: "cards", revision: 2, cardsRevision: 1 };
  expect(handleFactoryChanged(host, change)).toBe(false);
  const refresh = vi.fn(async () => true);
  configureFactoryLiveRefresh({ host, client, refresh });
  expect(handleFactoryChanged(host, { ...change, revision: 3 })).toBe(true);
  expect(refresh).toHaveBeenCalledOnce();
  stopFactoryLiveRefresh(host);
});

it("periodically reconciles without requiring a change event", async () => {
  vi.useFakeTimers();
  const { host, client } = setup();
  const refresh = vi.fn(async () => true);
  configureFactoryLiveRefresh({ host, client, pollIntervalMs: 10_000, refresh });

  await vi.advanceTimersByTimeAsync(9_999);
  expect(refresh).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(refresh).toHaveBeenCalledOnce();

  await vi.advanceTimersByTimeAsync(10_000);
  expect(refresh).toHaveBeenCalledTimes(2);
  stopFactoryLiveRefresh(host);
});

it("refreshes a live board immediately from a push event", async () => {
  const { host, client, state } = setup();
  state.snapshotSource = "live";
  state.snapshotHealth = "ok";
  const refresh = vi.fn(async () => true);
  configureFactoryLiveRefresh({ host, client, pollIntervalMs: 30_000, refresh });

  expect(handleFactoryChanged(host, { epoch: "cards", revision: 2 })).toBe(true);
  await waitForFast(() => expect(refresh).toHaveBeenCalledOnce());
  stopFactoryLiveRefresh(host);
});

it("does not postpone the periodic deadline on repeated configuration", async () => {
  vi.useFakeTimers();
  const { host, client } = setup();
  const refresh = vi.fn(async () => true);
  configureFactoryLiveRefresh({ host, client, pollIntervalMs: 10_000, refresh });
  await vi.advanceTimersByTimeAsync(6_000);
  configureFactoryLiveRefresh({ host, client, pollIntervalMs: 10_000, refresh });
  await vi.advanceTimersByTimeAsync(4_000);
  expect(refresh).toHaveBeenCalledOnce();
  stopFactoryLiveRefresh(host);
});

it("cleans up the periodic timer on stop", async () => {
  vi.useFakeTimers();
  const { host, client } = setup();
  const refresh = vi.fn(async () => true);
  configureFactoryLiveRefresh({ host, client, pollIntervalMs: 10_000, refresh });
  stopFactoryLiveRefresh(host);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(refresh).not.toHaveBeenCalled();
});

it("keeps periodic refresh single-flight", async () => {
  vi.useFakeTimers();
  const { host, client } = setup();
  const pending = createDeferred<boolean>();
  const refresh = vi.fn(() => pending.promise);
  configureFactoryLiveRefresh({ host, client, pollIntervalMs: 10_000, refresh });
  await vi.advanceTimersByTimeAsync(10_000);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(refresh).toHaveBeenCalledOnce();

  pending.resolve(true);
  await Promise.resolve();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(refresh).toHaveBeenCalledTimes(2);
  stopFactoryLiveRefresh(host);
});

it("defers a periodic refresh during edits and resumes it", async () => {
  vi.useFakeTimers();
  const { host, client, state, listCalls } = setup();
  configureFactoryLiveRefresh({ host, client, pollIntervalMs: 10_000 });
  Object.assign(state, { draftOpen: true });

  await vi.advanceTimersByTimeAsync(10_000);
  expect(listCalls()).toBe(0);
  Object.assign(state, { draftOpen: false });
  resumeFactoryLiveRefresh(host);
  await Promise.resolve();
  expect(listCalls()).toBe(1);
  stopFactoryLiveRefresh(host);
});

it("resumes periodic refresh after visibility and connectivity return", async () => {
  vi.useFakeTimers();
  const { host, client } = setup();
  const refresh = vi.fn(async () => true);
  configureFactoryLiveRefresh({ host, client, pollIntervalMs: 10_000, refresh });

  vi.stubGlobal("document", { visibilityState: "hidden" });
  resumeFactoryLiveRefresh(host);
  await vi.advanceTimersByTimeAsync(20_000);
  expect(refresh).not.toHaveBeenCalled();

  vi.stubGlobal("document", { visibilityState: "visible" });
  vi.stubGlobal("navigator", { onLine: false });
  resumeFactoryLiveRefresh(host);
  await vi.advanceTimersByTimeAsync(20_000);
  expect(refresh).not.toHaveBeenCalled();

  vi.stubGlobal("navigator", { onLine: true });
  resumeFactoryLiveRefresh(host);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(refresh).toHaveBeenCalledOnce();
  vi.unstubAllGlobals();
  stopFactoryLiveRefresh(host);
});
