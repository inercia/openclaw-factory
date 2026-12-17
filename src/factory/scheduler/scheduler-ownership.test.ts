import { describe, expect, it } from "vitest";

import {
  claimDecision,
  launchSteps,
  managedFactory,
  releaseStep,
  schedulerToken,
  SCHEDULER_METADATA_KEY,
} from "./scheduler-ownership.ts";

/**
 * ticket: ownership lives on the ticket, so a restart cannot launch it twice
 * (ob-3i5.26.2).
 */
describe("tokens", () => {
  it("accepts a stable name and rejects anything that could break metadata", () => {
    expect(schedulerToken("run:2026-11-17:abc_1")).toBe("run:2026-11-17:abc_1");
    expect(() => schedulerToken("")).toThrow();
    expect(() => schedulerToken("has space")).toThrow();
    expect(() => schedulerToken("semi;colon")).toThrow();
    expect(() => schedulerToken("x".repeat(201))).toThrow();
  });
});

describe("ownership read back from the store", () => {
  it("finds managed tickets, including one whose session is not linked yet", () => {
    const managed = managedFactory([
      { id: "b", metadata: { [SCHEDULER_METADATA_KEY]: "run:1", "factory.session": "agent:x" } },
      { id: "a", metadata: { [SCHEDULER_METADATA_KEY]: "run:2" } },
      { id: "c", metadata: { "factory.session": "agent:y" } },
      { id: "d" },
      { id: "e", metadata: { [SCHEDULER_METADATA_KEY]: "bad token" } },
    ]);
    expect(managed).toEqual([
      { id: "a", token: "run:2" },
      { id: "b", token: "run:1" },
    ]);
  });

  it("does not invent ownership from a malformed value", () => {
    expect(managedFactory([{ id: "a", metadata: { [SCHEDULER_METADATA_KEY]: 42 } }])).toEqual([]);
    expect(managedFactory([{ id: "a", metadata: { [SCHEDULER_METADATA_KEY]: "" } }])).toEqual([]);
  });
});

describe("claim decisions", () => {
  it("takes a free ticket and refuses one that already has an owner", () => {
    expect(claimDecision({ id: "a" }, "run:1")).toEqual({ take: true });
    expect(claimDecision({ id: "a", metadata: { [SCHEDULER_METADATA_KEY]: "run:9" } }, "run:1")).toEqual(
      { take: false, reason: "owned by another launch" },
    );
    // Our own token means a previous attempt already wrote it: not a new claim.
    expect(claimDecision({ id: "a", metadata: { [SCHEDULER_METADATA_KEY]: "run:1" } }, "run:1")).toEqual(
      { take: false, reason: "already ours" },
    );
    // A malformed owner is not a claim by anybody: the ticket is available.
    expect(claimDecision({ id: "a", metadata: { [SCHEDULER_METADATA_KEY]: "bad token" } }, "run:1"))
      .toEqual({ take: true });
  });
});

describe("launch order", () => {
  it("writes ownership before claiming and before linking a session", () => {
    expect(launchSteps({ id: "a", token: "run:1" }).map((step) => step.kind)).toEqual([
      "scheduler",
      "start",
      "session",
    ]);
    expect(() => launchSteps({ id: "a", token: "bad token" })).toThrow();
  });

  it("releases by clearing the ownership", () => {
    expect(releaseStep({ id: "a" })).toEqual({ kind: "scheduler", id: "a", token: "" });
  });
});
