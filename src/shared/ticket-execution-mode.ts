import {
  requestsManagedWorktree,
  type WorktreeIntent,
  type WorktreePolicyMode,
} from "./worktree-intent.js";

export type TicketExecutionMode = "managed" | "direct" | "no-checkout";

export type TicketExecutionRejection =
  | "managed_without_repository"
  | "legacy_checkout_metadata"
  | "integration_requirement_conflict"
  | "code_evidence_present"
  | "repository_missing";

export type TicketExecutionClassification =
  | { readonly ok: true; readonly mode: TicketExecutionMode }
  | {
      readonly ok: false;
      readonly reason: TicketExecutionRejection;
      readonly detail: string;
    };

/**
 * The delivery and checkout facts needed to choose how one ticket executes.
 * String values are accepted for the integration override so an undecoded
 * invalid value can be rejected instead of being mistaken for "none".
 */
export interface TicketExecutionRow {
  readonly repository?: string;
  readonly worktreeMode?: WorktreeIntent;
  readonly worktree?: string;
  readonly worktreeBranch?: string;
  readonly integrationOverride?: string;
  readonly integrationChoiceError?: string;
  readonly requirementError?: string;
  readonly hasCodeEvidence?: boolean;
  readonly workdir?: string;
}

export interface TicketExecutionOptions {
  readonly worktreePolicy?: WorktreePolicyMode;
}

export interface TicketCodeEvidence {
  readonly repositoryId?: string;
  readonly repositoryRoot?: string;
  readonly worktreePath?: string;
  readonly implementationSha?: string;
  readonly headSha?: string;
  readonly publication?: unknown;
  readonly integration?: unknown;
}

export interface TicketCodeEvidenceInput {
  readonly delivery?: TicketCodeEvidence;
}

/** Code provenance that makes a repository-less ticket unsafe to classify as non-code. */
export function hasTicketCodeEvidence(
  input: TicketCodeEvidence | TicketCodeEvidenceInput | undefined,
): boolean {
  const delivery = input && "delivery" in input
    ? input.delivery
    : input as TicketCodeEvidence | undefined;
  return Boolean(
    delivery?.repositoryId || delivery?.repositoryRoot || delivery?.worktreePath ||
    delivery?.implementationSha || delivery?.headSha || delivery?.publication ||
    delivery?.integration,
  );
}

const REJECTION_DETAILS: Readonly<Record<TicketExecutionRejection, string>> = {
  managed_without_repository:
    "Managed checkout intent requires a repository.",
  legacy_checkout_metadata:
    "A repository-less ticket cannot retain legacy worktree metadata.",
  integration_requirement_conflict:
    "The ticket has conflicting or invalid delivery requirement metadata.",
  code_evidence_present:
    "A repository-less ticket cannot retain code delivery evidence.",
  repository_missing:
    "Repository-backed execution requires a repository.",
};

function rejected(reason: TicketExecutionRejection): TicketExecutionClassification {
  return { ok: false, reason, detail: REJECTION_DETAILS[reason] };
}

/**
 * Classifies one ticket's execution plan without doing I/O or mutating state.
 * No-checkout is deliberately independent from the global worktree policy.
 */
export function classifyTicketExecution(
  row: TicketExecutionRow,
  { worktreePolicy }: TicketExecutionOptions,
): TicketExecutionClassification {
  const hasRepository = Boolean(row.repository?.trim());

  if (row.integrationOverride === "none" && !hasRepository) {
    if (row.worktreeMode === "managed") {
      return rejected("managed_without_repository");
    }
    if (row.worktree !== undefined || row.worktreeBranch !== undefined) {
      return rejected("legacy_checkout_metadata");
    }
    if (row.requirementError !== undefined || row.integrationChoiceError !== undefined) {
      return rejected("integration_requirement_conflict");
    }
    if (row.hasCodeEvidence === true) {
      return rejected("code_evidence_present");
    }
    return { ok: true, mode: "no-checkout" };
  }

  if (!hasRepository) return rejected("repository_missing");

  return {
    ok: true,
    mode: requestsManagedWorktree(row.worktreeMode, worktreePolicy)
      ? "managed"
      : "direct",
  };
}
