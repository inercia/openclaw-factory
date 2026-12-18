import { promises as fs } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

import {
  buildSyntheticSessionTarget,
  createSyntheticBeadsFixture,
  defineSyntheticScenario,
  startDeterministicAgentProvider,
} from "./integration-fixtures.test-support.ts";

describe("synthetic integration fixtures", () => {
  it("creates and mutates an isolated Beads store through the real CLI", async () => {
    const scenario = defineSyntheticScenario({
      board: { key: "fixture-board", title: "Fixture board", icon: "kanban" },
      schedulerAlternatives: [["first", "second"]],
      tickets: [
        {
          key: "first",
          title: "First candidate",
          priority: 1,
          createdAt: "2026-01-02T00:00:00Z",
          assignee: "fixture-agent",
        },
        {
          key: "second",
          title: "Second candidate",
          priority: 1,
          createdAt: "2026-01-03T00:00:00Z",
          assignee: "fixture-agent",
        },
        {
          key: "dependent",
          title: "Dependent candidate",
          priority: 0,
          dependsOn: ["first"],
          createdAt: "2026-01-01T00:00:00Z",
          assignee: "fixture-agent",
        },
      ],
    });
    const fixture = await createSyntheticBeadsFixture({ scenario });
    const root = fixture.root;
    try {
      expect(fixture.storeRoot).toBe(fixture.repository.root);
      expect(fixture.repository.initialCommit).toMatch(/^[a-f0-9]{40}$/);
      await expect(fs.readFile(path.join(fixture.storeRoot, ".beads", "metadata.json"), "utf8")).resolves.toContain("fx");
      expect(fixture.scenario.schedulerAlternatives).toEqual([["first", "second"]]);

      const rows = await fixture.list();
      const tasks = rows.filter((row) => row.id !== fixture.boardId);
      expect(tasks).toHaveLength(3);
      expect(tasks.map((row) => row.priority).sort()).toEqual([0, 1, 1]);

      const dependent = await fixture.show("dependent");
      expect(dependent.created_at).toBe("2026-01-01T00:00:00Z");
      const ready = await fixture.ready();
      expect(ready.map((row) => row.id)).toEqual(expect.arrayContaining([
        fixture.ticketIds.first,
        fixture.ticketIds.second,
      ]));
      expect(ready.map((row) => row.id)).not.toContain(fixture.ticketIds.dependent);

      await fixture.update("first", { status: "closed" });
      expect((await fixture.show("first")).status).toBe("closed");
      expect((await fixture.ready()).map((row) => row.id)).toContain(fixture.ticketIds.dependent);
    } finally {
      await fixture.cleanup();
    }
    await expect(fs.stat(root)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rejects invalid scheduler alternatives and unsafe fixture roots", async () => {
    expect(() => defineSyntheticScenario({
      board: { key: "board", title: "Board" },
      tickets: [],
      schedulerAlternatives: [["missing"]],
    })).toThrow(/unknown key/);

    await expect(createSyntheticBeadsFixture({
      root: process.cwd(),
      scenario: {
        board: { key: "board", title: "Board" },
        tickets: [{ key: "ticket", title: "Ticket" }],
      },
    })).rejects.toThrow(/non-temporary/);
  });

  it("builds stable permission-separated session targets", () => {
    const input = {
      workspaceId: "synthetic-workspace",
      ticketId: "fx-ticket",
      agentId: "fixture-agent",
    };
    const primary = buildSyntheticSessionTarget(input);
    const reviewer = buildSyntheticSessionTarget({ ...input, role: "reviewer" });

    expect(buildSyntheticSessionTarget(input)).toEqual(primary);
    expect(primary.sessionKey).toMatch(/^agent:fixture-agent:factory:/);
    expect(primary.actor).toBe(`openclaw-primary:fixture-agent:${primary.sessionKey}`);
    expect(reviewer.sessionKey).not.toBe(primary.sessionKey);
    expect(reviewer.sessionKey.endsWith(":reviewer")).toBe(true);
  });
});

describe("deterministic agent provider", () => {
  it("serves bounded loopback-only responses and records observable actions", async () => {
    const provider = await startDeterministicAgentProvider({
      steps: [{ action: { name: "exec_command", command: "printf fixture > action.txt" } }],
      maxRequests: 1,
    });
    try {
      expect(provider.baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/v1$/);
      expect(provider.config.models.providers[provider.providerId]).toMatchObject({
        baseUrl: provider.baseUrl,
        api: "openai-completions",
        auth: "none",
      });
      expect(provider.config.models.providers[provider.providerId]?.models[0].contextWindow).toBeGreaterThanOrEqual(64_000);
      expect(provider.config.agents.defaults.model.primary).toBe(provider.model);
      const response = await fetch(`${provider.baseUrl}/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: provider.modelId, input: "Run the fixture action" }),
      });
      const text = await response.text();
      expect(response.status).toBe(200);
      expect(text).toContain('"name":"exec_command"');
      expect(text).toContain("printf fixture > action.txt");
      expect(provider.requests).toHaveLength(1);
      expect(provider.remaining).toBe(0);

      const exhausted = await fetch(`${provider.baseUrl}/chat/completions`, {
        method: "POST",
        body: JSON.stringify({ input: "Do not run twice" }),
      });
      expect(exhausted.status).toBe(429);
      expect(provider.requests).toHaveLength(2);
    } finally {
      await provider.close();
    }
  });
});
