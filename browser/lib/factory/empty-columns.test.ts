import { describe, expect, it } from "vitest";

import {
  emptyColumnBooleansFrom,
  emptyColumnModeFrom,
  isEmptyColumnVisible,
  shouldAutoCollapseEmptyColumn,
} from "./empty-columns.ts";

describe("empty column tri-state", () => {
  it("maps the stored booleans to the board's effective mode", () => {
    expect(emptyColumnModeFrom({ hideEmpty: false, autoCollapseEmpty: false })).toBe("show");
    expect(emptyColumnModeFrom({ hideEmpty: false, autoCollapseEmpty: true })).toBe("collapse");
    expect(emptyColumnModeFrom({ hideEmpty: true, autoCollapseEmpty: false })).toBe("hide");
  });

  it("gives collapse priority over a contradictory legacy pair", () => {
    expect(emptyColumnModeFrom({ hideEmpty: true, autoCollapseEmpty: true })).toBe("collapse");
  });

  it("persists only the pair of the selected mode", () => {
    expect(emptyColumnBooleansFrom("show")).toEqual({
      hideEmpty: false,
      autoCollapseEmpty: false,
    });
    expect(emptyColumnBooleansFrom("collapse")).toEqual({
      hideEmpty: false,
      autoCollapseEmpty: true,
    });
    expect(emptyColumnBooleansFrom("hide")).toEqual({
      hideEmpty: true,
      autoCollapseEmpty: false,
    });
  });

  it("keeps an empty Open column visible while hiding other empty columns", () => {
    expect(isEmptyColumnVisible("open", 0, "hide")).toBe(true);
    expect(isEmptyColumnVisible("blocked", 0, "hide")).toBe(false);
    expect(isEmptyColumnVisible("blocked", 1, "hide")).toBe(true);
  });

  it("never automatically collapses an empty Open column", () => {
    expect(shouldAutoCollapseEmptyColumn("open", 0, "collapse", false)).toBe(false);
    expect(shouldAutoCollapseEmptyColumn("blocked", 0, "collapse", false)).toBe(true);
    expect(shouldAutoCollapseEmptyColumn("blocked", 0, "collapse", true)).toBe(false);
    expect(shouldAutoCollapseEmptyColumn("blocked", 1, "collapse", false)).toBe(false);
  });
});
