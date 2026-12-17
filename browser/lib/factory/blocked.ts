/**
 * Blocked-report compatibility exports for browser consumers.
 *
 * The parser lives in the shared layer so manual Resume and scheduler recovery
 * apply the same newest-report and pending-question semantics.
 */
export {
  latestBlockedReport,
  pendingQuestions,
  type BlockedAnswer,
  type BlockedQuestion,
  type BlockedReport,
} from "../../../src/shared/blocked-report.ts";
