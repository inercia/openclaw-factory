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

export interface BlockedOnTickets {
  readonly ticketIds: readonly string[];
  readonly commentId: string;
  readonly createdAt: string;
}

export type BlockedReportDiagnosticCode =
  | "blocked_on_tickets_invalid"
  | "blocked_on_tickets_ambiguous"
  | "blocked_released_invalid"
  | "blocked_released_ambiguous";

export interface BlockedReportDiagnostic {
  readonly code: BlockedReportDiagnosticCode;
  readonly commentId: string;
}

export interface BlockedReport {
  readonly text?: string;
  readonly questions: readonly BlockedQuestion[];
  /** Answers posted after this report, newest first per number. */
  readonly answers: readonly BlockedAnswer[];
  readonly commentId: string;
  readonly createdAt: string;
  readonly author?: string;
  readonly onTickets?: BlockedOnTickets;
  readonly diagnostics: readonly BlockedReportDiagnostic[];
}

function newestFirst(comments: readonly BlockedReportComment[]): BlockedReportComment[] {
  return [...comments].toSorted((left, right) =>
    right.createdAt.localeCompare(left.createdAt) || right.id.localeCompare(left.id),
  );
}

function isReportEntry(kind: string): boolean {
  return kind === "blocked-text" || kind === "blocked-question" ||
    kind === "blocked-on-tickets";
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
  const ordered = newestFirst(comments);
  const laterDiagnostics: BlockedReportDiagnostic[] = [];
  for (const [index, comment] of ordered.entries()) {
    const entries = parseProgressEntries(comment.text);
    const invalidOnTickets = entries.filter(
      (entry) => entry.diagnostic === "blocked_on_tickets_invalid",
    );
    const blocked = entries.filter((entry) => isReportEntry(entry.kind));
    const releases = entries.filter((entry) => entry.kind === "blocked-released");
    const invalidReleases = entries.filter(
      (entry) => entry.diagnostic === "blocked_released_invalid",
    );
    const startsReport = blocked.length > 0 || invalidOnTickets.length > 0;

    if ((releases.length > 0 || invalidReleases.length > 0) && !startsReport) {
      for (const _entry of invalidReleases) {
        laterDiagnostics.push({ code: "blocked_released_invalid", commentId: comment.id });
      }
      if (releases.length === 0) continue;
      if (releases.length !== 1) {
        laterDiagnostics.push({ code: "blocked_released_ambiguous", commentId: comment.id });
        continue;
      }
      if (releases.length === 1 && invalidReleases.length === 0) {
        const sourceCommentId = releases[0]!.sourceCommentId;
        const source = ordered.slice(index + 1).find((candidate) => {
          const candidateEntries = parseProgressEntries(candidate.text);
          return candidateEntries.some((entry) => isReportEntry(entry.kind)) ||
            candidateEntries.some((entry) => entry.diagnostic === "blocked_on_tickets_invalid");
        });
        const sourceEntries = source ? parseProgressEntries(source.text) : [];
        const validSource = sourceEntries.filter((entry) => entry.kind === "blocked-on-tickets");
        const sourceSignatures = new Set(validSource.map((entry) => entry.ticketIds!.join("\0")));
        const sourceValid = source?.id === sourceCommentId && validSource.length > 0 &&
          sourceSignatures.size === 1 &&
          !sourceEntries.some((entry) => entry.diagnostic === "blocked_on_tickets_invalid");
        if (sourceValid) return undefined;
      }
      if (invalidReleases.length === 0) {
        laterDiagnostics.push({ code: "blocked_released_invalid", commentId: comment.id });
      }
      continue;
    }
    if (!startsReport) continue;

    const diagnostics: BlockedReportDiagnostic[] = [
      ...laterDiagnostics,
      ...invalidOnTickets.map(() => ({
        code: "blocked_on_tickets_invalid" as const,
        commentId: comment.id,
      })),
      ...invalidReleases.map(() => ({
        code: "blocked_released_invalid" as const,
        commentId: comment.id,
      })),
    ];
    const text = blocked
      .filter((entry) => entry.kind === "blocked-text")
      .map((entry) => entry.body)
      .at(-1);
    const questions = blocked
      .filter((entry) => entry.kind === "blocked-question")
      .map((entry, questionIndex) => ({ number: questionIndex + 1, text: entry.body }));
    const onTicketEntries = blocked.filter((entry) => entry.kind === "blocked-on-tickets");
    const signatures = new Set(onTicketEntries.map((entry) => entry.ticketIds!.join("\0")));
    if (onTicketEntries.length > 1 && signatures.size > 1) {
      diagnostics.push({ code: "blocked_on_tickets_ambiguous", commentId: comment.id });
    }
    if (releases.length > 0) {
      diagnostics.push({ code: "blocked_released_ambiguous", commentId: comment.id });
    }
    const onTickets = onTicketEntries.length > 0 && invalidOnTickets.length === 0 &&
      signatures.size === 1
      ? {
          ticketIds: onTicketEntries[0]!.ticketIds!,
          commentId: comment.id,
          createdAt: comment.createdAt,
        }
      : undefined;
    return {
      ...(text ? { text } : {}),
      questions,
      answers: answersAfter(ordered.slice(0, index), questions.length),
      commentId: comment.id,
      createdAt: comment.createdAt,
      ...(comment.author ? { author: comment.author } : {}),
      ...(onTickets ? { onTickets } : {}),
      diagnostics,
    };
  }
  return undefined;
}

/** Questions for which the current report has no stored answer. */
export function pendingQuestions(report: BlockedReport): BlockedQuestion[] {
  const answered = new Set(report.answers.map((answer) => answer.number));
  return report.questions.filter((question) => !answered.has(question.number));
}
