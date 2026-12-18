import { WritesNotEnabledError } from "../adapter.ts";
import { WRITE_ALIASES } from "./helpers.ts";
import { UNHANDLED_MUTATION, type MutationControllerScope } from "./mutation-scope.ts";

export async function requestMutationSessionMutations(
  scope: MutationControllerScope,
  method: string,
  params?: unknown,
): Promise<unknown> {
  const {
    call, capabilitiesOf, snapshot, issueTarget, requireId, liveRowOf, cardOf,
    launchAttempts, startsInFlight, resumesInFlight, discussionsInFlight,
    discussionAttempts,
  } = scope;
  switch (method) {
      case WRITE_ALIASES.start: {
        if (!(await capabilitiesOf()).enabled) throw new WritesNotEnabledError(method);
        const input = (params ?? {}) as { id?: unknown; startNow?: unknown };
        const viewIssueId = requireId(input.id);
        // A confirmed move out of deferred starts now; the flag is part of the
        // request, not a property of the card, so an ordinary Start can never
        // inherit it by accident.
        const startNow = input.startNow === true;
        const { workspaceId, issueId } = await issueTarget(viewIssueId);
        const attemptKey = `${workspaceId}#${issueId}`;
        const pending = startsInFlight.get(attemptKey);
        if (pending) return pending;
        // Share the workspace plan, recovery audit and response as well as the launch.
        const start = (async () => {
          // Guards judge the store as it is now: a cached row can predate an
          // assignment, a status move or a worktree the agent just recorded.
          const live = await liveRowOf(workspaceId, issueId);
          // The board key is context for the link and the prompt only.
          const assignee = live.assignee;
          // The assignee decides the agent: an unassigned ticket has nobody to work it.
          if (!assignee) {
            throw Object.assign(
              new Error(`Assign the ticket first: ${issueId} has no assignee now`),
              { code: "UNASSIGNED" },
            );
          }
          // Only an open, already-started or explicitly deferred ticket can be
          // launched. The agent re-reads and claims it, so this check only
          // gates the button and never authorizes a status write.
          if (
            live.status !== "open" &&
            live.status !== "in_progress" &&
            !(startNow && live.status === "deferred")
          ) {
            throw Object.assign(
              new Error(
                `${issueId} is ${live.status.replaceAll("_", " ")} now`,
              ),
              { code: "WRONG_STATUS" },
            );
          }
          // A live link is resumed, an archived one is restored and resumed,
          // and only a genuinely absent link creates (ob-3i5.94). Two live
          // links are ambiguous and are never guessed between.
          try {
            const resolved = await call("factory.write.ticket.phaseDispatch", {
              workspaceId,
              ticketId: issueId,
              phase: startNow ? "resume" : "implementation",
              initiator: "manual",
            }) as { state: "accepted" | "partial" | "failed"; code?: string; reason?: string; sessionKey?: string; resolution?: "resumed" | "restored" | "created" };
            if (resolved.state !== "accepted" || !resolved.sessionKey) {
              throw Object.assign(new Error(resolved.reason ?? "The phase dispatch was not accepted"), {
                code: resolved.code ?? "PHASE_DISPATCH_FAILED",
                phaseDispatch: resolved,
              });
            }

            launchAttempts.delete(attemptKey);
            if (resolved.resolution !== "created") {
              // Auditable: a later reader can tell this from a fresh launch.
              console.info(
                `[factory] Start ${issueId} ${
                  resolved.resolution === "restored" ? "restored and resumed" : "resumed"
                } linked session ${resolved.sessionKey}`,
              );
              return {
                card: cardOf(await snapshot(true), viewIssueId),
                sessionKey: resolved.sessionKey,
                resolution: resolved.resolution,
              };
            }

            // Auditable: the new session is recorded on the ticket and in the
            // log, so a recovered start is tellable from a resumed one. The
            // comment is best effort: the session and its link are the outcome.
            if (live.status !== "open") {
              try {
                await call("factory.write.issue.comment", {
                  workspaceId,
                  issueId,
                  text:
                    `Start recovery: created a new session for a ticket that was ${live.status} with no session link (missing-link).`,
                });
              } catch {
                // Keep the successful launch; only the audit line is missing.
              }
            }
            console.info(`[factory] Start ${issueId} created a session${live.status !== "open" ? " after missing-link recovery" : ""}`);
            return {
              card: cardOf(await snapshot(true), viewIssueId),
              sessionKey: resolved.sessionKey,
              resolution: "created",
            };
          } catch (error) {
            // A created session stays recoverable: remember it so the next
            // attempt links or prompts it instead of duplicating the work. The
            // reason travels with the error so the UI can show why.
            const failure = error as {
              stage?: string;
              sessionKey?: string;
              launchCreated?: boolean;
            };
            if (
              (failure.stage === "link" || failure.stage === "send") &&
              failure.sessionKey &&
              failure.launchCreated
            ) {
              launchAttempts.set(attemptKey, failure.sessionKey);
            }
            if (!failure.stage) throw error;
            // The launch error already names its stage and carries the cause;
            // rethrowing it keeps the reason the person needs to act on.
            const launched = error instanceof Error ? error : new Error(String(error));
            throw Object.assign(launched, {
              code:
                failure.stage === "link"
                  ? "LINK_FAILED"
                  : failure.stage === "send"
                    ? "MESSAGE_FAILED"
                    : "SESSION_FAILED",
              stage: failure.stage,
            });
          }
        })();
        startsInFlight.set(attemptKey, start);
        try {
          return await start;
        } finally {
          startsInFlight.delete(attemptKey);
        }
      }
      case WRITE_ALIASES.resume: {
        if (!(await capabilitiesOf()).enabled) throw new WritesNotEnabledError(method);
        const input = (params ?? {}) as { id?: unknown };
        const viewIssueId = requireId(input.id);
        const { workspaceId, issueId } = await issueTarget(viewIssueId);
        const attemptKey = `${workspaceId}#${issueId}`;
        // One in-flight resume per ticket: a repeated click shares the first
        // answer instead of claiming twice or prompting twice.
        const pending = resumesInFlight.get(attemptKey);
        if (pending) return pending;
        const resume = (async () => {
          // The live row is the guard the person saw: a ticket that moved on
          // since the button was rendered is reported, never started from a
          // stale row.
          const live = await liveRowOf(workspaceId, issueId);
          const assignee = live.assignee;
          // Resuming is work: an unassigned ticket has nobody to wake.
          if (!assignee) {
            throw Object.assign(
              new Error(`Assign the ticket first: ${issueId} has no assignee now`),
              { code: "UNASSIGNED" },
            );
          }
          // Only stopped work is resumed; an open or in-progress ticket keeps
          // its ordinary Start action.
          if (live.status !== "blocked" && live.status !== "deferred") {
            throw Object.assign(
              new Error(`${issueId} is ${live.status.replaceAll("_", " ")} now`),
              { code: "WRONG_STATUS" },
            );
          }
          try {
            // Reuse the primary link or restore an archived one. Successful
            // archived recovery keeps the same key and returns "restored";
            // archived no-checkout recovery never creates a replacement when
            // restoration is unavailable. Ambiguous or unreadable lineage is
            // still reported without guessing.
            const resolved = await call("factory.write.ticket.phaseDispatch", {
              workspaceId,
              ticketId: issueId,
              phase: "resume",
              initiator: "manual",
            }) as { state: "accepted" | "partial" | "failed"; code?: string; reason?: string; sessionKey?: string; resolution?: "resumed" | "restored" | "created" };
            if (resolved.state !== "accepted" || !resolved.sessionKey) {
              throw Object.assign(new Error(resolved.reason ?? "The phase dispatch was not accepted"), {
                code: resolved.code ?? "PHASE_DISPATCH_FAILED",
                phaseDispatch: resolved,
              });
            }
            launchAttempts.delete(attemptKey);
            console.info(
              `[factory] Resume ${issueId} ${
                resolved.resolution === "created"
                  ? "created a session"
                  : resolved.resolution === "restored"
                    ? "restored and resumed"
                    : "resumed"
              } linked session ${resolved.sessionKey}`,
            );
            return {
              card: cardOf(await snapshot(true), viewIssueId),
              sessionKey: resolved.sessionKey,
              resolution: resolved.resolution,
            };
          } catch (error) {
            // A session created but not linked stays recoverable: the retry
            // reuses it instead of starting duplicate work.
            const failure = error as {
              stage?: string;
              sessionKey?: string;
              launchCreated?: boolean;
            };
            if (
              (failure.stage === "link" || failure.stage === "send") &&
              failure.sessionKey &&
              failure.launchCreated
            ) {
              launchAttempts.set(attemptKey, failure.sessionKey);
            }
            throw error;
          }
        })();
        resumesInFlight.set(attemptKey, resume);
        try {
          return await resume;
        } finally {
          resumesInFlight.delete(attemptKey);
        }
      }
      case WRITE_ALIASES.discuss: {
        // Opening a conversation is not work: it never moves the ticket, and it
        // is the same shared resolver Start and Resume use, so the ticket keeps
        // exactly one primary session.
        if (!(await capabilitiesOf()).enabled) throw new WritesNotEnabledError(method);
        const input = (params ?? {}) as { id?: unknown; agentId?: unknown };
        const viewIssueId = requireId(input.id);
        const { workspaceId, issueId } = await issueTarget(viewIssueId);
        const attemptKey = `${workspaceId}#${issueId}`;
        const pending = discussionsInFlight.get(attemptKey);
        if (pending) return pending;
        const discuss = (async () => {
          // The live row is the guard: a ticket assigned since the click names
          // its current owner instead of the agent the button was rendered for.
          const live = await liveRowOf(workspaceId, issueId);
          const requestedAgent = typeof input.agentId === "string" ? input.agentId.trim() : "";
          const agentId = live.assignee || requestedAgent;
          if (!agentId) {
            throw Object.assign(
              new Error(
                `Opening a session needs an agent: assign ${issueId} or choose a default agent`,
              ),
              { code: "UNASSIGNED" },
            );
          }
          try {
            const resolved = await call("factory.write.ticket.phaseDispatch", {
              workspaceId,
              ticketId: issueId,
              phase: "discussion",
              initiator: "manual",
              discussion: { agentId },
            }) as { state: "accepted" | "partial" | "failed"; code?: string; reason?: string; sessionKey?: string; resolution?: "resumed" | "restored" | "created" };
            if (resolved.state !== "accepted" || !resolved.sessionKey) {
              throw Object.assign(new Error(resolved.reason ?? "The phase dispatch was not accepted"), {
                code: resolved.code ?? "PHASE_DISPATCH_FAILED",
                phaseDispatch: resolved,
              });
            }
            // No ticket write: the session and its primary link are the whole
            // outcome, so status, assignee and comments stay as they were.
            console.info(
              `[factory] Discussion session for ${issueId} ${resolved.resolution} as ${resolved.sessionKey}`,
            );
            return {
              sessionKey: resolved.sessionKey,
              agentId,
              resolution: resolved.resolution,
            };
          } catch (error) {
            const failure = error as { stage?: string; sessionKey?: string; launchCreated?: boolean };
            if (
              (failure.stage === "link" || failure.stage === "send") &&
              failure.sessionKey &&
              failure.launchCreated
            ) {
              discussionAttempts.set(attemptKey, failure.sessionKey);
            }
            throw error;
          }
        })();
        discussionsInFlight.set(attemptKey, discuss);
        try {
          return await discuss;
        } finally {
          if (discussionsInFlight.get(attemptKey) === discuss) {
            discussionsInFlight.delete(attemptKey);
          }
        }
      }
  }
  return UNHANDLED_MUTATION;
}
