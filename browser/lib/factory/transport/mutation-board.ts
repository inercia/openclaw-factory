import { WritesNotEnabledError } from "../adapter.ts";
import { asComments } from "../body.ts";
import { latestBlockedReport } from "../blocked.ts";
import { WRITE_ALIASES } from "./helpers.ts";
import { UNHANDLED_MUTATION, type MutationControllerScope } from "./mutation-scope.ts";

export async function requestMutationBoardMutations(
  scope: MutationControllerScope,
  method: string,
  params?: unknown,
): Promise<unknown> {
  const {
    call, resolveWorkspace, capabilitiesOf, snapshot, issueTarget, requireId,
    promptsForWorkspace, liveRowOf, cardOf,
  } = scope;
  switch (method) {
      case WRITE_ALIASES.boardUpsert: {
        if (!(await capabilitiesOf()).enabled) throw new WritesNotEnabledError(method);
        const input = (params ?? {}) as Record<string, unknown>;
        const workspaceId = await resolveWorkspace();
        return call("factory.boards.upsert", { ...input, workspaceId });
      }
      case WRITE_ALIASES.boardDelete: {
        const cap = await capabilitiesOf();
        if (!cap.enabled || !cap.allowDelete) throw new WritesNotEnabledError(method);
        const workspaceId = await resolveWorkspace();
        const input = typeof params === "object" && params !== null
          ? params as Record<string, unknown>
          : {};
        return call("factory.boards.delete", { ...input, workspaceId });
      }
      case WRITE_ALIASES.runAction: {
        if (!(await capabilitiesOf()).enabled) throw new WritesNotEnabledError(method);
        const input = (params ?? {}) as { id?: unknown; title?: unknown };
        const viewIssueId = requireId(input.id);
        const title = typeof input.title === "string" ? input.title : "";
        const { workspaceId, issueId } = await issueTarget(viewIssueId);
        // The effective list: a dashboard override replaces the plugin's.
        const action = (await promptsForWorkspace(workspaceId)).actions.find(
          (entry) => entry.title === title,
        );
        if (!action) {
          throw Object.assign(new Error("Unknown prompt action"), { code: "INVALID_REQUEST" });
        }
        const resolved = await call("factory.write.ticket.phaseDispatch", {
          workspaceId,
          ticketId: issueId,
          phase: "action",
          initiator: "manual",
          customAction: { title: action.title },
        }) as { state: string; sessionKey?: string; code?: string; reason?: string };
        if (resolved.state !== "accepted" || !resolved.sessionKey) {
          throw Object.assign(new Error(resolved.reason ?? "The phase dispatch was not accepted"), {
            code: resolved.code ?? "PHASE_DISPATCH_FAILED",
            phaseDispatch: resolved,
          });
        }
        return { sessionKey: resolved.sessionKey };
      }
      case WRITE_ALIASES.unblock: {
        if (!(await capabilitiesOf()).enabled) throw new WritesNotEnabledError(method);
        const input = (params ?? {}) as {
          id?: unknown;
          answers?: unknown;
          reportId?: unknown;
        };
        const viewIssueId = requireId(input.id);
        const submitted = new Map<number, string>();
        if (Array.isArray(input.answers)) {
          for (const entry of input.answers) {
            if (typeof entry !== "object" || entry === null) continue;
            const number = (entry as { number?: unknown }).number;
            const text = (entry as { text?: unknown }).text;
            if (
              typeof number !== "number" ||
              !Number.isInteger(number) ||
              number < 1 ||
              typeof text !== "string" ||
              !text.trim() ||
              submitted.has(number)
            ) continue;
            submitted.set(number, text.trim());
          }
        }
        if (!submitted.size) {
          throw Object.assign(new Error("Answer at least one question"), {
            code: "INVALID_REQUEST",
          });
        }
        const { workspaceId, issueId } = await issueTarget(viewIssueId);
        // The guard judges the ticket as the store has it now.
        const live = await liveRowOf(workspaceId, issueId);

        if (live.status !== "blocked" && live.status !== "deferred") {
          throw Object.assign(new Error(
            `${issueId} is ${live.status.replaceAll("_", " ")} now, so those questions are no longer waiting for an answer.`,
          ), { code: "STALE_QUESTIONS" });
        }
        const commentsPayload = await call("factory.viewer.issues.comments", {
          workspaceId,
          issueId,
        }) as { comments?: unknown; commentsError?: unknown } | undefined;
        if (commentsPayload?.commentsError || !Array.isArray(commentsPayload?.comments)) {
          throw Object.assign(new Error(
            "The ticket thread could not be read, so no answers were sent. Try again.",
          ), { code: "READ_FAILED" });
        }
        const report = latestBlockedReport(asComments(commentsPayload.comments));
        if (!report?.questions.length) {
          throw Object.assign(new Error(
            "The ticket has no blocked questions waiting for an answer now.",
          ), { code: "STALE_QUESTIONS" });
        }
        if (typeof input.reportId === "string" && input.reportId !== report.commentId) {
          throw Object.assign(new Error(
            "The blocked questions changed. Refresh the ticket before answering.",
          ), { code: "STALE_QUESTIONS" });
        }
        const questionText = new Map(report.questions.map((question) => [question.number, question.text]));
        const current = [...submitted.entries()].filter(([number]) => questionText.has(number));
        if (!current.length) {
          throw Object.assign(new Error(
            "Those questions are no longer current. Refresh the ticket.",
          ), { code: "STALE_QUESTIONS" });
        }
        const stored = new Map(report.answers.map((answer) => [answer.number, answer.text]));
        // The Gateway persists the answers before admitting the wake-up. A
        // failed restore or send therefore leaves the ticket recoverable, and
        // host-side re-reading makes retries idempotent.
        // Resume the work: reuse the linked session, or start one.
        // A resumed ticket uses the same unarchive-or-create decision as a
        // manual start: the linked session is restored or reused, and only a
        // genuinely absent link creates one (ob-3i5.34, ob-3i5.94).
        const resolved = await call("factory.write.ticket.phaseDispatch", {
          workspaceId,
          ticketId: issueId,
          phase: "unblock",
          initiator: "manual",
          unblock: {
            reportId: report.commentId,
            ...(report.text ? { blockedText: report.text } : {}),
            answers: current.map(([number, answer]) => ({
              number,
              question: questionText.get(number) ?? `Question ${number}`,
              answer: stored.get(number) ?? answer,
            })),
          },
        }) as { state: string; sessionKey?: string; code?: string; reason?: string };
        if (resolved.state !== "accepted" || !resolved.sessionKey) {
          return { card: cardOf(await snapshot(true), viewIssueId), phaseDispatch: resolved };
        }
        const sessionKey = resolved.sessionKey;

        // The ticket stays blocked until the agent runs its own guarded
        // move; the unblock prompt carries that command. The plugin never
        // reopens the ticket on the agent's behalf.
        return { card: cardOf(await snapshot(true), viewIssueId), sessionKey };
      }
      case WRITE_ALIASES.comment: {
        if (!(await capabilitiesOf()).enabled) throw new WritesNotEnabledError(method);
        const input = (params ?? {}) as { id?: unknown; body?: unknown };
        const viewIssueId = requireId(input.id);
        const text = typeof input.body === "string" ? input.body : "";
        if (!text.trim()) throw Object.assign(new Error("A comment cannot be empty"), { code: "INVALID_REQUEST" });
        const target = await issueTarget(viewIssueId);
        await call("factory.write.issue.comment", { ...target, text });
        // The panel re-reads the issue; comments are append-only.
        return { added: true };
      }
  }
  return UNHANDLED_MUTATION;
}
