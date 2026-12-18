import { describe, expect, it } from "vitest";

import { latestBlockedReport, pendingQuestions, unblockPrompt } from "./blocked.ts";
import type { TicketComment } from "./body.ts";

function comment(id: string, text: string, createdAt = "2026-11-17T10:00:00Z"): TicketComment {
  return { id, text, createdAt, author: "programador" };
}

describe("blocked reports", () => {
  it("reads the explanation and the questions in order", () => {
    const report = latestBlockedReport([
      comment(
        "c1",
        [
          "PROGRESS: BLOCKED: TEXT: no tengo acceso a Kubernetes",
          "PROGRESS: BLOCKED: QUESTION: archive kubeconfig a usar?",
          "PROGRESS: BLOCKED: QUESTION: que namespace?",
        ].join("\n"),
      ),
    ]);
    expect(report).toMatchObject({
      text: "no tengo acceso a Kubernetes",
      commentId: "c1",
    });
    expect(report?.questions).toEqual([
      { number: 1, text: "archive kubeconfig a usar?" },
      { number: 2, text: "que namespace?" },
    ]);
  });

  it("uses the newest report, so an agent can correct itself", () => {
    const report = latestBlockedReport([
      comment("new", "PROGRESS: BLOCKED: QUESTION: latest question", "2026-11-17T12:00:00Z"),
      comment("old", "PROGRESS: BLOCKED: TEXT: stale", "2026-11-17T09:00:00Z"),
    ]);
    expect(report?.commentId).toBe("new");
    expect(report?.text).toBeUndefined();
    expect(report?.questions).toHaveLength(1);
  });

  it("treats a newer explanatory report as the current report", () => {
    const report = latestBlockedReport([
      comment("new", "PROGRESS: BLOCKED: TEXT: waiting for operator approval", "2026-11-17T13:00:00Z"),
      comment("answer", "PROGRESS: BLOCKED: ANSWER: 1: old answer", "2026-11-17T12:00:00Z"),
      comment("old", "PROGRESS: BLOCKED: QUESTION: old question", "2026-11-17T11:00:00Z"),
    ]);
    expect(report?.commentId).toBe("new");
    expect(report?.questions).toEqual([]);
    expect(pendingQuestions(report!)).toEqual([]);
  });

  it("numbers questions from a one-line blocked report", () => {
    const report = latestBlockedReport([
      comment(
        "c1",
        "PROGRESS: BLOCKED: TEXT: waiting on access" +
          " PROGRESS: BLOCKED: QUESTION: which token?" +
          " PROGRESS: BLOCKED: QUESTION: which namespace?",
      ),
    ]);
    expect(report).toMatchObject({
      text: "waiting on access",
      commentId: "c1",
      questions: [
        { number: 1, text: "which token?" },
        { number: 2, text: "which namespace?" },
      ],
    });
  });

  it("does not number malformed or empty one-line questions", () => {
    const report = latestBlockedReport([
      comment(
        "c1",
        "PROGRESS: BLOCKED: TEXT: waiting" +
          " PROGRESS: BLOCKED: QUESTION:" +
          " PROGRESS: BLOCKED: QUESTION: valid question",
      ),
    ]);
    expect(report?.questions).toEqual([{ number: 1, text: "valid question" }]);
  });

  it("ignores progress and plain comments", () => {
    expect(
      latestBlockedReport([
        comment("c1", "PROGRESS: TEXT: working"),
        comment("c2", "just a note"),
      ]),
    ).toBeUndefined();
  });

  it("keeps a report with questions but no explanation", () => {
    const report = latestBlockedReport([
      comment("c1", "PROGRESS: BLOCKED: QUESTION: which cluster?"),
    ]);
    expect(report?.questions).toEqual([{ number: 1, text: "which cluster?" }]);
    expect(report?.text).toBeUndefined();
  });

  it("pairs only answers newer than the current report and keeps the newest per number", () => {
    const report = latestBlockedReport([
      comment("answer-new", "PROGRESS: BLOCKED: ANSWER: 1: staging", "2026-11-17T13:00:00Z"),
      comment("answer-old", "PROGRESS: BLOCKED: ANSWER: 1: production", "2026-11-17T12:00:00Z"),
      comment("report", "PROGRESS: BLOCKED: QUESTION: which environment?\nPROGRESS: BLOCKED: QUESTION: which token?", "2026-11-17T11:00:00Z"),
      comment("older-answer", "PROGRESS: BLOCKED: ANSWER: 2: old-token", "2026-11-17T10:00:00Z"),
    ]);

    expect(report?.answers).toEqual([
      {
        number: 1,
        text: "staging",
        commentId: "answer-new",
        createdAt: "2026-11-17T13:00:00Z",
        author: "programador",
      },
    ]);
    expect(pendingQuestions(report!)).toEqual([{ number: 2, text: "which token?" }]);
  });

  it("ignores answers to question numbers not present in the report", () => {
    const report = latestBlockedReport([
      comment("answer", "PROGRESS: BLOCKED: ANSWER: 3: stray", "2026-11-17T12:00:00Z"),
      comment("report", "PROGRESS: BLOCKED: QUESTION: which?", "2026-11-17T11:00:00Z"),
    ]);
    expect(report?.answers).toEqual([]);
    expect(pendingQuestions(report!)).toHaveLength(1);
  });

  it("retains normalized ticket blockers with their exact source comment", () => {
    const report = latestBlockedReport([
      comment(
        "dependency-report",
        "PROGRESS: BLOCKED: TEXT: waiting for dependent changes\n" +
          "PROGRESS: BLOCKED: ON-TICKETS: ob-z, ob-a, OB-Z",
        "2026-11-17T14:00:00Z",
      ),
    ]);
    expect(report?.onTickets).toEqual({
      ticketIds: ["ob-a", "ob-z"],
      commentId: "dependency-report",
      createdAt: "2026-11-17T14:00:00Z",
    });
    expect(report?.diagnostics).toEqual([]);
  });

  it("treats a matching release as a closed boundary for its source report", () => {
    expect(latestBlockedReport([
      comment("release", "PROGRESS: BLOCKED: RELEASED: dependency-report", "2026-11-17T15:00:00Z"),
      comment("dependency-report", "PROGRESS: BLOCKED: ON-TICKETS: ob-2", "2026-11-17T14:00:00Z"),
    ])).toBeUndefined();
  });

  it("does not close on a malformed or unrelated release and retains diagnostics", () => {
    const unrelated = latestBlockedReport([
      comment("release-wrong", "PROGRESS: BLOCKED: RELEASED: other-report", "2026-11-17T16:00:00Z"),
      comment("dependency-report", "PROGRESS: BLOCKED: ON-TICKETS: ob-2", "2026-11-17T14:00:00Z"),
    ]);
    expect(unrelated?.commentId).toBe("dependency-report");
    expect(unrelated?.onTickets?.ticketIds).toEqual(["ob-2"]);
    expect(unrelated?.diagnostics).toContainEqual({
      code: "blocked_released_invalid",
      commentId: "release-wrong",
    });

    const malformed = latestBlockedReport([
      comment("release-empty", "PROGRESS: BLOCKED: RELEASED:", "2026-11-17T16:00:00Z"),
      comment("dependency-report", "PROGRESS: BLOCKED: ON-TICKETS: ob-2", "2026-11-17T14:00:00Z"),
    ]);
    expect(malformed?.diagnostics).toContainEqual({
      code: "blocked_released_invalid",
      commentId: "release-empty",
    });
  });

  it("never revives an older dependency report after a newer release or report", () => {
    const afterReleasedReport = latestBlockedReport([
      comment("new-text", "PROGRESS: BLOCKED: TEXT: now waiting on a person", "2026-11-17T16:00:00Z"),
      comment("release", "PROGRESS: BLOCKED: RELEASED: dependency-report", "2026-11-17T15:00:00Z"),
      comment("dependency-report", "PROGRESS: BLOCKED: ON-TICKETS: ob-2", "2026-11-17T14:00:00Z"),
    ]);
    expect(afterReleasedReport?.commentId).toBe("new-text");
    expect(afterReleasedReport?.onTickets).toBeUndefined();

    const newerTextBeforeRelease = latestBlockedReport([
      comment("release", "PROGRESS: BLOCKED: RELEASED: dependency-report", "2026-11-17T17:00:00Z"),
      comment("new-text", "PROGRESS: BLOCKED: TEXT: a distinct blocker", "2026-11-17T16:00:00Z"),
      comment("dependency-report", "PROGRESS: BLOCKED: ON-TICKETS: ob-2", "2026-11-17T14:00:00Z"),
    ]);
    expect(newerTextBeforeRelease?.commentId).toBe("new-text");
  });

  it("diagnoses malformed or conflicting ticket lists without authorizing them", () => {
    const malformed = latestBlockedReport([
      comment(
        "bad",
        "PROGRESS: BLOCKED: TEXT: waiting\nPROGRESS: BLOCKED: ON-TICKETS: ob-1, , ob-2",
      ),
      comment("old", "PROGRESS: BLOCKED: ON-TICKETS: ob-old", "2026-11-17T09:00:00Z"),
    ]);
    expect(malformed?.commentId).toBe("bad");
    expect(malformed?.onTickets).toBeUndefined();
    expect(malformed?.diagnostics).toContainEqual({
      code: "blocked_on_tickets_invalid",
      commentId: "bad",
    });

    const ambiguous = latestBlockedReport([
      comment(
        "ambiguous",
        "PROGRESS: BLOCKED: ON-TICKETS: ob-1\nPROGRESS: BLOCKED: ON-TICKETS: ob-2",
      ),
    ]);
    expect(ambiguous?.onTickets).toBeUndefined();
    expect(ambiguous?.diagnostics).toContainEqual({
      code: "blocked_on_tickets_ambiguous",
      commentId: "ambiguous",
    });
  });
});
