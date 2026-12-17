/**
 * Assignee repair result shared by the Gateway and the Control UI.
 *
 * The repair itself is a bounded guarded write in
 * `src/factory/store/assignee-repair.ts`; the UI only renders the result.
 */

export interface RepairResult {
  readonly issueId: string;
  readonly status: "repaired" | "unchanged" | "busy" | "ambiguous" | "not_detected" | "conflict" | "unavailable" | "audit_failed";
  readonly previous: string;
  readonly assignee?: string;
  readonly message?: string;
}
