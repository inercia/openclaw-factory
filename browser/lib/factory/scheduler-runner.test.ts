import { describe, expect, it, vi } from "vitest";

import { createSchedulerRunner } from "./scheduler-runner.ts";
import type { ExecutorOutcome, OrderSource } from "./scheduler-executor.ts";

/**
 * ticket: the loop starts on Play, stops on Pause and on exhaustion, and never
 * leaves a timer behind (ob-3i5.26.5).
 */
const orders: OrderSource = {
  orders: async () => ({ state: "playing", launches: [] }),
};

function outcome(overrides: Partial<ExecutorOutcome> = {}): ExecutorOutcome {
  return { launched: [], failed: [], skipped: [], state: "playing", ...overrides };
}

function harness(results: ExecutorOutcome[]) {
  let call = 0;
  const pass = vi.fn(async () => results[Math.min(call++, results.length - 1)] ?? outcome());
  const changes: string[] = [];
  const runner = createSchedulerRunner({
    orders,
    pass,
    pollMs: 1_000,
    onChange: (state) => changes.push(`${state.status}:${state.launches}`),
  });
  return { runner, pass, changes };
}

describe("scheduler runner", () => {
  it("starts idle and does nothing until Play", () => {
    const { runner, pass } = harness([outcome()]);
    expect(runner.state().status).toBe("idle");
    expect(pass).not.toHaveBeenCalled();
    runner.dispose();
  });

  it("plays a pass immediately and reports what it launched", async () => {
    vi.useFakeTimers();
    const { runner, pass, changes } = harness([
      outcome({ launched: [{ id: "a", token: "run:1" }] }),
      outcome(),
    ]);
    runner.play();
    await vi.advanceTimersByTimeAsync(0);
    expect(pass).toHaveBeenCalledTimes(1);
    expect(runner.state()).toMatchObject({ status: "playing", launches: 1 });
    runner.dispose();
    vi.useRealTimers();
  });

  it("stops the timer on exhaustion and evaluates again on Play", async () => {
    vi.useFakeTimers();
    const { runner, pass } = harness([outcome({ state: "exhausted", reason: "no eligible ticket" })]);
    runner.play();
    await vi.advanceTimersByTimeAsync(0);
    expect(runner.state()).toMatchObject({ status: "exhausted", reason: "no eligible ticket" });
    const calls = pass.mock.calls.length;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(pass.mock.calls.length).toBe(calls);

    runner.play();
    await vi.advanceTimersByTimeAsync(0);
    expect(pass.mock.calls.length).toBe(calls + 1);
    runner.dispose();
    vi.useRealTimers();
  });

  it("pauses without cancelling, and stops asking for orders", async () => {
    vi.useFakeTimers();
    const { runner, pass } = harness([outcome()]);
    runner.play();
    await vi.advanceTimersByTimeAsync(0);
    runner.pause();
    const calls = pass.mock.calls.length;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(runner.state().status).toBe("paused");
    expect(pass.mock.calls.length).toBe(calls);
    runner.dispose();
    vi.useRealTimers();
  });

  it("enters the error state on a thrown pass and stops", async () => {
    vi.useFakeTimers();
    const pass = vi.fn(async () => {
      throw new Error("gateway unavailable");
    });
    const runner = createSchedulerRunner({ orders, pass, pollMs: 1_000 });
    runner.play();
    await vi.advanceTimersByTimeAsync(0);
    expect(runner.state()).toMatchObject({ status: "error", reason: "gateway unavailable" });
    const calls = pass.mock.calls.length;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(pass.mock.calls.length).toBe(calls);
    runner.dispose();
    vi.useRealTimers();
  });

  it("enters the error state when the pass reports an unreadable ready set", async () => {
    vi.useFakeTimers();
    const { runner, pass } = harness([
      outcome({ state: "error", reason: "readiness unavailable: bd ready timed out" }),
    ]);
    runner.play();
    await vi.advanceTimersByTimeAsync(0);
    expect(runner.state()).toMatchObject({
      status: "error",
      reason: "readiness unavailable: bd ready timed out",
    });
    const calls = pass.mock.calls.length;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(pass.mock.calls.length).toBe(calls);
    runner.dispose();
    vi.useRealTimers();
  });

  it("leaves no timer behind after dispose", async () => {
    vi.useFakeTimers();
    const { runner, pass } = harness([outcome()]);
    runner.play();
    await vi.advanceTimersByTimeAsync(0);
    const calls = pass.mock.calls.length;
    runner.dispose();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(pass.mock.calls.length).toBe(calls);
    expect(vi.getTimerCount()).toBe(0);
    vi.useRealTimers();
  });
});
