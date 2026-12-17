import { expect, it, vi } from "vitest";
import type { ControlUiHost } from "openclaw/plugin-sdk/control-ui";
import { createFactorySessionResolver, createFactorySessionRoster } from "./session-resolution.ts";
import { getFactoryLifecycle } from "./lifecycle.ts";
import { getCardSessionState } from "./session-state.ts";
import { createFactoryCard } from "./test/index-helpers.ts";

it("discovers an archived interrupted conversation by ticket extension without a legacy key", () => {
  let publish: (value: any) => void = () => {};
  const observe = vi.fn((_query, callback) => {
    publish = callback;
    return { dispose: vi.fn(), refresh: vi.fn() };
  });
  const resolver = createFactorySessionResolver({ sessions: { observe } } as unknown as ControlUiHost, vi.fn());
  resolver.sync(undefined, true, { workspaceId: "alpha", ticketId: "cancelled" });
  expect(observe.mock.calls[0]![0]).toMatchObject({ archived: "all" });
  const session = { key: "agent:writer:archived", archived: true, status: "killed", abortedLastRun: true,
    pluginExtensions: [{ pluginId: "factory", namespace: "ticket", value: {
      schemaVersion: 1, workspaceId: "alpha", ticketId: "cancelled", launchSource: "scheduler", startedAt: "",
    } }] };
  publish({ result: { sessions: [session], hasMore: false } });
  expect(resolver.resolution).toMatchObject({ status: "resolved", session });
  const lifecycle = getFactoryLifecycle(createFactoryCard({ id: "cancelled", sessionKey: undefined }), [], resolver.resolution);
  expect(getCardSessionState(lifecycle)).toBe("stopped");
  expect(getFactoryLifecycle(createFactoryCard({ id: "unrelated" }), [session], resolver.resolution))
    .toEqual({ session: null, state: "unlinked" });
  resolver.dispose();
});

it("keeps one bounded session roster for every visible card", () => {
  const session = {
    key: "agent:writer:managed",
    worktree: { branch: "openclaw/a1", repoRoot: "/srv/a1" },
  };
  const observe = vi.fn((_query, listener) => {
    listener({ result: { sessions: [session], hasMore: false } });
    return { dispose: vi.fn(), refresh: vi.fn() };
  });
  const roster = createFactorySessionRoster(
    { sessions: { observe } } as unknown as ControlUiHost,
    vi.fn(),
  );
  roster.sync(true);
  expect(observe).toHaveBeenCalledTimes(1);
  expect(roster.rows).toEqual([session]);
  roster.dispose();
});

it("refreshes the bounded roster from a host session activity update", async () => {
  let publish: (value: any) => void = () => {};
  const session = { key: "agent:writer:managed", hasActiveRun: true };
  const refresh = vi.fn(async () => {
    publish({ result: { sessions: [session], hasMore: false } });
  });
  const observe = vi.fn((_query, listener) => {
    publish = listener;
    publish({ result: { sessions: [], hasMore: false } });
    return { dispose: vi.fn(), refresh };
  });
  const notify = vi.fn();
  const roster = createFactorySessionRoster(
    { sessions: { observe } } as unknown as ControlUiHost,
    notify,
  );
  roster.sync(true);
  await roster.refresh();
  expect(refresh).toHaveBeenCalledOnce();
  expect(roster.rows).toEqual([session]);
  expect(notify).toHaveBeenCalledTimes(2);
  roster.dispose();
});
