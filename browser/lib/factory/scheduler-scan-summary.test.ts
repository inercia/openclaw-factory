import { describe, expect, it } from "vitest";

import { describeLastScan, relativeAge } from "./scheduler-scan-summary.ts";

const t = (key: string, params?: Record<string, string>) =>
  params ? `${key}:${Object.values(params).join(",")}` : key;
const at = "2026-12-01T10:00:00.000Z";
const now = Date.parse(at);

describe("last scan summary", () => {
  it("ages the timestamp in seconds, minutes and hours", () => {
    expect(relativeAge(at, now + 2_000, t)).toBe("factory.scanJustNow");
    expect(relativeAge(at, now + 30_000, t)).toBe("factory.scanSecondsAgo:30");
    expect(relativeAge(at, now + 5 * 60_000, t)).toBe("factory.scanMinutesAgo:5");
    expect(relativeAge(at, now + 3 * 3_600_000, t)).toBe("factory.scanHoursAgo:3");
  });

  it("renders counts, event and next scan", () => {
    const text = describeLastScan(
      { at, source: "service", started: 1, integrating: 2, failed: 0, pending: 0, event: "no-slots" },
      20_000,
      now + 30_000,
      t,
    )!;
    expect(text).toContain("factory.scanSecondsAgo:30");
    expect(text).toContain("factory.scanStarted:1, factory.scanIntegrating:2, factory.scanFailed:0");
    expect(text).toContain("factory.scanEventNoSlots");
    expect(text).toContain("factory.scanNext:20");
  });

  it("omits the event line for ok and returns null without a scan", () => {
    const text = describeLastScan(
      { at, source: "automation", started: 0, integrating: 0, failed: 0, pending: 1, event: "ok" },
      undefined,
      now,
      t,
    )!;
    expect(text).not.toContain("scanEvent");
    expect(describeLastScan(undefined, 1, now, t)).toBeNull();
  });

  it("never includes backend scan details in tooltip copy", () => {
    const text = describeLastScan(
      {
        at,
        source: "service",
        started: 0,
        integrating: 0,
        failed: 1,
        pending: 0,
        event: "error",
        detail: "invalid Factory session link agent:writer:/tmp/private at Error: stack",
      },
      undefined,
      now,
      t,
    )!;
    expect(text).toContain("factory.scanEventError");
    expect(text).not.toContain("invalid Factory session link");
    expect(text).not.toContain("agent:writer");
    expect(text).not.toContain("/tmp/private");
    expect(text).not.toContain("stack");
  });
});
