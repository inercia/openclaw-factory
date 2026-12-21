import { expect, it, vi } from "vitest";
import { deliveryPolicyConfigEntries, type DeliveryPolicy } from "../delivery/delivery-policy.ts";
import type { FactoryRepository } from "../store/repository.ts";
import { FactoryReadError } from "../store/runner.ts";
import { isBdVersionSupported } from "../store/bd-version.ts";
import { closeCompletedEpics } from "./scheduler-epic-close.ts";
import { captureScope } from "../../shared/scheduler.ts";

const policy: DeliveryPolicy = {
  schemaVersion: 1,
  integrationMode: "direct_merge",
  targetBranch: "main",
  review: { required: false, reviewer: "either", independent: false },
  integration: { execution: "manual", trigger: "explicit", handoff: "staged", recovery: "agent" },
  cleanup: { afterIntegration: "manual" },
};

function issue(id: string, issue_type: string, parent?: string, status = "open") {
  return { id, title: id, issue_type, parent, status, priority: 2, created_at: "", updated_at: "", metadata: {} };
}

function board(id: string) {
  return {
    ...issue(id, "epic"),
    metadata: { openclawFactory: { kind: "board", schemaVersion: 1, board: { key: id } } },
  };
}

const ok = (value: unknown) => ({ ok: true, value, durationMs: 1 });
const fixture = () => {
  const rows = [
    board("board"), board("other"),
    issue("outer", "epic", "board"), issue("inner", "epic", "outer"),
    issue("leaf", "task", "inner", "closed"),
    issue("empty", "epic", "board"), issue("mixed", "epic", "board"),
    issue("mixed-open", "task", "mixed"), issue("mixed-closed", "task", "mixed", "closed"),
    issue("outside", "epic", "other"), issue("outside-child", "task", "outside", "closed"),
    issue("busy", "epic", "board"), issue("busy-child", "task", "busy", "closed"),
  ];
  const ticket = (id: string) => rows.find((row) => row.id === id)!;
  const write = vi.fn(async (_, request) => {
    if (ticket(request.id).status !== request.expectedStatus) {
      return { ok: false, error: new FactoryReadError("conflict", "stale status"), durationMs: 1 };
    }
    ticket(request.id).status = request.status;
    return ok({});
  });
  const readFresh = vi.fn(async (_, request) => {
    switch (request.command) {
      case "context": return ok({ bd_version: "1.3.4" });
      case "list": return ok(structuredClone(rows));
      case "show": return ok([ticket(request.id)]);
      case "children": return ok(rows.filter((row) => row.parent === request.id));
      case "config": return ok(Object.fromEntries(deliveryPolicyConfigEntries(policy).map(({ key, value }) => [key, value])));
      default: throw new Error("unexpected read");
    }
  });
  const link = {
    key: "busy", hasActiveRun: true, link: { workspaceId: "store", ticketId: "busy" },
  };
  let enabled = true;
  const log = vi.fn();
  const run = () => closeCompletedEpics({
    repository: { readFresh, write } as unknown as FactoryRepository,
    workspaceId: "store",
    scope: captureScope("board"),
    enabled: async () => enabled,
    supportsGuardedClose: async () => isBdVersionSupported(
      (await readFresh("store", { command: "context" })).value.bd_version,
    ),
    isCurrent: () => true,
    readLinks: async () => new Map([["busy", link]]),
    log,
    invalidate: vi.fn(),
  });
  return { run, enable: (value: boolean) => { enabled = value; }, ticket, readFresh, write, log };
};

it("honors opt-in, scopes the write, and closes nested epics on separate passes", async () => {
  const f = fixture();
  f.enable(false);
  await f.run();
  expect(f.readFresh).not.toHaveBeenCalled();
  f.enable(true);
  await f.run();
  expect(f.write).toHaveBeenCalledExactlyOnceWith("store", {
    kind: "status", id: "inner", status: "closed", expectedStatus: "open",
    reason: "Factory scheduler: all direct children were closed.",
  });
  f.enable(false);
  await f.run();
  expect(f.write).toHaveBeenCalledTimes(1);
  f.enable(true);
  await f.run();
  expect(f.ticket("outer").status).toBe("closed");
  await f.run();
  expect(f.write.mock.calls.map(([, request]) => request.id)).toEqual(["inner", "outer"]);
});

it.each(["1.4.0", "2.1.0"])("allows guarded closes with compatible bd %s", async (version) => {
  const f = fixture();
  const original = f.readFresh.getMockImplementation()!;
  f.readFresh.mockImplementation(async (workspaceId, request) => {
    if (request.command === "context") return ok({ bd_version: version });
    return original(workspaceId, request);
  });

  await f.run();
  expect(f.write).toHaveBeenCalledWith("store", expect.objectContaining({ id: "inner" }));
});

it.each(["reopen", "reparent", "manual close", "incomplete children", "unsupported guard"])(
  "skips or does not retry a stale candidate on %s",
  async (scenario) => {
    const f = fixture();
    const original = f.readFresh.getMockImplementation()!;
    f.readFresh.mockImplementation(async (workspaceId, request) => {
      if (request.command === "context" && scenario === "unsupported guard") return ok({ bd_version: "unknown" });
      if (request.command === "children" && request.id === "inner") {
        if (scenario === "reopen") f.ticket("leaf").status = "open";
        if (scenario === "reparent") f.ticket("leaf").parent = "outside";
        if (scenario === "incomplete children") return ok([null]);
      }
      return original(workspaceId, request);
    });
    if (scenario === "manual close") {
      f.write.mockImplementationOnce(async () => {
        f.ticket("inner").status = "closed";
        return { ok: false, error: new FactoryReadError("conflict", "stale status"), durationMs: 1 };
      });
    }
    await f.run();
    expect(f.write).toHaveBeenCalledTimes(scenario === "manual close" ? 1 : 0);
    expect(f.log).toHaveBeenCalledWith(expect.stringContaining(
      scenario === "unsupported guard" ? "capability could not be verified" : "conflicted=1",
    ));
  },
);
