import { describe, expect, it } from "vitest";

import { workboardCss } from "../../styles/workboard.test-source.ts";

/** Returns the declaration block that starts at the first exact selector match. */
function blockAfter(needle: string): string {
  const start = workboardCss.indexOf(needle);
  expect(start).toBeGreaterThanOrEqual(0);
  return workboardCss.slice(start, workboardCss.indexOf("}", start));
}

const flatCss = workboardCss.replace(/\s+/g, " ");

describe("prompts two-line list styles", () => {
  it("stacks the summary and preview with a separate action column", () => {
    expect(blockAfter(".factory-prompts__list {")).toMatch(/list-style:\s*none/);
    expect(blockAfter(".factory-prompts__item {")).toMatch(
      /grid-template-columns:\s*minmax\(0, 1fr\) auto/,
    );
    expect(blockAfter(".factory-prompts__row {")).toMatch(
      /grid-template-columns:\s*minmax\(0, 1fr\);/,
    );
    expect(blockAfter(".factory-prompts__summary {")).toMatch(/display:\s*flex/);
    expect(blockAfter(".factory-prompts__row {")).toMatch(/text-align:\s*left/);
    expect(blockAfter(".factory-prompts__name,")).toMatch(/text-overflow:\s*ellipsis/);
    expect(blockAfter(".factory-prompts__name,")).toMatch(/white-space:\s*nowrap/);
    expect(blockAfter(".factory-dashboard-settings__badge {")).toMatch(
      /white-space:\s*nowrap/,
    );
    // The scoped fill-height rules also mention this block, so anchor on the
    // base rule that starts a line.
    expect(blockAfter("\n.factory-prompts__editor {")).toMatch(/min-width:\s*0/);
  });

  it("stacks the list above the editor until the container has room", () => {
    expect(blockAfter(".factory-prompts {")).toMatch(
      /grid-template-columns:\s*minmax\(0, 1fr\)/,
    );
    const containerStart = workboardCss.indexOf("@container (min-width: 720px)");
    expect(containerStart).toBeGreaterThanOrEqual(0);
    expect(workboardCss.slice(containerStart)).toContain(
      "grid-template-columns: minmax(220px, 320px) minmax(0, 1fr);",
    );
  });

  it("fills the host page only while the prompts tab is open", () => {
    // The host plugin page is a block container, so the page needs an explicit
    // height before the section percentage can resolve.
    expect(flatCss).toContain(
      ".factory-settings-page:has(#factory-dashboard-settings-prompts) { height: 100%; }",
    );
  });

  it("stretches only the prompts panel down to the action bar", () => {
    expect(blockAfter(".factory-dashboard-settings__section--prompts {")).toMatch(
      /display:\s*flex/,
    );
    expect(blockAfter(".factory-dashboard-settings__section--prompts {")).toMatch(
      /flex-direction:\s*column/,
    );
    expect(blockAfter(".factory-dashboard-settings__section--prompts {")).toMatch(
      /min-height:\s*100%/,
    );
    expect(blockAfter("\n.factory-prompts__editor {")).toMatch(/display:\s*flex/);
  });

  it("builds the stretch chain from the panel down to the textarea", () => {
    const containerStart = flatCss.indexOf("@container (min-width: 720px) { .factory-prompts {");
    expect(containerStart).toBeGreaterThanOrEqual(0);
    const container = flatCss.slice(containerStart);
    expect(container).toContain("grid-template-rows: minmax(0, 1fr);");
    expect(container).toContain("align-items: stretch;");
    expect(container).toContain(
      ".factory-dashboard-settings__section--prompts .factory-prompts { flex: 1 1 auto; min-height: 0; }",
    );
    expect(container).toContain(
      ".factory-dashboard-settings__section--prompts .factory-prompts__editor { min-height: 0; }",
    );
    expect(container).toContain(
      ".factory-dashboard-settings__section--prompts .factory-prompts__editor > .factory-settings__card { display: flex; flex: 1 1 auto; flex-direction: column; min-height: 0; }",
    );
    expect(container).toContain(
      ".factory-dashboard-settings__section--prompts .factory-prompts__editor > .factory-settings__card > label:has(> textarea) { display: flex; flex: 1 1 auto; flex-direction: column; min-height: 0; }",
    );
    // The rows attribute stays the minimum, so no pixel height is hard-coded.
    expect(container).toContain(
      ".factory-dashboard-settings__section--prompts .factory-prompts__editor textarea { flex: 1 0 auto; }",
    );
  });
});
