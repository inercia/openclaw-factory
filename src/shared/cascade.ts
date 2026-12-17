/**
 * Cascade contract shared by the Gateway and the Control UI.
 *
 * The cascade itself is a sequence of guarded store writes and stays in
 * `src/factory/store/cascade.ts`; these declarations describe the plan it produces and
 * the outcome it reports, so the UI can render them without importing the
 * writer.
 */

export interface CascadeLimits {
  readonly maxDepth?: number;
  readonly maxDescendants?: number;
}

export interface CascadeTicket {
  readonly id: string;
  readonly title: string;
  readonly issueType: string;
  readonly status: string;
  readonly assignee: string;
}

export type CascadeDisposition = "assign" | "reassign" | "same" | "conflict" | "blocked";

export interface CascadeEntry extends CascadeTicket {
  readonly disposition: CascadeDisposition;
  readonly reason?: string;
}

export interface CascadeCaps {
  readonly maxDepth: number;
  readonly maxDescendants: number;
  /** A child epic sat at the depth bound, so its own children were not read. */
  readonly depthReached: boolean;
  /** The descendant bound was hit before the tree was exhausted. */
  readonly countReached: boolean;
  /** Parents whose children read failed; their subtrees are unknown. */
  readonly unreadable: readonly string[];
  /** Rows the store returned without an id, title or status. */
  readonly invalidRows: number;
}

export interface CascadeCounts {
  readonly found: number;
  readonly assign: number;
  readonly reassign: number;
  readonly same: number;
  readonly conflict: number;
  readonly blocked: number;
}

export interface CascadePlan {
  readonly epic: CascadeTicket;
  readonly assignee: string;
  readonly reassignExisting: boolean;
  readonly entries: readonly CascadeEntry[];
  readonly counts: CascadeCounts;
  readonly caps: CascadeCaps;
}

export interface CascadeConflict {
  readonly id: string;
  readonly title: string;
  readonly assignee: string;
}

export interface CascadeBlocked {
  readonly id: string;
  readonly title: string;
  readonly reason: string;
}

export interface CascadeFailureEntry {
  readonly id: string;
  readonly code: string;
  readonly message: string;
}

export interface CascadeOutcome {
  readonly epicId: string;
  readonly assignee: string;
  readonly assigned: readonly string[];
  readonly reassigned: readonly string[];
  readonly skippedSame: readonly string[];
  readonly conflicts: readonly CascadeConflict[];
  readonly blocked: readonly CascadeBlocked[];
  readonly failed: readonly CascadeFailureEntry[];
  readonly caps: CascadeCaps;
}

export type CascadeFailureCode =
  | "not_found"
  | "not_epic"
  | "unavailable"
  | "conflict"
  | "claim_held";

/** One assign write, as the cascade composes it. */
export interface CascadeAssignWrite {
  readonly kind: "assign";
  readonly id: string;
  readonly assignee: string;
  readonly expectedAssignee?: string;
}

export interface CascadeWriteResult {
  readonly ok: boolean;
  readonly error?: { readonly code: string; readonly message: string };
}
