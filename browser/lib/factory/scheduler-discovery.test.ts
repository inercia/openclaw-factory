import { expect, it } from "vitest";
import {
  archivableSession,
  hasLinkedSession,
  linkedSessionFor,
  otherSchedulerLinks,
  schedulerOwnedLinks,
  schedulerSessionDestination,
} from "./scheduler-discovery.ts";
import type { SessionLinkIndex } from "./scheduler-discovery.ts";

const manual = {
  schemaVersion: 1 as const,
  workspaceId: "alpha",
  ticketId: "manual",
  launchSource: "manual" as const,
  startedAt: "2026-11-18T10:00:00Z",
};
const mine = {
  schemaVersion: 1 as const,
  workspaceId: "alpha",
  ticketId: "mine",
  launchSource: "scheduler" as const,
  schedulerToken: "run:1",
  startedAt: "2026-11-18T10:00:00Z",
};
const theirs = { ...mine, ticketId: "theirs", schedulerToken: "run:2" };

function index(): SessionLinkIndex {
  return new Map([
    ["alpha\u0000manual", { key: "agent:writer:manual", link: manual }],
    ["alpha\u0000mine", { key: "agent:writer:mine", sessionId: "sid-mine", link: mine }],
    ["alpha\u0000theirs", { key: "agent:writer:theirs", link: theirs }],
    ["beta\u0000mine", { key: "agent:writer:beta", link: { ...mine, workspaceId: "beta" } }],
  ]);
}

it("finds only this scheduler's own launches", () => {
  expect(schedulerOwnedLinks(index(), "run:1", "alpha").map((entry) => entry.ticketId)).toEqual(["mine"]);
  expect(schedulerOwnedLinks(index(), "run:9", "alpha")).toEqual([]);
});

it("lists live scheduler launches from other instances without adopting them", () => {
  // Another token in the same workspace holds capacity; manual links and other
  // workspaces do not (ob-ouy).
  expect(otherSchedulerLinks(index(), "alpha", "run:1").map((entry) => entry.ticketId)).toEqual(["theirs"]);
  const archived = new Map(index());
  archived.set("alpha\u0000theirs", {
    key: "agent:writer:theirs",
    link: theirs,
    archived: true,
  });
  expect(otherSchedulerLinks(archived, "alpha", "run:1")).toEqual([]);
});

it("separates the same ticket id in two workspaces", () => {
  expect(linkedSessionFor(index(), "alpha", "mine")?.key).toBe("agent:writer:mine");
  expect(linkedSessionFor(index(), "beta", "mine")?.key).toBe("agent:writer:beta");
  expect(linkedSessionFor(index(), "alpha", "missing")).toBeUndefined();
});

it("treats any link as work that already exists", () => {
  expect(hasLinkedSession(index(), "alpha", "manual")).toBe(true);
  expect(hasLinkedSession(index(), "alpha", "theirs")).toBe(true);
  // No index means unknown, never "free".
  expect(hasLinkedSession(undefined, "alpha", "manual")).toBe(false);
});

it("does not treat an archived session as live work", () => {
  // A ticket can be reopened after its linked session was archived. The dead
  // link must not keep it out of the scheduler forever.
  const archived = new Map(index());
  archived.set("alpha\u0000manual", {
    key: "agent:writer:manual",
    link: manual,
    archived: true,
  });
  expect(hasLinkedSession(archived, "alpha", "manual")).toBe(false);
});

it("routes quiet, active and ambiguous retained primaries independently", () => {
  const quiet = { ...index().get("alpha\u0000manual")!, status: "done" };
  expect(schedulerSessionDestination(quiet)).toMatchObject({ action: "resume" });
  expect(schedulerSessionDestination({ ...quiet, hasActiveRun: true, status: "running" }))
    .toMatchObject({ action: "occupied" });
  expect(schedulerSessionDestination({ ...quiet, linkAmbiguous: true }))
    .toMatchObject({ action: "recovery" });
});

it("archives only a live scheduler-owned session, never a manual one", () => {
  expect(archivableSession(index(), "alpha", "mine", "run:1")?.sessionId).toBe("sid-mine");
  expect(archivableSession(index(), "alpha", "manual", "run:1")).toBeUndefined();
  expect(archivableSession(index(), "alpha", "theirs", "run:1")).toBeUndefined();
  const archived = new Map(index());
  archived.set("alpha\u0000mine", {
    key: "agent:writer:mine",
    sessionId: "sid-mine",
    archived: true,
    link: mine,
  });
  expect(archivableSession(archived, "alpha", "mine", "run:1")).toBeUndefined();
});
