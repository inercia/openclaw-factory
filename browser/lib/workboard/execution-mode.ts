import {
  classifyTicketExecution,
  hasTicketCodeEvidence,
  type TicketExecutionClassification,
} from "../../../src/shared/ticket-execution-mode.ts";
import type { RankingWorktreePolicy } from "../../../src/shared/scheduler-ranking.ts";
import type { FactoryCard } from "./types.ts";

export function classifyFactoryCardExecution(
  card: FactoryCard,
  worktreePolicy: RankingWorktreePolicy = "off",
): TicketExecutionClassification | undefined {
  const ticket = card.metadata?.tickets;
  if (!ticket) return undefined;
  const classifiedTicket = ticket as typeof ticket & { readonly requirementError?: string };
  return classifyTicketExecution({
    repository: ticket.repository,
    worktreeMode: ticket.worktreeMode,
    worktree: ticket.worktree,
    worktreeBranch: ticket.worktreeBranch,
    integrationOverride: ticket.integrationChoice,
    integrationChoiceError: ticket.integrationChoiceError,
    requirementError: classifiedTicket.requirementError,
    hasCodeEvidence: hasTicketCodeEvidence(card.metadata),
    workdir: ticket.workdir,
  }, { worktreePolicy });
}

