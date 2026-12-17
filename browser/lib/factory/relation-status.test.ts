import { describe, expect, it, vi } from "vitest";

import { resolveRelationStatuses } from "./relation-status.ts";

function client(statuses: Record<string, string | Error>) {
  return {
    request: vi.fn(async (_method: string, params?: unknown) => {
      const id = (params as { issueId?: string } | undefined)?.issueId ?? "";
      const value = statuses[id];
      if (value instanceof Error) throw value;
      if (value === undefined) throw new Error("not found");
      return {
        issue: {
          id,
          title: `Ticket ${id}`,
          issueType: "task",
          status: value,
          priority: 2,
          labels: [],
          dependencyCount: 0,
          dependentCount: 0,
          commentCount: 0,
          createdAt: "",
          updatedAt: "",
        },
      };
    }),
  };
}

describe("relation status", () => {
  it("answers from the board before asking the store", async () => {
    const request = client({ "ob-2": "closed" });
    const answers: Array<[string, string | null]> = [];
    await resolveRelationStatuses(
      request,
      ["ob-1", "ob-2"],
      new Map([["ob-1", "in_progress"]]),
      (id, status) => answers.push([id, status]),
    );
    // The known ticket costs nothing; only the unknown one is read.
    expect(request.request).toHaveBeenCalledTimes(1);
    expect(request.request).toHaveBeenCalledWith("factory.cards.get", { issueId: "ob-2" });
    expect(answers).toEqual([
      ["ob-1", "in_progress"],
      ["ob-2", "closed"],
    ]);
  });

  it("reports a ticket it cannot read without inventing a status", async () => {
    const request = client({ "ob-2": new Error("gone") });
    const answers: Array<[string, string | null]> = [];
    await resolveRelationStatuses(request, ["ob-2"], new Map(), (id, status) =>
      answers.push([id, status]),
    );
    expect(answers).toEqual([["ob-2", null]]);
  });

  it("never runs more reads at once than the limit", async () => {
    let inFlight = 0;
    let peak = 0;
    const request = {
      request: vi.fn(async () => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await Promise.resolve();
        inFlight -= 1;
        return {
          issue: {
            id: "x",
            title: "x",
            issueType: "task",
            status: "open",
            priority: 2,
            labels: [],
            dependencyCount: 0,
            dependentCount: 0,
            commentCount: 0,
            createdAt: "",
            updatedAt: "",
          },
        };
      }),
    };
    await resolveRelationStatuses(
      request,
      ["a", "b", "c", "d", "e", "f", "g"],
      new Map(),
      () => undefined,
      { concurrency: 2 },
    );
    expect(peak).toBeLessThanOrEqual(2);
  });

  it("drops the answers of a drawer that moved on", async () => {
    const request = client({ "ob-2": "closed" });
    const answers: Array<[string, string | null]> = [];
    await resolveRelationStatuses(
      request,
      ["ob-2"],
      new Map(),
      (id, status) => answers.push([id, status]),
      { isCancelled: () => true },
    );
    expect(answers).toEqual([]);
  });
});
