import { describe, expect, it } from "vitest";

import { isBdVersionSupported, parseBdVersionBanner } from "./bd-version.ts";

describe("parseBdVersionBanner", () => {
  it("separates semantic version from Git and distribution build metadata", () => {
    expect(parseBdVersionBanner("bd version 1.3.4 (7ef2fd05e)\n")).toEqual({
      version: "1.3.4",
      build: "7ef2fd05e",
    });
    expect(parseBdVersionBanner("bd version 1.4.0 (Homebrew)\n")).toEqual({
      version: "1.4.0",
      build: "Homebrew",
    });
    expect(parseBdVersionBanner("bd version 1.4.0-rc.4 (Homebrew)\n")).toEqual({
      version: "1.4.0-rc.4",
      build: "Homebrew",
    });
  });

  it("fails closed on malformed banners", () => {
    expect(parseBdVersionBanner("bd version 1.4.0")).toBeUndefined();
    expect(parseBdVersionBanner("bd 1.4.0 (Homebrew)")).toBeUndefined();
    expect(parseBdVersionBanner("bd version unknown (Homebrew)")).toBeUndefined();
    expect(parseBdVersionBanner("bd version 1.4.0 ()")).toBeUndefined();
    expect(parseBdVersionBanner("bd version 01.4.0 (Homebrew)")).toBeUndefined();
    expect(parseBdVersionBanner("bd version 1.4.0-01 (Homebrew)")).toBeUndefined();
  });
});

describe("isBdVersionSupported", () => {
  it.each(["1.3.4", "1.4.0", "2.0.0", "1.4.0-rc.1"])("accepts compatible version %s", (version) => {
    expect(isBdVersionSupported(version)).toBe(true);
  });

  it.each(["1.3.3", "1.3.4-rc.1", "invalid", "01.4.0", "1.4.0-01"])("rejects unsupported or malformed version %s", (version) => {
    expect(isBdVersionSupported(version)).toBe(false);
  });
});
