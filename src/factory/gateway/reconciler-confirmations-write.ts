import { parseDeliveryRecords } from "../../shared/delivery-records.ts";
import type { FactoryViewerCaller } from "./contracts.ts";
import { assertAllowed, assertKeys, isRecord, ISSUE_ID, ViewerFailure } from "./rpc.ts";
import type { WriteContext } from "./context.ts";

const COMMENT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SHA = /^[0-9a-f]{7,40}$/i;

export function registerReconcilerConfirmationWrite(context: WriteContext): void {
  const { options, registerWrite, authorizer, requireWritableWorkspace, schemaVersion } = context;
  registerWrite("factory.write.delivery.reconciler.confirm", async (params, caller: FactoryViewerCaller) => {
    assertKeys(params, ["workspaceId", "entries"]);
    const workspaceId = await requireWritableWorkspace(params, caller);
    if (!Array.isArray(params.entries) || params.entries.length < 1 || params.entries.length > 50) {
      throw new ViewerFailure("INVALID_REQUEST", "entries must contain from 1 to 50 approvals");
    }
    if (!options.reconcilerConfirmations) {
      throw new ViewerFailure("UNAVAILABLE", "Reconciler confirmation persistence is unavailable");
    }
    const entries = params.entries.map((value) => {
      if (!isRecord(value)) throw new ViewerFailure("INVALID_REQUEST", "Each entry must be an object");
      assertKeys(value, ["issueId", "commentId", "sha"]);
      if (typeof value.issueId !== "string" || !ISSUE_ID.test(value.issueId)) {
        throw new ViewerFailure("INVALID_REQUEST", "Each entry requires a valid issueId");
      }
      if (typeof value.commentId !== "string" || !COMMENT_ID.test(value.commentId)) {
        throw new ViewerFailure("INVALID_REQUEST", "Each entry requires a valid commentId");
      }
      if (typeof value.sha !== "string" || !SHA.test(value.sha)) {
        throw new ViewerFailure("INVALID_REQUEST", "Each entry requires a valid SHA");
      }
      return { ticketId: value.issueId, commentId: value.commentId, sha: value.sha.toLowerCase() };
    });

    for (const entry of entries) {
      const result = await options.repository.comments(workspaceId, entry.ticketId);
      if (!result.ok || !Array.isArray(result.value)) {
        throw new ViewerFailure("CONFLICT", `Comments for ${entry.ticketId} could not be read`);
      }
      const comments = result.value.filter((row): row is {
        id: string; text: string; created_at: string; author?: string;
      } => isRecord(row) && typeof row.id === "string" && typeof row.text === "string" &&
        typeof row.created_at === "string");
      const comment = comments.find((row) => row.id === entry.commentId);
      if (!comment) {
        throw new ViewerFailure("CONFLICT", `Comment ${entry.commentId} does not exist`);
      }
      const record = parseDeliveryRecords([comment]).records.find((item) => item.commentId === entry.commentId);
      if (!record || record.kind !== "review") {
        throw new ViewerFailure("CONFLICT", `Comment ${entry.commentId} is not a REVIEW record`);
      }
      if (record.sha !== entry.sha) {
        throw new ViewerFailure("CONFLICT", `Comment ${entry.commentId} does not match the supplied SHA`);
      }
    }
    await assertAllowed(authorizer, caller, workspaceId);
    const confirmedBy = caller.authority?.attributionProfileId || "operator";
    const confirmed = await options.reconcilerConfirmations.confirm(workspaceId, entries, { confirmedBy });
    return { schemaVersion, workspaceId, confirmed };
  });
}
