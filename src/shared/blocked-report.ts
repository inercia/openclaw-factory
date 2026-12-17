import { parseProgressEntries } from "./progress.ts";

/** Comment shape used by browser and scheduler blocked-report analysis. */
export interface BlockedReportComment {
  readonly id: string;
  readonly text: string;
  readonly createdAt: string;
  readonly author?: string;
}

export interface BlockedQuestion {
  /** 1-based position, matching the ANSWER marker the agent will read. */
  readonly number: number;
  readonly text: string;
}

export interface BlockedAnswer {
  /** 1-based question number taken from the ANSWER marker. */
  readonly number: number;
  readonly text: string;
  readonly commentId: string;
  readonly createdAt: string;
  readonly author?: string;
}

export interface BlockedReport {
  readonly text?: string;
  readonly questions: readonly BlockedQuestion[];
  /** Answers posted after this report, newest first per number. */
  readonly answers: readonly BlockedAnswer[];
  readonly commentId: string;
  readonly createdAt: string;
  readonly author?: string;
}

function answersAfter(
  newerComments: readonly BlockedReportComment[],
  questionCount: number,
): BlockedAnswer[] {
  const seen = new Set<number>();
  const answers: BlockedAnswer[] = [];
  for (const comment of newerComments) {
    for (const entry of parseProgressEntries(comment.text)) {
      if (entry.kind !== "blocked-answer") continue;
      const number = entry.number;
      if (number === undefined || number < 1 || number > questionCount || seen.has(number)) continue;
      seen.add(number);
      answers.push({
        number,
        text: entry.body,
        commentId: comment.id,
        createdAt: comment.createdAt,
        ...(comment.author ? { author: comment.author } : {}),
      });
    }
  }
  return answers;
}

/** Newest blocked report among newest-first comments, if any. */
export function latestBlockedReport(
  comments: readonly BlockedReportComment[],
): BlockedReport | undefined {
  for (const [index, comment] of comments.entries()) {
    const entries = parseProgressEntries(comment.text);
    const blocked = entries.filter(
      (entry) => entry.kind === "blocked-text" || entry.kind === "blocked-question",
    );
    if (!blocked.length) continue;
    const text = blocked
      .filter((entry) => entry.kind === "blocked-text")
      .map((entry) => entry.body)
      .at(-1);
    const questions = blocked
      .filter((entry) => entry.kind === "blocked-question")
      .map((entry, questionIndex) => ({ number: questionIndex + 1, text: entry.body }));
    return {
      ...(text ? { text } : {}),
      questions,
      answers: answersAfter(comments.slice(0, index), questions.length),
      commentId: comment.id,
      createdAt: comment.createdAt,
      ...(comment.author ? { author: comment.author } : {}),
    };
  }
  return undefined;
}

/** Questions for which the current report has no stored answer. */
export function pendingQuestions(report: BlockedReport): BlockedQuestion[] {
  const answered = new Set(report.answers.map((answer) => answer.number));
  return report.questions.filter((question) => !answered.has(question.number));
}
