// @vitest-environment node
import "../../test/host.setup.ts";
import { createDeferred } from "openclaw/plugin-sdk/concurrency-runtime";
import { describe, expect, it, vi } from "vitest";
import { startFactoryCard, startRepositoryDecision, stopFactoryCard } from "./execution.ts";
import { getFactoryState } from "./runtime.ts";
import { createFactoryCard, createFactoryTestClient } from "./test/index-helpers.ts";

describe("Factory native execution", () => {
  it("does not request a repository decision for classified no-checkout work", () => {
    const card = createFactoryCard({ metadata: { tickets: { integrationChoice: "none" } } });
    expect(startRepositoryDecision(card)).toBeNull();
  });

  it("uses only workdir for a manual no-checkout session", async () => {
    const host = {};
    const card = createFactoryCard({
      metadata: { tickets: { integrationChoice: "none", workdir: "/srv/non-code" } },
    });
    const state = getFactoryState(host);
    state.loaded = true;
    state.cards = [card];
    const client = createFactoryTestClient((method) => {
      if (method === "sessions.create") return { key: "agent:writer:manual" };
      if (method === "factory.cards.update") return { card };
      throw new Error(`unexpected ${method}`);
    });

    await expect(startFactoryCard({ host, client, card, mode: "manual" })).resolves.toBe(
      "agent:writer:manual",
    );
    expect(client.request.mock.calls[0]).toEqual(["sessions.create", expect.objectContaining({
      cwd: "/srv/non-code",
    })]);
    expect(client.request.mock.calls[0]?.[1]).not.toHaveProperty("worktree");
  });

  it("starts through the card owner and uses its accepted session", async () => {
    const host = {};
    const card = createFactoryCard();
    const started = {
      ...card,
      status: "in_progress",
      runId: "run-1",
    };
    const state = getFactoryState(host);
    state.loaded = true;
    state.cards = [card];
    // The transport returns the launch result beside the card; the link lives
    // on the session, so a fresh card has no sessionKey of its own.
    const client = createFactoryTestClient({
      "factory.cards.start": { card: started, sessionKey: "agent:main:subagent:worker" },
    });
    expect(await startFactoryCard({ host, client, card })).toBe("agent:main:subagent:worker");
    expect(client.request.mock.calls.map(([method]) => method)).toEqual(["factory.cards.start"]);
    expect(state.cards[0]?.runId).toBe("run-1");
  });

  it("sends one start when two clicks arrive before the first settles", async () => {
    const host = {};
    const card = createFactoryCard();
    const state = getFactoryState(host);
    state.loaded = true;
    state.cards = [card];
    const deferred = createDeferred<unknown>();
    const client = createFactoryTestClient(() => deferred.promise);

    const first = startFactoryCard({ host, client, card });
    await Promise.resolve();
    const second = startFactoryCard({ host, client, card });
    await Promise.resolve();

    // The duplicate joined the in-flight launch; the store saw one start.
    expect(client.request).toHaveBeenCalledTimes(1);
    expect(state.busyCardIds.has(card.id)).toBe(true);

    deferred.resolve({
      card: { ...card, status: "in_progress", sessionKey: "session-1" },
      sessionKey: "session-1",
    });
    await expect(first).resolves.toBe("session-1");
    await expect(second).resolves.toBe("session-1");
    expect(client.request).toHaveBeenCalledTimes(1);
    expect(state.busyCardIds.size).toBe(0);
  });

  it("falls back to a card link when the launch result carries no key", async () => {
    const host = {};
    const card = createFactoryCard();
    const started = {
      ...card,
      status: "in_progress",
      sessionKey: "agent:main:subagent:linked",
    };
    const state = getFactoryState(host);
    state.loaded = true;
    state.cards = [card];
    const client = createFactoryTestClient({ "factory.cards.start": { card: started } });
    expect(await startFactoryCard({ host, client, card })).toBe("agent:main:subagent:linked");
  });

  it("asks before starting an in-progress ticket with no live session", async () => {
    const host = {};
    const card = createFactoryCard({ status: "in_progress" });
    const recovered = { ...card, sessionKey: "agent:main:subagent:recovered" };
    const state = getFactoryState(host);
    state.loaded = true;
    state.cards = [card];
    const requests: unknown[] = [];
    const client = createFactoryTestClient((method, params) => {
      if (method !== "factory.cards.start") throw new Error(`unexpected ${method}`);
      requests.push(params);
      if (requests.length === 1) {
        throw Object.assign(
          new Error("This ticket is in progress but no live session is linked to it."),
          {
            code: "LINK_RECOVERY_REQUIRED",
            details: {
              type: "factory_start_recovery",
              ticketId: card.id,
              reason: "missing-link",
              status: "in_progress",
              archivedSessions: [],
            },
          },
        );
      }
      return { card: recovered };
    });
    const prompts: unknown[] = [];

    const key = await startFactoryCard({
      host,
      client,
      card,
      askStartRecovery: (prompt) => {
        prompts.push(prompt);
        return true;
      },
    });

    expect(key).toBe("agent:main:subagent:recovered");
    expect(prompts).toEqual([
      { ticketId: card.id, reason: "missing-link", status: "in_progress", archivedSessions: [] },
    ]);
    expect(requests).toEqual([{ id: card.id }, { id: card.id, confirm: true }]);
    expect(state.cards[0]?.sessionKey).toBe("agent:main:subagent:recovered");
  });

  it("starts nothing when the recovery prompt is declined", async () => {
    const host = {};
    const card = createFactoryCard({ status: "in_progress" });
    const state = getFactoryState(host);
    state.loaded = true;
    state.cards = [card];
    const client = createFactoryTestClient(() => {
      throw Object.assign(new Error("no live session"), {
        code: "LINK_RECOVERY_REQUIRED",
        details: {
          type: "factory_start_recovery",
          ticketId: card.id,
          reason: "archived-link",
          status: "in_progress",
          archivedSessions: ["agent:main:old"],
        },
      });
    });

    const key = await startFactoryCard({ host, client, card, askStartRecovery: () => false });

    expect(key).toBeNull();
    // Declining never retries: one request, no confirmation, nothing written.
    expect(client.request).toHaveBeenCalledTimes(1);
    expect(client.request.mock.calls[0]?.[1]).not.toHaveProperty("confirm");
    expect(state.cards[0]).toEqual(card);
    expect(state.error).toContain("No new session was created");
  });

  it("does not retry a start that failed for another reason", async () => {
    const host = {};
    const card = createFactoryCard({ status: "in_progress" });
    const state = getFactoryState(host);
    state.loaded = true;
    state.cards = [card];
    const client = createFactoryTestClient(() => {
      throw Object.assign(new Error("The session could not be created"), {
        code: "SESSION_FAILED",
        stage: "create",
      });
    });
    const ask = vi.fn(() => true);

    expect(await startFactoryCard({ host, client, card, askStartRecovery: ask })).toBeNull();
    expect(ask).not.toHaveBeenCalled();
    expect(client.request).toHaveBeenCalledTimes(1);
  });

  it("aborts the recorded native session run before updating the card", async () => {
    const host = {};
    const card = createFactoryCard({
      status: "in_progress",
      sessionKey: "agent:main:dashboard:worker",
      runId: "run-1",
    });
    const state = getFactoryState(host);
    state.loaded = true;
    state.cards = [card];
    const client = createFactoryTestClient({
      "chat.abort": { aborted: true },
      "factory.cards.update": { card: { ...card, status: "blocked" } },
    });
    await stopFactoryCard({ host, client, card });
    expect(client.request.mock.calls.map(([method]) => method)).toEqual([
      "chat.abort",
      "factory.cards.update",
    ]);
    expect(client.request.mock.calls[0]?.[1]).toMatchObject({ runId: "run-1" });
    expect(state.cards[0]?.status).toBe("blocked");
  });

  it("does not claim cancellation when the native owner aborted nothing", async () => {
    const host = {};
    const card = createFactoryCard({
      sessionKey: "agent:main:dashboard:worker",
      runId: "finished-run",
    });
    const state = getFactoryState(host);
    state.loaded = true;
    state.cards = [card];
    const client = createFactoryTestClient({ "chat.abort": { aborted: false } });
    await stopFactoryCard({ host, client, card });
    expect(client.request.mock.calls.map(([method]) => method)).toEqual([
      "chat.abort",
      "chat.abort",
    ]);
    expect(state.cards[0]).toEqual(card);
  });

  it("refuses a card the snapshot now shows closed and names that status", async () => {
    const host = {};
    const card = createFactoryCard({ status: "in_progress", agentId: "programador" });
    const state = getFactoryState(host);
    state.loaded = true;
    // The drawer opened before the ticket closed: its copy still says in progress.
    state.cards = [{ ...card, status: "closed", updatedAt: card.updatedAt + 1 }];
    const client = createFactoryTestClient({});

    await expect(startFactoryCard({ host, client, card })).resolves.toBeNull();

    expect(state.error).toBe(`${card.id} is closed now`);
    expect(client.request).not.toHaveBeenCalled();
  });

  it("keeps the generic refusal when only another field moved", async () => {
    const host = {};
    const card = createFactoryCard({ status: "open", agentId: "programador" });
    const state = getFactoryState(host);
    state.loaded = true;
    state.cards = [{ ...card, title: "Edited elsewhere", updatedAt: card.updatedAt + 1 }];
    const client = createFactoryTestClient({});

    await expect(startFactoryCard({ host, client, card })).resolves.toBeNull();

    expect(state.error).toBe(
      "This card changed. Refresh its details before starting or stopping it.",
    );
    expect(client.request).not.toHaveBeenCalled();
  });
});
