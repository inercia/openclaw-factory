/**
 * ticket: the drawer keeps the reader where it was while a background refresh
 * replaces what it is reading (ob-3i5.21).
 *
 * Two separate problems, two separate answers:
 *
 * 1. Identical content must not become a new state, or the reader pays for a
 *    render that changes nothing. `sameTicketBody` decides that by value.
 * 2. Different content must not move the text under the reader. This module
 *    remembers where the visible content sat, measures it again after the DOM
 *    changed, and corrects the scroll by the difference: a comment added above
 *    the viewport grows the list, and the scroll follows by the same amount, so
 *    the line the reader was looking at stays where it was.
 *
 * The correction is a pure function so it can be tested without layout, which
 * jsdom does not provide.
 */

/** Where the reader was, in terms this module can compare later. */
export interface ScrollAnchor {
  readonly scrollTop: number;
  readonly scrollHeight: number;
  readonly clientHeight: number;
  /**
   * Distance from the viewport's top edge to the first block that starts at or
   * below it. Zero when nothing measurable is mounted (no layout, no children).
   */
  readonly anchorOffset: number;
}

export interface ScrollCorrection {
  readonly scrollTop: number;
  readonly scrollHeight: number;
  readonly maxScroll: number;
  readonly anchorOffsetBefore: number;
  readonly anchorOffsetAfter: number;
}

/**
 * The scroll position that keeps the anchored content at the same distance from
 * the viewport's top edge, clamped to the scrollable range.
 */
export function correctedScrollTop(input: ScrollCorrection): number {
  const maxScroll = Math.max(0, input.maxScroll);
  const moved = input.anchorOffsetAfter - input.anchorOffsetBefore;
  if (!Number.isFinite(moved) || moved === 0) {
    return clampScrollTop(input.scrollTop, maxScroll);
  }
  return clampScrollTop(input.scrollTop + moved, maxScroll);
}

export function clampScrollTop(value: number, maxScroll: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(Math.max(0, value), Math.max(0, maxScroll));
}

function firstBlockOffset(element: HTMLElement): number {
  const viewportTop = element.getBoundingClientRect().top;
  for (const child of element.children) {
    const top = child.getBoundingClientRect().top - viewportTop;
    // The first child still at or below the fold is the one being read.
    if (top >= -1) return top;
  }
  return 0;
}

export function captureAnchor(element: HTMLElement): ScrollAnchor {
  return {
    scrollTop: element.scrollTop,
    scrollHeight: element.scrollHeight,
    clientHeight: element.clientHeight,
    anchorOffset: firstBlockOffset(element),
  };
}

/**
 * Puts the reader back after the content changed. Returns the anchor for the
 * next update, so the caller keeps one measurement, not a growing history.
 */
export function restoreAnchor(element: HTMLElement, anchor: ScrollAnchor): ScrollAnchor {
  const maxScroll = element.scrollHeight - element.clientHeight;
  const next = correctedScrollTop({
    scrollTop: anchor.scrollTop,
    scrollHeight: element.scrollHeight,
    maxScroll,
    anchorOffsetBefore: anchor.anchorOffset,
    anchorOffsetAfter: firstBlockOffset(element),
  });
  if (next !== element.scrollTop) {
    element.scrollTop = next;
  }
  return captureAnchor(element);
}
