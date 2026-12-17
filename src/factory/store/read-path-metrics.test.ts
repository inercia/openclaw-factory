import { describe, expect, it } from "vitest";

import {
  READ_PATH_DEFAULT_SAMPLE_LIMIT,
  READ_PATH_DEFAULT_WINDOW_MS,
  ReadPathMetrics,
  type ReadPathQueueDepth,
} from "./read-path-metrics.ts";

function clock(start = 1_000_000): { now: () => number; advance: (ms: number) => void } {
  let current = start;
  return {
    now: () => current,
    advance: (ms) => {
      current += ms;
    },
  };
}

describe("read-path metrics", () => {
  it("counts successes, BUSY and other failures per method", () => {
    const time = clock();
    let depth: ReadPathQueueDepth = { active: 1, queued: 2 };
    const metrics = new ReadPathMetrics({ now: time.now, readQueueDepth: () => depth });

    const success = metrics.begin("factory.viewer.snapshot.read");
    time.advance(10);
    depth = { active: 1, queued: 7 };
    success({ ok: true });

    const busy = metrics.begin("factory.viewer.delivery.requirements");
    time.advance(20);
    depth = { active: 1, queued: 0 };
    busy({ ok: false, code: "BUSY" });

    const failed = metrics.begin("factory.viewer.issues.read");
    time.advance(5);
    failed({ ok: false, code: "UNAVAILABLE" });

    const snapshot = metrics.snapshot();
    expect(snapshot.totalCalls).toBe(3);
    expect(snapshot.totalSuccesses).toBe(1);
    expect(snapshot.totalBusy).toBe(1);
    expect(snapshot.totalFailures).toBe(2);
    expect(snapshot.queueDepthHighWater).toBe(7);
    expect(snapshot.queueDepth).toEqual({ active: 1, queued: 0 });

    const byMethod = Object.fromEntries(snapshot.methods.map((entry) => [entry.method, entry]));
    expect(byMethod["factory.viewer.snapshot.read"]).toMatchObject({
      calls: 1,
      successes: 1,
      busy: 0,
      failures: 0,
      queueDepthHighWater: 2,
      maxMs: 10,
      samples: 1,
    });
    expect(byMethod["factory.viewer.delivery.requirements"]).toMatchObject({
      calls: 1,
      successes: 0,
      busy: 1,
      failures: 1,
      queueDepthHighWater: 7,
    });
    expect(byMethod["factory.viewer.issues.read"]).toMatchObject({
      calls: 1,
      busy: 0,
      failures: 1,
    });
  });

  it("counts each call once even when its completion runs twice", () => {
    const metrics = new ReadPathMetrics();
    const finish = metrics.begin("factory.viewer.snapshot.read");
    finish({ ok: true });
    finish({ ok: true });

    const snapshot = metrics.snapshot();
    expect(snapshot.totalCalls).toBe(1);
    expect(snapshot.totalSuccesses).toBe(1);
    expect(snapshot.methods[0]).toMatchObject({ calls: 1, successes: 1, samples: 1 });
  });

  it("computes nearest-rank percentiles over retained durations", () => {
    const time = clock();
    const metrics = new ReadPathMetrics({ now: time.now });
    for (let duration = 1; duration <= 100; duration += 1) {
      const finish = metrics.begin("factory.viewer.snapshot.read");
      time.advance(duration);
      finish({ ok: true });
    }

    const [method] = metrics.snapshot().methods;
    expect(method).toMatchObject({ p50Ms: 50, p95Ms: 95, maxMs: 100, samples: 100 });
  });

  it("bounds retained samples with a ring buffer", () => {
    const time = clock();
    const metrics = new ReadPathMetrics({ now: time.now, sampleLimit: 3 });
    for (const duration of [1, 2, 3, 4, 5]) {
      const finish = metrics.begin("factory.viewer.snapshot.read");
      time.advance(duration);
      finish({ ok: true });
    }

    const [method] = metrics.snapshot().methods;
    // The oldest samples are dropped: only 3, 4 and 5 remain.
    expect(method).toMatchObject({ samples: 3, p50Ms: 4, p95Ms: 5, maxMs: 5 });
  });

  it("resets counters and restarts the window", () => {
    const time = clock();
    const metrics = new ReadPathMetrics({ now: time.now });
    const finish = metrics.begin("factory.viewer.snapshot.read");
    time.advance(40);
    finish({ ok: true });
    metrics.recordCoalesced(2);

    time.advance(1_000);
    metrics.reset();

    const snapshot = metrics.snapshot();
    expect(snapshot.totalCalls).toBe(0);
    expect(snapshot.coalescedOperations).toBe(0);
    expect(snapshot.methods).toEqual([]);
    expect(snapshot.since).toBe(new Date(1_001_040).toISOString());
  });

  it("emits exactly one aggregate summary line per retention window", () => {
    const time = clock();
    const lines: string[] = [];
    const metrics = new ReadPathMetrics({
      now: time.now,
      windowMs: 1_000,
      log: (message) => lines.push(message),
    });

    const first = metrics.begin("factory.viewer.snapshot.read");
    time.advance(25);
    first({ ok: true });
    expect(lines).toEqual([]);

    time.advance(2_000);
    const second = metrics.begin("factory.viewer.snapshot.read");
    second({ ok: true });

    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("factory: read path window calls=1");
    expect(lines[0]).toContain("busy=0");
    expect(lines[0]).toContain("slowest=factory.viewer.snapshot.read");
    expect(metrics.snapshot().totalCalls).toBe(1);
  });

  it("counts coalesced read placeholders and validates the increment", () => {
    const metrics = new ReadPathMetrics();
    metrics.recordCoalesced();
    metrics.recordCoalesced(4);
    expect(metrics.snapshot().coalescedOperations).toBe(5);
    expect(() => metrics.recordCoalesced(-1)).toThrow(TypeError);
    expect(() => metrics.recordCoalesced(1.5)).toThrow(TypeError);
  });

  it("documents bounded retention defaults", () => {
    const metrics = new ReadPathMetrics();
    const snapshot = metrics.snapshot();
    expect(snapshot.windowMs).toBe(READ_PATH_DEFAULT_WINDOW_MS);
    expect(snapshot.sampleLimit).toBe(READ_PATH_DEFAULT_SAMPLE_LIMIT);
  });
});
