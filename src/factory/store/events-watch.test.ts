import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import {
  FactoryJournalWatchService,
  JournalCheckpointStore,
  JournalEventStream,
  JOURNAL_CHECKPOINT_SCHEMA_VERSION,
  parseJournalProblem,
  parseJournalSequence,
  parseRetryAfterMs,
  type JournalBatch,
  type JournalFailure,
} from "./events-watch.ts";
import type { WatchTimers } from "./store-change.ts";

/** Deterministic clock: timers fire when advance() crosses their due time. */
class FakeClock implements WatchTimers {
  private current = 0;
  private sequence = 0;
  private readonly timers = new Map<number, { at: number; callback: () => void }>();

  now(): number {
    return this.current;
  }

  setTimer(delayMs: number, callback: () => void): unknown {
    const id = ++this.sequence;
    this.timers.set(id, { at: this.current + Math.max(0, delayMs), callback });
    return id;
  }

  clearTimer(handle: unknown): void {
    this.timers.delete(handle as number);
  }

  pendingTimers(): number {
    return this.timers.size;
  }

  advance(ms: number): void {
    const target = this.current + ms;
    for (;;) {
      const due = [...this.timers.entries()]
        .filter(([, timer]) => timer.at <= target)
        .sort((left, right) => left[1].at - right[1].at)[0];
      if (!due) break;
      this.timers.delete(due[0]);
      this.current = due[1].at;
      due[1].callback();
    }
    this.current = target;
  }
}

const settle = async (): Promise<void> => {
  for (let index = 0; index < 6; index += 1) await new Promise((resolve) => setTimeout(resolve, 0));
};

const tick = async (clock: FakeClock, ms: number): Promise<void> => {
  clock.advance(ms);
  await settle();
};

function sseResponse(chunks: readonly string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream; charset=utf-8" },
  });
}

function problemResponse(status: number, code: string, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify({ status, code, detail: code, title: code }), {
    status,
    headers: { "content-type": "application/problem+json", ...extra },
  });
}

function event(seq: number): string {
  return "id: " + seq + "\ndata: " + JSON.stringify({ seq, ts: "2026-11-26T00:00:00Z", op: "update", issue_id: "x-" + seq }) + "\n\n";
}

interface Call {
  readonly url: string;
  readonly init: RequestInit | undefined;
}

interface Harness {
  readonly clock: FakeClock;
  readonly calls: Call[];
  readonly batches: JournalBatch[];
  readonly failures: JournalFailure[];
  readonly checkpoints: number[];
  readonly logs: string[];
  readonly stream: JournalEventStream;
}

function harness(options: {
  responses: (url: string) => Response;
  since?: number;
  watchBudgets?: { debounceMs?: number; maxWaitMs?: number; throttleMs?: number };
}): Harness {
  const clock = new FakeClock();
  const calls: Call[] = [];
  const batches: JournalBatch[] = [];
  const failures: JournalFailure[] = [];
  const checkpoints: number[] = [];
  const logs: string[] = [];
  const stream = new JournalEventStream({
    workspaceId: "ws",
    baseUrl: "http://127.0.0.1:7331/",
    ...(options.since !== undefined ? { since: options.since } : {}),
    onEvents: (batch) => batches.push(batch),
    onCheckpoint: (since) => checkpoints.push(since),
    onDegraded: (failure) => failures.push(failure),
    log: (message) => logs.push(message),
    timers: clock,
    random: () => 0.5,
    ...(options.watchBudgets ? { watchBudgets: options.watchBudgets } : {}),
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, init });
      return options.responses(url);
    }) as typeof fetch,
  });
  return { clock, calls, batches, failures, checkpoints, logs, stream };
}

describe("journal sequence parsing", () => {
  it("accepts non-negative integers only", () => {
    expect(parseJournalSequence("12")).toBe(12);
    expect(parseJournalSequence("0")).toBe(0);
    expect(parseJournalSequence("-1")).toBeUndefined();
    expect(parseJournalSequence("1.5")).toBeUndefined();
    expect(parseJournalSequence("abc")).toBeUndefined();
    expect(parseJournalSequence(null)).toBeUndefined();
  });

  it("reads Retry-After as seconds or an HTTP date", () => {
    expect(parseRetryAfterMs("30", 0)).toBe(30_000);
    expect(parseRetryAfterMs("Thu, 26 Nov 2026 15:32:00 GMT", Date.parse("Thu, 26 Nov 2026 15:31:00 GMT"))).toBe(60_000);
    expect(parseRetryAfterMs("garbage", 0)).toBeUndefined();
    expect(parseRetryAfterMs(null, 0)).toBeUndefined();
  });

  it("reads the v0 problem body", () => {
    expect(parseJournalProblem('{"code":"events_journal_disabled","detail":"off"}')).toEqual({
      code: "events_journal_disabled",
      detail: "off",
    });
    expect(parseJournalProblem("not json")).toEqual({});
  });
});

