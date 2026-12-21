import { chmodSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { FactoryReadRunner, buildChildEnvironment, type FactoryReadBudgets } from "./runner.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const FAKE_BD = join(HERE, "..", "test-support", "fake-bd.mjs");

let scratch: string;

function workspace(scenario: string): string {
  const root = join(scratch, scenario);
  mkdirSync(root, { recursive: true });
  return root;
}

function runnerFor(
  scenario: string,
  budgets: Partial<FactoryReadBudgets> = {},
  environment?: NodeJS.ProcessEnv,
): FactoryReadRunner {
  return new FactoryReadRunner({
    executable: FAKE_BD,
    workspaces: new Map([["ws", workspace(scenario)]]),
    budgets: { timeoutMs: 2_000, ...budgets },
    environment,
  });
}

const runners: FactoryReadRunner[] = [];

function track(runner: FactoryReadRunner): FactoryReadRunner {
  runners.push(runner);
  return runner;
}

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "factory-runner-"));
  chmodSync(FAKE_BD, 0o755);
});

afterEach(async () => {
  await Promise.all(runners.splice(0).map((runner) => runner.shutdown()));
});

describe("bd read runner", () => {
  it("spawns with argument arrays, read-only flags and row caps", async () => {
    const runner = track(runnerFor("record"));
    const result = await runner.read("ws", { command: "list" });

    expect(result.ok).toBe(true);
    const args = JSON.parse(readFileSync(join(scratch, "record", "argv.json"), "utf8")) as Record<
      string,
      unknown
    >;
    expect(args).toMatchObject({
      command: "list",
      readonly: true,
      sandbox: true,
      maxRows: 5_000,
    });
    expect(args.directory).toBe(join(scratch, "record"));
  });

  it("rejects unknown workspaces without spawning", async () => {
    const runner = track(runnerFor("ok"));
    const result = await runner.read("nope", { command: "list" });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe("unknown_workspace");
  });

  it("reads config once with the bounded read-only flags", async () => {
    const runner = track(runnerFor("record"));
    const result = await runner.read<Record<string, unknown>>("ws", { command: "config" });

    expect(result).toMatchObject({ ok: true, value: { "custom.openclaw.store.name": "Main" } });
    const args = JSON.parse(readFileSync(join(scratch, "record", "argv.json"), "utf8"));
    expect(args).toMatchObject({ command: "config", readonly: true, sandbox: true });
  });

  it("reads children with an explicit id and the read-only flags", async () => {
    const runner = track(runnerFor("record"));
    const result = await runner.read("ws", { command: "children", id: "fx-1" });
    expect(result.ok).toBe(true);
    const args = JSON.parse(readFileSync(join(scratch, "record", "argv.json"), "utf8")) as Record<
      string,
      unknown
    >;
    expect(args).toMatchObject({ command: "children", readonly: true, sandbox: true });
    expect(args.directory).toBe(join(scratch, "record"));

    const bad = await runner.read("ws", { command: "children", id: "--db=/tmp/x" });
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.error.code).toBe("invalid_request");
  });

  it("reads store config as a flat map with the read-only flags", async () => {
    const runner = track(runnerFor("record"));
    const result = await runner.read("ws", { command: "config" });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value).toMatchObject({
      "custom.delivery.schema_version": "1",
      "custom.delivery.target_branch": "main",
    });
    const args = JSON.parse(readFileSync(join(scratch, "record", "argv.json"), "utf8")) as Record<
      string,
      unknown
    >;
    expect(args).toMatchObject({ command: "config", readonly: true, sandbox: true });
  });

  it("reads custom status definitions with the read-only flags", async () => {
    const runner = track(runnerFor("record"));
    const result = await runner.read("ws", { command: "statuses" });
    expect(result.ok).toBe(true);
    const args = JSON.parse(readFileSync(join(scratch, "record", "argv.json"), "utf8")) as Record<
      string,
      unknown
    >;
    expect(args).toMatchObject({ command: "statuses", readonly: true, sandbox: true });
  });

  it("rejects issue IDs that could be flags", async () => {
    const runner = track(runnerFor("ok"));
    const result = await runner.read("ws", { command: "show", id: "--db=/tmp/x" });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe("invalid_request");
  });

  it("reports a missing executable", async () => {
    const runner = track(
      new FactoryReadRunner({
        executable: join(scratch, "does-not-exist-bd"),
        workspaces: new Map([["ws", workspace("ok")]]),
      }),
    );
    const result = await runner.read("ws", { command: "version" });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe("missing_executable");
  });

  it("classifies exit codes, error envelopes and malformed JSON", async () => {
    const notFound = await track(runnerFor("exit1")).read("ws", { command: "show", id: "fx-1" });
    expect(notFound.ok).toBe(false);
    if (!notFound.ok) expect(notFound.error.code).toBe("not_found");

    const rows = await track(runnerFor("exit2")).read("ws", { command: "list" });
    if (!rows.ok) expect(rows.error.code).toBe("row_limit");

    const locked = await track(runnerFor("exit13")).read("ws", { command: "list" });
    if (!locked.ok) expect(locked.error.code).toBe("store_locked");

    const malformed = await track(runnerFor("badjson")).read("ws", { command: "list" });
    if (!malformed.ok) expect(malformed.error.code).toBe("invalid_output");
  });

  it("defends the row budget even when bd exits zero", async () => {
    const runner = track(runnerFor("rows", { maxRows: 3 }));
    const result = await runner.read("ws", { command: "list" });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe("row_limit");
  });

  it("kills a read that exceeds the stdout budget", async () => {
    const runner = track(runnerFor("big", { maxStdoutBytes: 1_000 }));
    const result = await runner.read("ws", { command: "list" });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe("output_too_large");
    expect(runner.activeReads).toBe(0);
  });

  it("times out and joins the child before the next read", async () => {
    const runner = track(runnerFor("slow", { timeoutMs: 200 }));
    const result = await runner.read("ws", { command: "list" });

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe("timeout");
    expect(runner.activeReads).toBe(0);
    expect(runner.queuedReads).toBe(0);
  });

  it("serializes reads per store", async () => {
    const runner = track(runnerFor("series", { timeoutMs: 5_000 }));
    await Promise.all([
      runner.read("ws", { command: "list" }),
      runner.read("ws", { command: "list" }),
    ]);

    const lines = readFileSync(join(scratch, "series", "timeline.log"), "utf8").trim().split("\n");
    expect(lines).toHaveLength(4);
    expect(lines[0]).toMatch(/^start /);
    expect(lines[1]).toMatch(/^end /);
    expect(lines[2]).toMatch(/^start /);
    expect(lines[3]).toMatch(/^end /);
  });

  it("runs a queued write ahead of reads waiting for the same store", async () => {
    // Reads keep a 100 ms wait budget; the write carries its own. A slow read
    // holds the store, two reads stack behind it, then the write arrives.
    const runner = track(
      runnerFor("priority", {
        timeoutMs: 5_000,
        maxQueueWaitMs: 100,
        maxWriteQueueWaitMs: 5_000,
      }),
    );
    const first = runner.read("ws", { command: "list" });
    const second = runner.read("ws", { command: "list" });
    const third = runner.read("ws", { command: "list" });
    const write = runner.write("ws", {
      kind: "assign",
      id: "fx-1",
      assignee: "writer",
      expectedAssignee: "",
    });

    const [firstResult, writeResult] = await Promise.all([first, write]);
    expect(firstResult.ok).toBe(true);
    expect(writeResult.ok).toBe(true);
    for (const queued of await Promise.all([second, third])) {
      expect(queued.ok).toBe(false);
      if (!queued.ok) expect(queued.error.code).toBe("queue_timeout");
    }

    const lines = readFileSync(join(scratch, "priority", "timeline.log"), "utf8").trim().split("\n");
    // The write took the turn right after the running read, beyond the read
    // wait budget that would have rejected a read in its place.
    expect(lines).toEqual(["start list", "end list", "start update", "end update"]);
  });

  it("routes closed status writes through the dedicated bd close command", async () => {
    const runner = track(runnerFor("record"));
    const result = await runner.write("ws", {
      kind: "status",
      id: "fx-1",
      status: "closed",
      expectedStatus: "blocked",
      reason: "verified completion",
    });

    expect(result.ok).toBe(true);
    const argv = JSON.parse(readFileSync(join(scratch, "record", "argv.json"), "utf8"));
    expect(argv).toMatchObject({ command: "close", readonly: false, sandbox: true });
  });

  it("admits a write when the store read queue is full", async () => {
    const runner = track(
      runnerFor("priority", {
        timeoutMs: 5_000,
        perStoreQueue: 2,
        maxQueueWaitMs: 5_000,
        maxWriteQueueWaitMs: 5_000,
      }),
    );
    const running = runner.read("ws", { command: "list" });
    const queued = runner.read("ws", { command: "list" });
    const refused = await runner.read("ws", { command: "list" });
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.error.code).toBe("queue_full");

    const write = await runner.write("ws", {
      kind: "assign",
      id: "fx-1",
      assignee: "writer",
      expectedAssignee: "",
    });
    expect(write.ok).toBe(true);
    await Promise.all([running, queued]);
  });

  it("rejects an over-full per-store queue", async () => {
    const runner = track(runnerFor("slow", { timeoutMs: 5_000, perStoreQueue: 1 }));
    const first = runner.read("ws", { command: "list" });
    const second = await runner.read("ws", { command: "list" });

    expect(second.ok).toBe(false);
    if (!second.ok) expect(second.error.code).toBe("queue_full");

    await runner.shutdown();
    const firstResult = await first;
    expect(firstResult.ok).toBe(false);
  });

  it("excludes ambient Factory and credential variables", async () => {
    const source: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      BEADS_DIR: "/tmp/other-store",
      FACTORY_MAX_ROWS: "1",
      OPENAI_API_KEY: "secret",
      GITHUB_TOKEN: "secret",
    };
    const runner = track(runnerFor("env", {}, source));
    const result = await runner.read<Record<string, unknown>>("ws", { command: "context" });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.hasFactoryDir).toBe(false);
    expect(result.value.hasToken).toBe(false);
    expect(result.value.hasMaxRows).toBe(false);
    expect(result.value.actor).toBe("openclaw-factory-plugin");
    expect(result.value.keys).toContain("PATH");
  });

  it("shuts down active children and stops admitting reads", async () => {
    const runner = track(runnerFor("slow", { timeoutMs: 5_000 }));
    const active = runner.read("ws", { command: "list" });
    await new Promise((resolve) => setTimeout(resolve, 100));

    await runner.shutdown();
    const result = await active;
    expect(result.ok).toBe(false);
    expect(runner.activeReads).toBe(0);

    const after = await runner.read("ws", { command: "list" });
    expect(after.ok).toBe(false);
    if (!after.ok) expect(after.error.code).toBe("closed");

    await expect(runner.shutdown()).resolves.toBeUndefined();
  });

  it("accepts the minimum and newer CLI version banners", async () => {
    await expect(track(runnerFor("ok")).verifyVersion()).resolves.toBe("1.3.4");
    await expect(track(runnerFor("homebrewversion")).verifyVersion()).resolves.toBe("1.4.0");
    await expect(track(runnerFor("futureversion")).verifyVersion()).resolves.toBe("2.1.0");

    const mismatch = track(runnerFor("wrongversion"));
    await expect(mismatch.verifyVersion()).rejects.toMatchObject({ code: "unsupported_version" });
  });

  it("fails closed on malformed version banners", async () => {
    const malformed = track(runnerFor("malformedversion"));
    await expect(malformed.verifyVersion()).rejects.toMatchObject({
      code: "unsupported_version",
      message: expect.stringContaining("version banner could not be parsed"),
    });
  });

});

describe("child environment policy", () => {
  it("keeps process basics and a fixed actor", () => {
    const env = buildChildEnvironment({ PATH: "/bin", HOME: "/tmp/example-home", LANG: "C", API_KEY: "x" });
    expect(env.BEADS_ACTOR).toBe("openclaw-factory-plugin");
    expect(env.HOME).toBe("/tmp/example-home");
    expect(env.LANG).toBe("C");
    expect(env.API_KEY).toBeUndefined();
    expect(env.PATH?.split(delimiter)).toEqual([
      "/bin",
      "/usr/local/bin",
      "/opt/bin",
      "/opt/homebrew/bin",
      "/opt/local/bin",
      "/home/linuxbrew/.linuxbrew/bin",
      "/usr/bin",
      "/usr/local/sbin",
      "/usr/sbin",
      "/sbin",
      "/snap/bin",
      "/tmp/example-home/.local/bin",
    ]);
  });

  it("supplies standard executable locations when PATH is absent", () => {
    const env = buildChildEnvironment({ HOME: "/tmp/example-home" });
    expect(env.PATH).toContain("/usr/local/bin");
    expect(env.PATH).toContain("/opt/bin");
    expect(env.PATH).toContain("/tmp/example-home/.local/bin");
  });
});
