import { describe, expect, it } from "vitest";

import { workboardCss } from "../../styles/workboard.test-source.ts";

/** Returns the declaration block that starts at the first exact selector match. */
function blockAfter(needle: string): string {
  const start = workboardCss.indexOf(needle);
  expect(start).toBeGreaterThanOrEqual(0);
  return workboardCss.slice(start, workboardCss.indexOf("}", start));
}

describe("dashboard settings checkbox styles", () => {
  it("renders every settings checkbox at the shared control size", () => {
    const block = blockAfter('.factory-dashboard-settings input[type="checkbox"] {');
    expect(block).toMatch(/width:\s*16px/);
    expect(block).toMatch(/height:\s*16px/);
    expect(block).toMatch(/margin:\s*0/);
    expect(block).toMatch(/accent-color:\s*var\(--accent\)/);
  });
});