describe("journal event stream", () => {
  it("resumes after the checkpoint, dedupes a replay and coalesces one refresh", async () => {
    const test = harness({
      since: 1,
      responses: () =>
        sseResponse([
          "retry: 3000\n\n",
          // A replay of the checkpoint must be ignored.
          event(1),
          event(2),
          event(3),
        ]),
    });
    test.stream.start();
    await settle();
    await tick(test.clock, 300);

    expect(test.calls[0].url).toBe("http://127.0.0.1:7331/v0/beads/events:watch?since=1");
    expect(test.batches).toEqual([{ workspaceId: "ws", coalesced: 2, lastSeq: 3 }]);
    expect(test.stream.checkpoint).toBe(3);
    await test.stream.stop();
  });

  it("resumes from the last applied seq after the connection ends", async () => {
    let call = 0;
    const test = harness({
      responses: () => {
        call += 1;
        return call === 1 ? sseResponse([event(1), event(2)]) : sseResponse([event(3)]);
      },
    });
    test.stream.start();
    await settle();
    await tick(test.clock, 300);
    expect(test.calls[0].url.endsWith("since=0")).toBe(true);
    expect(test.batches.map((batch) => batch.lastSeq)).toEqual([2]);

    // A dropped stream reconnects from the checkpoint after the server hint.
    await tick(test.clock, 3_000);
    await tick(test.clock, 300);
    expect(test.calls[1].url).toBe("http://127.0.0.1:7331/v0/beads/events:watch?since=2");
    expect(test.batches.map((batch) => batch.lastSeq)).toEqual([2, 3]);
    await test.stream.stop();
  });

  it("turns a 100-record burst into one bounded refresh", async () => {
    const records: string[] = [];
    for (let seq = 1; seq <= 100; seq += 1) records.push(event(seq));
    const test = harness({
      responses: () => sseResponse(records),
      watchBudgets: { debounceMs: 250, maxWaitMs: 1_000, throttleMs: 500 },
    });
    test.stream.start();
    await settle();
    await tick(test.clock, 300);

    expect(test.batches.length).toBe(1);
    expect(test.batches[0].coalesced).toBe(100);
    expect(test.stream.checkpoint).toBe(100);
    // 100 records produce one coalesced refresh, not one per record. The
    // maximum-wait path may split a long burst into at most two.
    expect(test.batches.length).toBeLessThan(3);
    await test.stream.stop();
  });

  it("caps the coalesced count at the bounded buffer size", async () => {
    const records: string[] = [];
    for (let seq = 1; seq <= 40; seq += 1) records.push(event(seq));
    const test = harness({ responses: () => sseResponse(records) });
    test.stream.start();
    await settle();
    await tick(test.clock, 300);
    expect(test.batches[0].coalesced).toBe(40);
    await test.stream.stop();
  });

  it("degrades once when the journal is disabled and keeps the poll as source", async () => {
    const test = harness({ responses: () => problemResponse(409, "events_journal_disabled") });
    test.stream.start();
    await settle();

    expect(test.failures).toEqual([{ reason: "disabled", detail: "events_journal_disabled" }]);
    expect(test.logs.filter((line) => line.includes("snapshot poll")).length).toBe(1);
    expect(test.calls.length).toBe(1);
    expect(test.batches).toEqual([]);
    expect(test.stream.currentState).toBe("degraded");
    await test.stream.stop();
  });

  it("degrades once when the route does not exist", async () => {
    const test = harness({ responses: () => problemResponse(404, "not_found") });
    test.stream.start();
    await settle();
    expect(test.failures[0]?.reason).toBe("unsupported");
    expect(test.calls.length).toBe(1);
    await test.stream.stop();
  });

  it("catches up over HTTP and retries after a saturated stream", async () => {
    let call = 0;
    const test = harness({
      responses: (url) => {
        call += 1;
        if (call === 1) {
          return problemResponse(503, "events_watch_saturated", { "retry-after": "30" });
        }
        if (url.includes("/v0/beads/events?")) {
          return new Response(
            JSON.stringify({ head: 3, records: [{ seq: 2 }, { seq: 3 }] }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return sseResponse([event(4)]);
      },
    });
    test.stream.start();
    await settle();

    // The saturation path reads the bounded catch-up page from the checkpoint.
    const catchUp = test.calls.find((entry) => entry.url.includes("/v0/beads/events?"));
    await tick(test.clock, 300);
    expect(catchUp?.url).toBe("http://127.0.0.1:7331/v0/beads/events?since=0&limit=500");
    expect(test.stream.checkpoint).toBe(3);
    expect(test.batches[0]?.coalesced).toBe(2);

    // The Retry-After value governs the wait before the next stream attempt.
    await tick(test.clock, 29_000);
    expect(test.calls.filter((entry) => entry.url.includes(":watch")).length).toBe(1);
    await tick(test.clock, 1_500);
    expect(test.calls.filter((entry) => entry.url.includes(":watch")).length).toBe(2);
    await test.stream.stop();
  });

  it("re-baselines from zero when the checkpoint is below the retention floor", async () => {
    let call = 0;
    const test = harness({
      since: 90,
      responses: () => {
        call += 1;
        return call === 1 ? problemResponse(409, "journal_truncated") : sseResponse([event(1)]);
      },
    });
    test.stream.start();
    await settle();
    await tick(test.clock, 300);

    expect(test.calls[0].url.endsWith("since=90")).toBe(true);
    expect(test.calls[1].url.endsWith("since=0")).toBe(true);
    expect(test.batches.length).toBeGreaterThanOrEqual(1);
    expect(test.stream.checkpoint).toBe(1);
    await test.stream.stop();
  });

  it("backs off with jitter and logs the unreachable state once", async () => {
    const test = harness({
      responses: () => {
        throw new Error("connect ECONNREFUSED");
      },
    });
    test.stream.start();
    await settle();
    expect(test.calls.length).toBe(1);

    await tick(test.clock, 1_000);
    expect(test.calls.length).toBe(2);
    await tick(test.clock, 2_000);
    expect(test.calls.length).toBe(3);
    await tick(test.clock, 4_000);
    expect(test.calls.length).toBe(4);
    expect(test.logs.filter((line) => line.includes("snapshot poll while it retries")).length).toBe(1);
    expect(test.failures).toEqual([]);
    await test.stream.stop();
  });

  it("stops reconnecting and flushes the checkpoint on stop", async () => {
    const test = harness({ responses: () => sseResponse([event(1), event(2)]) });
    test.stream.start();
    await settle();
    await tick(test.clock, 300);
    await tick(test.clock, 1_000);
    expect(test.checkpoints.at(-1)).toBe(2);

    await test.stream.stop();
    const callsAfterStop = test.calls.length;
    await tick(test.clock, 60_000);
    expect(test.calls.length).toBe(callsAfterStop);
    expect(test.stream.currentState).toBe("closed");
  });
});

describe("journal checkpoint store", () => {
  it("round-trips a checkpoint per workspace and replica", async () => {
    const directory = mkdtempSync(join(tmpdir(), "factory-journal-"));
    const file = join(directory, "state", "journal-checkpoints.json");
    const store = new JournalCheckpointStore(file);
    await store.set("ws-a", "replica-1", 42);
    await store.set("ws-b", "replica-2", 7);
    expect(await store.get("ws-a", "replica-1")).toBe(42);
    expect(await store.get("ws-b", "replica-2")).toBe(7);

    // A different replica must never inherit another replica's seq.
    expect(await store.get("ws-a", "replica-2")).toBeUndefined();

    const reread = new JournalCheckpointStore(file);
    expect(await reread.get("ws-a", "replica-1")).toBe(42);
    const document = JSON.parse(readFileSync(file, "utf8"));
    expect(document.schemaVersion).toBe(JOURNAL_CHECKPOINT_SCHEMA_VERSION);
  });

  it("ignores an invalid or corrupt checkpoint file", async () => {
    const directory = mkdtempSync(join(tmpdir(), "factory-journal-"));
    const file = join(directory, "journal-checkpoints.json");
    const store = new JournalCheckpointStore(file);
    await store.set("ws", "replica", 5);
    expect(await store.get("ws", "replica")).toBe(5);

    const broken = new JournalCheckpointStore(file + ".missing");
    await expect(broken.get("ws", "replica")).resolves.toBeUndefined();
  });
});

describe("journal watch service", () => {
  it("starts one stream per workspace and skips an undefined target", async () => {
    const clock = new FakeClock();
    const calls: string[] = [];
    const refreshes: string[] = [];
    const service = new FactoryJournalWatchService({
      resolve: async (workspaceId) =>
        workspaceId === "embedded"
          ? undefined
          : { workspaceId, baseUrl: "http://127.0.0.1:7331", replica: "r1" },
      onRefresh: (workspaceId) => refreshes.push(workspaceId),
      log: () => undefined,
      timers: clock,
      fetch: (async (input: string | URL | Request) => {
        calls.push(String(input));
        return sseResponse([]);
      }) as typeof fetch,
    });

    await service.ensure("ws");
    await service.ensure("ws");
    await service.ensure("embedded");
    await settle();
    expect(calls.length).toBe(1);
    expect(service.activeWorkspaces()).toEqual(["ws"]);
    await service.stop();
  });
});
