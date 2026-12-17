import { latestBlockedReport, pendingQuestions } from "../../shared/blocked-report.ts";
import { linkedRunState } from "../../shared/session-link.ts";
import { decodeCommentsPayload } from "../store/decode.ts";
import type { FactoryRepository } from "../store/repository.ts";

export interface SubmittedBlockedAnswer {
  readonly number: number;
  readonly question: string;
  readonly answer: string;
}

export interface BlockedAnswerIngestion {
  readonly reportId: string;
  readonly blockedText?: string;
  readonly answers: readonly SubmittedBlockedAnswer[];
}

export function blockedAnswerDispatchDeps(deps: {
  readonly client: { request<T = unknown>(method: string, params?: unknown): Promise<T> };
  readonly repository: Pick<FactoryRepository, "comments" | "write">;
  readonly invalidate: (workspaceId: string) => void;
}) {
  return {
    readRunState: async (_workspaceId: string, _ticketId: string, sessionKey: string) => {
      const described = await deps.client.request<{ session?: unknown }>("sessions.describe", { key: sessionKey });
      if (!described.session || typeof described.session !== "object") return undefined;
      const state = linkedRunState(described.session as { hasActiveRun?: boolean; status?: string });
      return state === "active" ? true : state === "quiet" ? false : undefined;
    },
    ingestUnblockAnswers: async (workspaceId: string, ticketId: string, input: BlockedAnswerIngestion) => {
      const admitted = await ingestBlockedAnswers(deps.repository, workspaceId, ticketId, input);
      deps.invalidate(workspaceId);
      return admitted;
    },
  };
}

function coded(message: string, code: string): Error {
  return Object.assign(new Error(message), { code });
}

/** Persist operator answers before delivery, deduplicating retries by question. */
export async function ingestBlockedAnswers(
  repository: Pick<FactoryRepository, "comments" | "write">,
  workspaceId: string,
  ticketId: string,
  input: BlockedAnswerIngestion,
): Promise<BlockedAnswerIngestion> {
  const result = await repository.comments(workspaceId, ticketId);
  if (!result.ok) {
    throw coded(
      "The ticket thread could not be read, so no answers were sent. Try again.",
      "READ_FAILED",
    );
  }
  const report = latestBlockedReport(decodeCommentsPayload(result.value));
  if (!report?.questions.length || report.commentId !== input.reportId) {
    throw coded(
      "The blocked questions changed. Refresh the ticket before answering.",
      "STALE_QUESTIONS",
    );
  }

  const questions = new Map(report.questions.map((question) => [question.number, question.text]));
  const stored = new Map(report.answers.map((answer) => [answer.number, answer.text]));
  const pending = new Set(pendingQuestions(report).map((question) => question.number));
  const submitted = new Map<number, string>();
  for (const answer of input.answers) {
    const text = answer.answer.trim();
    if (
      Number.isInteger(answer.number) && answer.number > 0 && text &&
      questions.has(answer.number) && !submitted.has(answer.number)
    ) {
      submitted.set(answer.number, text);
    }
  }
  if (!submitted.size) {
    throw coded("Those questions are no longer current. Refresh the ticket.", "STALE_QUESTIONS");
  }

  for (const [number, answer] of submitted) {
    if (!pending.has(number)) continue;
    const written = await repository.write(workspaceId, {
      kind: "comment",
      id: ticketId,
      text: `PROGRESS: BLOCKED: ANSWER: ${number}: ${answer}`,
    });
    if (!written.ok) {
      throw coded(
        written.error.message || "The answer could not be recorded. Try again.",
        written.error.code || "WRITE_FAILED",
      );
    }
    stored.set(number, answer);
  }

  return {
    reportId: report.commentId,
    ...(report.text ? { blockedText: report.text } : {}),
    answers: [...submitted].map(([number, answer]) => ({
      number,
      question: questions.get(number) ?? `Question ${number}`,
      answer: stored.get(number) ?? answer,
    })),
  };
}
