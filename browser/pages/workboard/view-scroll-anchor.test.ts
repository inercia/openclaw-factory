import { describe, expect, it } from "vitest";

import { clampScrollTop, correctedScrollTop } from "./view-scroll-anchor.ts";

/**
 * ticket: a background refresh must not move the text the reader is looking at
 * (ob-3i5.21). Layout is not measurable here, so the correction is a pure
 * function and this is where its arithmetic is pinned.
 */
describe("scroll correction", () => {
  it("follows content that grew above the viewport", () => {
    // A block above grew by 120px: the reader keeps the same line in view.
    expect(
      correctedScrollTop({
        scrollTop: 300,
        scrollHeight: 1_200,
        maxScroll: 800,
        anchorOffsetBefore: -120,
        anchorOffsetAfter: 0,
      }),
    ).toBe(420);
  });

  it("follows content that shrank above the viewport", () => {
    expect(
      correctedScrollTop({
        scrollTop: 300,
        scrollHeight: 900,
        maxScroll: 500,
        anchorOffsetBefore: 0,
        anchorOffsetAfter: -60,
      }),
    ).toBe(240);
  });

  it("keeps the position when nothing above moved", () => {
    expect(
      correctedScrollTop({
        scrollTop: 300,
        scrollHeight: 1_200,
        maxScroll: 800,
        anchorOffsetBefore: 0,
        anchorOffsetAfter: 0,
      }),
    ).toBe(300);
  });

  it("clamps instead of scrolling past the new range", () => {
    // Content shrank and the correction would land below zero.
    expect(
      correctedScrollTop({
        scrollTop: 40,
        scrollHeight: 400,
        maxScroll: 120,
        anchorOffsetBefore: 0,
        anchorOffsetAfter: -300,
      }),
    ).toBe(0);
    // Content grew and the correction would run past the end.
    expect(
      correctedScrollTop({
        scrollTop: 700,
        scrollHeight: 1_200,
        maxScroll: 800,
        anchorOffsetBefore: 0,
        anchorOffsetAfter: 500,
      }),
    ).toBe(800);
  });

  it("is defensive about a missing anchor or a broken measurement", () => {
    // Nothing measurable is mounted: keep the position.
    expect(
      correctedScrollTop({
        scrollTop: 250,
        scrollHeight: 900,
        maxScroll: 500,
        anchorOffsetBefore: 0,
        anchorOffsetAfter: 0,
      }),
    ).toBe(250);
    expect(clampScrollTop(Number.NaN, 500)).toBe(0);
    expect(clampScrollTop(-10, 500)).toBe(0);
    expect(clampScrollTop(10, -5)).toBe(0);
  });
});
