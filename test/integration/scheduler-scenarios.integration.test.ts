import { describe, expect, it } from "vitest";

import { defineSyntheticScenario } from "../../src/factory/test-support/integration-fixtures.test-support.ts";
import {
  assertSchedulerSessionOwnership,
  startSchedulerScenario,
} from "../../src/factory/test-support/scheduler-scenario.test-support.ts";

describe("authoritative scheduler scenarios", () => {
  it("advances bounded passes from state and accepts any valid equal-priority winner", async () => {
    const scenario = defineSyntheticScenario({
      board: { key: "scheduler-board", title: "Scheduler board" },
      schedulerAlternatives: [["first", "second"]],
      tickets: [
        {
          key: "first",
          title: "First equal-priority candidate",
          priority: 1,
          createdAt: "2026-01-01T00:00:00Z",
          assignee: "fixture-agent",
        },
        {
          key: "second",
          title: "Second equal-priority candidate",
          priority: 1,
          createdAt: "2026-01-01T00:00:00Z",
          assignee: "fixture-agent",
        },
      ],
    });
    const runner = await startSchedulerScenario({ scenario, capacity: 1 });
    let failure: unknown;
    try {
      const firstPass = await runner.triggerPass();
      expect(firstPass.failures).toBe(0);

      let lastObserved;
      const firstState = await runner.waitFor("one authoritative scheduler winner", async () => {
        const state = await runner.state();
        lastObserved = state;
        const running = Object.values(state.tickets).filter((ticket) => ticket.status === "in_progress");
        return running.length === 1 && runner.provider.requests.length >= 2 ? state : undefined;
      }).catch((error) => {
        throw new Error(`${error instanceof Error ? error.message : String(error)} Last state: ${JSON.stringify(lastObserved)}`);
      });
      const first = await runner.selectedTicket(firstState);
      expect(first).toBeDefined();
      expect(scenario.schedulerAlternatives![0]).toContain(first);
      expect(firstState.scheduler.tracked).toBe(1);
      expect(firstState.scheduler.availableSlots).toBe(0);
      await assertSchedulerSessionOwnership({ runner, selected: first!, state: firstState });
      expect(runner.provider.requests).toHaveLength(2);

      const repeatedPass = await runner.triggerPass();
      const repeated = await runner.state();
      expect(repeatedPass.failures).toBe(0);
      expect(await runner.selectedTicket(repeated)).toBe(first);
      expect(runner.provider.requests).toHaveLength(2);
      expect(repeated.sessionRows.map((row) => row.key).sort()).toEqual(
        firstState.sessionRows.map((row) => row.key).sort(),
      );

      await runner.fixture.update(first!, { status: "closed" });
      await runner.triggerPass();
      const secondState = await runner.waitFor("the remaining ticket after capacity is released", async () => {
        const state = await runner.state();
        const running = Object.entries(state.tickets)
          .filter(([, ticket]) => ticket.status === "in_progress")
          .map(([key]) => key);
        return running.length === 1 && runner.provider.requests.length >= 4 ? state : undefined;
      });
      const second = await runner.selectedTicket(secondState);
      expect(second).toBeDefined();
      expect(second).not.toBe(first);
      expect(secondState.scheduler.tracked).toBe(1);
      expect(secondState.scheduler.availableSlots).toBe(0);
      await assertSchedulerSessionOwnership({ runner, selected: second!, state: secondState });
      expect(runner.provider.requests).toHaveLength(4);
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      await runner.close({ failure });
    }
  }, 180_000);

  it("restores scheduler ownership and capacity across plugin reload and Gateway restart", async () => {
    const scenario = defineSyntheticScenario({
      board: { key: "restart-board", title: "Restart board" },
      tickets: [{
        key: "restart",
        title: "Retained restart work",
        priority: 1,
        assignee: "fixture-agent",
      }],
    });
    const runner = await startSchedulerScenario({ scenario, capacity: 1, timeoutMs: 60_000 });
    let failure: unknown;
    try {
      await runner.triggerPass();
      const before = await runner.waitFor("the launched session and its bounded response", async () => {
        const state = await runner.state();
        return state.tickets.restart?.status === "in_progress" &&
          runner.provider.requests.length >= 2 ? state : undefined;
      });
      await assertSchedulerSessionOwnership({ runner, selected: "restart", state: before });
      expect(before.scheduler).toMatchObject({
        state: "playing",
        tracked: 1,
        availableSlots: 0,
        failures: 0,
      });
      const sessionKeys = before.sessionRows.map(sessionKey).sort();
      const requestCount = runner.provider.requests.length;

      await runner.gateway.call("plugins.reload", {
        plugins: [{ pluginId: "factory" }],
      });
      const reloaded = await runner.waitFor("scheduler ownership after plugin reload", async () => {
        const state = await runner.state();
        return state.scheduler.state === "playing" && state.scheduler.tracked === 1 ? state : undefined;
      });
      expect(reloaded.sessionRows.map(sessionKey).sort()).toEqual(sessionKeys);
      expect(reloaded.tickets.restart?.status).toBe("in_progress");
      await assertSchedulerSessionOwnership({ runner, selected: "restart", state: reloaded });
      expect(runner.provider.requests).toHaveLength(requestCount);

      await runner.gateway.restart();

      const restored = await runner.waitFor("scheduler state after Gateway restart", async () => {
        const state = await runner.state();
        return state.scheduler.state === "playing" &&
          state.scheduler.tracked === 1 &&
          state.scheduler.availableSlots === 0 ? state : undefined;
      });
      expect(restored.scheduler.failures).toBe(0);
      expect(restored.sessionRows.map(sessionKey).sort()).toEqual(sessionKeys);
      expect(restored.tickets.restart?.status).toBe("in_progress");
      await assertSchedulerSessionOwnership({ runner, selected: "restart", state: restored });

      const repeated = await runner.triggerPass();
      const after = await runner.state();
      expect(repeated.failures).toBe(0);
      expect(runner.provider.requests).toHaveLength(requestCount);
      expect(after.sessionRows.map(sessionKey).sort()).toEqual(sessionKeys);
      await assertSchedulerSessionOwnership({ runner, selected: "restart", state: after });
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      await runner.close({ failure });
    }
  }, 240_000);

  it("restores the exact archived no-checkout session without creating a replacement", async () => {
    const scenario = defineSyntheticScenario({
      board: { key: "no-checkout-recovery-board", title: "No-checkout recovery board" },
      tickets: [{
        key: "recovery",
        title: "Restore archived non-code work",
        priority: 1,
        assignee: "fixture-agent",
        metadata: {
          "factory.integration": "none",
          "factory.repo": undefined,
          worktreeMode: undefined,
        },
      }],
    });
    const runner = await startSchedulerScenario({ scenario, capacity: 1, timeoutMs: 60_000 });
    let failure: unknown;
    try {
      await runner.triggerPass();
      const launched = await runner.waitFor("the no-checkout session", async () => {
        const state = await runner.state();
        return state.sessionRows.length === 1 && state.sessionRows[0]?.hasActiveRun === false
          ? state
          : undefined;
      });
      const primary = launched.sessionRows[0]!;
      const retainedKey = sessionKey(primary);
      const retainedSessionId = typeof primary.sessionId === "string"
        ? primary.sessionId
        : typeof primary.id === "string" ? primary.id : undefined;
      expect(retainedKey).toBeDefined();
      expect(retainedSessionId).toBeDefined();
      expect(primary).not.toHaveProperty("worktree");

      await runner.gateway.call("sessions.patch", {
        key: retainedKey,
        expectedSessionId: retainedSessionId,
        archived: true,
      });

      const recovered = await runner.gateway.call("factory.write.ticket.phaseDispatch", {
        workspaceId: runner.workspaceId,
        ticketId: runner.fixture.ticketIds.recovery,
        phase: "recovery",
        initiator: "manual",
        recovery: { action: "fixture-archived-no-checkout", phase: "completion" },
      }) as Record<string, unknown>;
      expect(recovered).toMatchObject({
        state: "accepted",
        resolution: "restored",
        sessionKey: retainedKey,
      });

      const restored = await runner.waitFor("the exact no-checkout session to be restored", async () => {
        const state = await runner.state();
        const matches = state.sessionRows.filter((row) => sessionKey(row) === retainedKey);
        return matches.length === 1 && matches[0]?.archived === false ? state : undefined;
      });
      expect(restored.sessionRows).toHaveLength(1);
      expect(sessionKey(restored.sessionRows[0]!)).toBe(retainedKey);
      expect(restored.sessionRows[0]).not.toHaveProperty("worktree");
      expect(restored.tickets.recovery?.metadata).toMatchObject({
        "factory.integration": "none",
      });
      expect(restored.tickets.recovery?.metadata).not.toHaveProperty("factory.repo");
      expect(restored.tickets.recovery?.metadata).not.toHaveProperty("worktreeMode");
      const worktrees = await runner.gateway.call("worktrees.list", {}) as { worktrees?: readonly unknown[] };
      expect(worktrees.worktrees ?? []).toEqual([]);
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      await runner.close({ failure });
    }
  }, 180_000);

  it("retains one provider-failure session without a duplicate scheduler prompt", async () => {
    const scenario = defineSyntheticScenario({
      board: { key: "failure-board", title: "Failure board" },
      tickets: [{
        key: "failure",
        title: "Recover a transient provider failure",
        priority: 1,
        assignee: "fixture-agent",
      }],
    });
    const runner = await startSchedulerScenario({
      scenario,
      capacity: 1,
      timeoutMs: 60_000,
      providerSteps: [{
        failure: {
          code: "fixture_provider_error",
          message: "500 server error: temporarily unavailable; retry later",
        },
      }],
    });
    let failure: unknown;
    try {
      await runner.triggerPass();
      let lastObserved;
      const failed = await runner.waitFor("the retained provider-error session", async () => {
        const state = await runner.state();
        lastObserved = state;
        return runner.provider.requests.length >= 1 &&
          state.sessionRows.some((row) => row.hasActiveRun === true) ? state : undefined;
      }).catch((error) => {
        throw new Error(`${error instanceof Error ? error.message : String(error)} Last state: ${JSON.stringify(lastObserved)}`);
      });
      expect(failed.sessionRows).toHaveLength(1);
      expect(failed.tickets.failure?.status).toBe("open");
      expect(failed.scheduler.failures).toBe(0);
      const retained = failed.sessionRows[0]!;
      const launchCount = failed.scheduler.launches;
      const receipts = JSON.stringify(failed.scheduler.launchReceiptCursor ?? 0);

      const repeated = await runner.triggerPass();
      const after = await runner.state();
      expect(repeated.failures).toBe(0);
      expect(after.scheduler.launches).toBe(launchCount);
      expect(JSON.stringify(after.scheduler.launchReceiptCursor ?? 0)).toBe(receipts);
      expect(after.sessionRows).toHaveLength(1);
      expect(sessionKey(after.sessionRows[0]!)).toBe(sessionKey(retained));
      expect(after.sessionRows[0]).toMatchObject({ hasActiveRun: false });
      expect(after.tickets.failure?.status).toBe("open");
      expect(after.scheduler.tracked).toBeLessThanOrEqual(1);
      expect(after.scheduler.availableSlots).toBeGreaterThanOrEqual(0);
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      await runner.close({ failure });
    }
  }, 180_000);

  it("consumes one dependency comment episode across restart and keeps native readiness separate", async () => {
    const scenario = defineSyntheticScenario({
      board: { key: "dependency-loop-board", title: "Dependency loop board" },
      tickets: [
        {
          key: "dependent",
          title: "Dependency-blocked work",
          priority: 1,
          status: "blocked",
          assignee: "fixture-agent",
          dependsOn: ["native-gate"],
        },
        {
          key: "blocker",
          title: "Declared closed blocker",
          priority: 1,
          status: "closed",
          assignee: "fixture-agent",
        },
        {
          key: "native-gate",
          title: "Independent native dependency",
          priority: 1,
          assignee: "other-agent",
        },
      ],
    });
    const runner = await startSchedulerScenario({
      scenario,
      capacity: 1,
      timeoutMs: 60_000,
      unblockWhenDependenciesClosed: true,
    });
    let failure: unknown;
    try {
      const dependent = runner.fixture.ticketIds.dependent!;
      const blocker = runner.fixture.ticketIds.blocker!;
      await runner.fixture.runBd([
        "comment", dependent,
        `PROGRESS: BLOCKED: ON-TICKETS: ${blocker}, ${blocker.toUpperCase()}`,
      ]);

      const first = await runner.triggerPass();
      expect(first.dependencyUnblock).toMatchObject({ released: 1, failed: 0 });
      expect((await runner.state()).tickets.dependent?.status).toBe("open");

      await runner.gateway.restart();
      await runner.fixture.update("dependent", { status: "blocked" });
      await runner.gateway.call("factory.scheduler.pause", { workspaceId: runner.workspaceId });
      const repeated = await runner.triggerPass();
      expect(repeated.dependencyUnblock).toMatchObject({ released: 0 });
      const blockedWithoutFreshReport = await runner.state();
      expect(blockedWithoutFreshReport.tickets.dependent?.status).toBe("blocked");
      expect(blockedWithoutFreshReport.sessionRows).toEqual([]);

      await runner.fixture.runBd([
        "comment", dependent,
        `PROGRESS: BLOCKED: TEXT: still dependency-blocked\nPROGRESS: BLOCKED: ON-TICKETS: ${blocker}`,
      ]);
      const fresh = await runner.triggerPass();
      expect(fresh.dependencyUnblock).toMatchObject({ released: 1, failed: 0 });
      const openButNotReady = await runner.state();
      expect(openButNotReady.tickets.dependent?.status).toBe("open");
      expect(openButNotReady.sessionRows).toEqual([]);
      expect(openButNotReady.tickets["native-gate"]?.status).toBe("open");
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      await runner.close({ failure });
    }
  }, 240_000);
});

function sessionKey(row: Record<string, unknown>): string | undefined {
  return typeof row.key === "string"
    ? row.key
    : typeof row.sessionKey === "string" ? row.sessionKey : undefined;
}
