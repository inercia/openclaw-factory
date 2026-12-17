// @vitest-environment node
import { createDeferred } from "openclaw/plugin-sdk/concurrency-runtime";
import { describe, expect, it } from "vitest";
import {
  admitCardActions,
  busyConflictMessage,
  cardActionInfo,
  cardActionKind,
  runCardAction,
  trackCardAction,
} from "./in-flight.ts";
import { getFactoryState, notifyFactory, subscribeFactory } from "./runtime.ts";

function hostState() {
  const host = {};
  return { host, state: getFactoryState(host) };
}

describe("per-ticket in-flight actions", () => {
  it("joins an identical intent instead of running a second operation", async () => {
    const { state } = hostState();
    const deferred = createDeferred<string>();
    let runs = 0;
    const operation = () => {
      runs += 1;
      return deferred.promise;
    };
    const first = trackCardAction(state, ["ob-1"], cardActionInfo("move:closed"), operation);
    await Promise.resolve();
    expect(state.busyCardIds.has("ob-1")).toBe(true);
    expect(cardActionKind(state, "ob-1")).toBe("move");
    const admission = admitCardActions(state, ["ob-1"], cardActionInfo("move:closed"));
    expect(admission.status).toBe("reuse");
    if (admission.status !== "reuse") return;
    // The duplicate gets the very promise that is already running.
    expect(admission.promise).toBe(first);

    deferred.resolve("moved");
    await expect(first).resolves.toBe("moved");
    await expect(admission.promise).resolves.toBe("moved");
    expect(runs).toBe(1);
  });

  it("reports a different intent as a conflict instead of merging it", () => {
    const { state } = hostState();
    void trackCardAction(state, ["ob-1"], cardActionInfo("move:closed"), async () => true);
    const admission = admitCardActions(state, ["ob-1"], cardActionInfo("update:priority"));
    expect(admission.status).toBe("conflict");
    if (admission.status !== "conflict") return;
    expect(admission.info.kind).toBe("move");
    expect(busyConflictMessage("ob-1", admission.info)).toBe(
      "ob-1 is already moving. Wait for it to finish.",
    );
  });

  it("treats a busy card without an entry as a conflict", () => {
    const { state } = hostState();
    state.busyCardIds.add("ob-1");
    const admission = admitCardActions(state, ["ob-1"], cardActionInfo("start"));
    expect(admission.status).toBe("conflict");
    if (admission.status !== "conflict") return;
    expect(admission.info.kind).toBe("unknown");
  });

  it("marks every card of a multi-card action busy", () => {
    const { state } = hostState();
    void trackCardAction(state, ["ob-1", "ob-2"], cardActionInfo("move:closed"), async () => true);
    expect(state.busyCardIds.has("ob-1")).toBe(true);
    expect(state.busyCardIds.has("ob-2")).toBe(true);
    const admission = admitCardActions(state, ["ob-1", "ob-2"], cardActionInfo("move:closed"));
    expect(admission.status).toBe("reuse");
  });

  it("clears the busy state after a failure so the ticket stays actionable", async () => {
    const { host, state } = hostState();
    let notified = 0;
    subscribeFactory(host, () => {
      notified += 1;
    });
    const failed = runCardAction(host, state, "ob-1", "integrate", async () => {
      throw new Error("integration rejected");
    });
    await expect(failed).rejects.toThrow("integration rejected");
    expect(state.busyCardIds.size).toBe(0);
    expect(state.cardActions.size).toBe(0);
    expect(notified).toBeGreaterThan(0);

    // The next action on the same ticket is admitted, not refused.
    const retried = await runCardAction(host, state, "ob-1", "integrate", async () => "ok");
    expect(retried).toEqual({ status: "ran", value: "ok" });
    notifyFactory(host);
  });

  it("paints the busy state and shares one result through runCardAction", async () => {
    const { host, state } = hostState();
    const deferred = createDeferred<boolean>();
    let runs = 0;
    const operation = async () => {
      runs += 1;
      return deferred.promise;
    };
    const first = runCardAction(host, state, "ob-1", "integrate", operation);
    await Promise.resolve();
    expect(state.busyCardIds.has("ob-1")).toBe(true);
    const second = runCardAction(host, state, "ob-1", "integrate", operation);
    deferred.resolve(true);
    expect(await first).toEqual({ status: "ran", value: true });
    expect(await second).toEqual({ status: "reused", value: true });
    expect(runs).toBe(1);
    expect(state.busyCardIds.size).toBe(0);
  });

  it("surfaces a conflict through runCardAction without running the operation", async () => {
    const { host, state } = hostState();
    void trackCardAction(state, ["ob-1"], cardActionInfo("start"), async () => true);
    let ran = false;
    const result = await runCardAction(host, state, "ob-1", "integrate", async () => {
      ran = true;
      return true;
    });
    expect(ran).toBe(false);
    expect(result).toEqual({
      status: "conflict",
      message: "ob-1 is already starting. Wait for it to finish.",
    });
  });
});
