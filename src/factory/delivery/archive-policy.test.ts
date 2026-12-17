import { expect, it } from "vitest";
import { DEFAULT_ARCHIVE_POLICY, ticketStateOf, decideArchive } from "./archive-policy.ts";

const base = {
  hasActiveRun: false,
  idleMs: 120 * 60_000,
  ageMs: 240 * 60_000,
  archived: false,
};

it("archives only verified closed or gone tickets once idle", () => {
  for (const ticketState of ["closed", "gone"] as const) {
    expect(decideArchive({ ...base, ticketState })).toMatchObject({ action: "archive" });
  }
});

it("retains blocked, deferred and reopened work regardless of idle time", () => {
  for (const ticketState of ["blocked", "deferred", "open"] as const) {
    expect(decideArchive({ ...base, ticketState, idleMs: 500 * 60_000 })).toMatchObject({
      action: "skip",
    });
  }
});

it("never archives live, pinned, hooked or unreadable tickets", () => {
  for (const ticketState of ["in_progress", "pinned", "hooked", "unknown"] as const) {
    expect(decideArchive({ ...base, ticketState })).toMatchObject({ action: "skip" });
  }
});

it("never archives a running or already archived session", () => {
  expect(decideArchive({ ...base, ticketState: "closed", hasActiveRun: true })).toMatchObject({
    action: "skip",
  });
  expect(decideArchive({ ...base, ticketState: "closed", archived: true })).toMatchObject({
    action: "skip",
  });
});

it("treats unknown times as unknown, never idle", () => {
  expect(decideArchive({ ...base, ticketState: "closed", idleMs: undefined })).toMatchObject({
    action: "skip",
  });
  expect(
    decideArchive({ ...base, ticketState: "open", ageMs: undefined }),
  ).toMatchObject({ action: "skip" });
});

it("reads the store statuses this build knows", () => {
  expect(ticketStateOf("done")).toBe("closed");
  expect(ticketStateOf("closure")).toBe("unknown");
  expect(ticketStateOf(undefined)).toBe("unknown");
});

it("keeps the documented defaults", () => {
  expect(DEFAULT_ARCHIVE_POLICY).toEqual({
    idleMinutes: 60,
    blockedMinutes: 240,
    openGraceMinutes: 10,
  });
});
