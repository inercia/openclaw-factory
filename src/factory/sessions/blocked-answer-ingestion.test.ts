import { describe, expect, it, vi } from "vitest";
import { blockedAnswerDispatchDeps, ingestBlockedAnswers } from "./blocked-answer-ingestion.ts";

function harness(comments: readonly Record<string, unknown>[]) {
  const writes: Record<string, unknown>[] = [];
  const repository = {
    comments: vi.fn(async () => ({ ok: true as const, value: comments })),
    write: vi.fn(async (_workspaceId: string, request: Record<string, unknown>) => {
      writes.push(request);
      return { ok: true as const, value: { id: `answer-${writes.length}` } };
    }),
  };
  return { repository, writes };
}

describe("blocked answer ingestion", () => {
  it("records pending answers once and reuses already stored answers", async () => {
    const { repository, writes } = harness([
      {
        id: "answer-1",
        text: "PROGRESS: BLOCKED: ANSWER: 1: production",
        created_at: "2026-12-07T18:55:00Z",
      },
      {
        id: "report-1",
        text: "PROGRESS: BLOCKED: TEXT: Need a choice\n" +
          "PROGRESS: BLOCKED: QUESTION: Which environment?\n" +
          "PROGRESS: BLOCKED: QUESTION: Which account?",
        created_at: "2026-12-07T18:50:00Z",
      },
    ]);

    const admitted = await ingestBlockedAnswers(repository as never, "main", "ob-1", {
      reportId: "report-1",
      answers: [
        { number: 1, question: "Which environment?", answer: "staging" },
        { number: 2, question: "Which account?", answer: "operator" },
      ],
    });

    expect(writes).toEqual([{ kind: "comment", id: "ob-1", text:
      "PROGRESS: BLOCKED: ANSWER: 2: operator" }]);
    expect(admitted.answers).toEqual([
      { number: 1, question: "Which environment?", answer: "production" },
      { number: 2, question: "Which account?", answer: "operator" },
    ]);
  });

  it("does not append a duplicate when every submitted question is already answered", async () => {
    const { repository, writes } = harness([
      {
        id: "answer-1",
        text: "PROGRESS: BLOCKED: ANSWER: 1: staging",
        created_at: "2026-12-07T18:55:00Z",
      },
      {
        id: "report-1",
        text: "PROGRESS: BLOCKED: QUESTION: Which environment?",
        created_at: "2026-12-07T18:50:00Z",
      },
    ]);

    await expect(ingestBlockedAnswers(repository as never, "main", "ob-1", {
      reportId: "report-1",
      answers: [{ number: 1, question: "Which environment?", answer: "staging" }],
    })).resolves.toMatchObject({
      answers: [{ number: 1, question: "Which environment?", answer: "staging" }],
    });
    expect(writes).toHaveLength(0);
  });

  it("refuses a stale report without writing", async () => {
    const { repository, writes } = harness([
      {
        id: "new-report",
        text: "PROGRESS: BLOCKED: QUESTION: Which account?",
        created_at: "2026-12-07T18:55:00Z",
      },
      {
        id: "old-report",
        text: "PROGRESS: BLOCKED: QUESTION: Which environment?",
        created_at: "2026-12-07T18:50:00Z",
      },
    ]);

    await expect(ingestBlockedAnswers(repository as never, "main", "ob-1", {
      reportId: "old-report",
      answers: [{ number: 1, question: "Which environment?", answer: "staging" }],
    })).rejects.toMatchObject({ code: "STALE_QUESTIONS" });
    expect(writes).toHaveLength(0);
  });

  it("uses a described runtime run state and invalidates after ingestion", async () => {
    const { repository } = harness([
      {
        id: "report-1",
        text: "PROGRESS: BLOCKED: QUESTION: Which environment?",
        created_at: "2026-12-07T18:50:00Z",
      },
    ]);
    const invalidate = vi.fn();
    const deps = blockedAnswerDispatchDeps({
      client: { request: vi.fn(async () => ({ session: { hasActiveRun: false } })) },
      repository: repository as never,
      invalidate,
    });
    await expect(deps.readRunState("main", "ob-1", "agent:writer:factory:test"))
      .resolves.toBe(false);
    await deps.ingestUnblockAnswers("main", "ob-1", {
      reportId: "report-1",
      answers: [{ number: 1, question: "Which environment?", answer: "staging" }],
    });
    expect(invalidate).toHaveBeenCalledWith("main");
  });
});
