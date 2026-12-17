import { describe, expect, it } from "vitest";

import en from "../../i18n/locales/en.ts";

/**
 * ticket: the cleanup confirmation has to state the open-epic rule, not only
 * enforce it, so a reader knows why a closed ticket stays on the board.
 */
describe("delete completed copy", () => {
  it("names the open-epic rule in the confirmation", () => {
    expect(en.factory.deleteCompletedOpenEpicChildrenHelp).toMatch(/open epic/i);
    expect(en.factory.deleteCompletedOpenEpicChildrenHelp).toMatch(/dependenc/i);
    expect(en.factory.deleteCompletedOpenEpicSkipped).toContain("{count}");
    expect(en.factory.deleteCompletedOpenEpicChildren).toContain("{count}");
  });

  it("reports dangling edges instead of hiding them", () => {
    expect(en.factory.deleteCompletedDanglingEdges).toContain("{count}");
    expect(en.factory.deleteCompletedDanglingEdges).toMatch(/deleted/i);
  });
});
