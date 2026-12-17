import type { BoardGetParams, SessionsCreateResult } from "@openclaw/gateway-protocol";
import {
  isRecord,
  normalizeOptionalString,
  truncateUtf16Safe,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import { replaceCard, factoryCardRunId, factoryCardSessionKey } from "./card-state.ts";
import { runFactoryCardMutation } from "./mutations.ts";
import { normalizeCardPayload } from "./normalization.ts";
import {
  getFactoryState,
  notifyFactory,
  factoryMutationsReady,
  type FactoryClientContext,
} from "./runtime.ts";
import { factoryCardSessionTarget } from "./session-resolution.ts";
import type {
  FactoryCard,
  FactoryExecutionEngine,
  FactoryExecutionMode,
  FactoryUiState,
} from "./types.ts";
import { classifyTicketExecution } from "../../../src/shared/ticket-execution-mode.ts";
import { resolveSessionWorkspace } from "../../../src/shared/session-workspace.ts";

const FACTORY_ENGINE_MODELS = {
  codex: "openai/gpt-6-astra",
  claude: "anthropic/claude-sonnet-4-6",
} as const;
const FACTORY_SESSION_LABEL_MAX_CHARS = 512;

export function canStartFactoryCard(card: FactoryCard): boolean {
  return !factoryCardSessionKey(card);
}

export function startRepositoryDecision(card: FactoryCard): "required" | "optional" | null {
  const ticket = card.metadata?.tickets;
  // Native Factory rows always carry this envelope. Synthetic or legacy cards
  // without native metadata retain the historical agent-default behaviour;
  // only an actual ticket that lacks both keys needs the choice.
  if (!ticket || ticket.repository?.trim()) return null;
  const classification = classifyTicketExecution({
    repository: ticket.repository,
    worktreeMode: ticket.worktreeMode,
    worktree: ticket.worktree,
    worktreeBranch: ticket.worktreeBranch,
    integrationOverride: ticket.integrationChoice,
    integrationChoiceError: ticket.integrationChoiceError,
    workdir: ticket.workdir,
  }, { worktreePolicy: "off" });
  if (classification.ok && classification.mode === "no-checkout") return null;
  const mode = ticket.worktreeMode;
  if (mode === "none") return null;
  return mode === "managed" ? "required" : "optional";
}

/** Records exactly the repository/worktree choice required by manual Start. */
export async function assignFactoryStartRepository(
  params: FactoryClientContext & {
    card: FactoryCard;
    repository?: string;
    worktreeMode: "managed" | "none";
  },
): Promise<FactoryCard | null> {
  const result = await runFactoryCardMutation(
    {
      ...params,
      cardId: params.card.id,
      reconcileConflict: false,
      intent: "update:repository",
    },
    async (state, client) => {
      const payload = await client.request("factory.cards.update", {
        id: params.card.id,
        expectedUpdatedAt: params.card.updatedAt,
        expectedStatus: params.card.status,
        patch: {
          ...(params.repository ? { repository: params.repository } : {}),
          worktreeMode: params.worktreeMode,
        },
      });
      const card = normalizeCardPayload(payload);
      replaceCard(state, card);
      return card;
    },
  );
  return result === false ? null : result;
}

/**
 * Opens a conversation about the ticket: reuses its linked session, restores an
 * archived one, or creates and links the primary session with the dashboard's
 * discussion prompt. Nothing about the ticket changes; a refusal leaves the
 * card as it was and reports why.
 */
export async function discussFactorySession(
  params: FactoryClientContext & {
    card: FactoryCard;
    /** Dashboard default agent, used only when the ticket is unassigned. */
    agentId?: string;
  },
): Promise<BoardGetParams | null> {
  const target = await runFactoryCardMutation(
    {
      host: params.host,
      client: params.client,
      cardId: params.card.id,
      reconcileConflict: false,
      intent: "discuss",
    },
    async (_state, client) => {
      const response = await client.request("factory.cards.discuss", {
        id: params.card.id,
        ...(params.agentId ? { agentId: params.agentId } : {}),
      });
      if (!isRecord(response) || typeof response.sessionKey !== "string" || !response.sessionKey) {
        return null;
      }
      const agentId = typeof response.agentId === "string" && response.agentId
        ? response.agentId
        : undefined;
      return {
        sessionKey: response.sessionKey,
        ...(agentId ? { agentId } : {}),
      } satisfies BoardGetParams;
    },
  );
  return target === false ? null : target;
}

/**
 * The session workflow a manual action reuses. `start` begins or continues
 * open work; `resume` continues work that was stopped (blocked or deferred)
 * and is the shared workflow behind every resume entry point.
 */
export type FactoryLaunchIntent = "start" | "resume";

/** Why Start needs a decision before it creates a session. */
export interface StartRecoveryPrompt {
  readonly ticketId: string;
  readonly status: string;
  readonly reason: "missing-link" | "archived-link";
  readonly archivedSessions: readonly string[];
}

function startRecoveryOf(error: unknown): StartRecoveryPrompt | null {
  if (!isRecord(error) || error.code !== "LINK_RECOVERY_REQUIRED") return null;
  const details = error.details;
  if (!isRecord(details) || details.type !== "factory_start_recovery") return null;
  const reason = details.reason;
  if (reason !== "missing-link" && reason !== "archived-link") return null;
  const ticketId = typeof details.ticketId === "string" ? details.ticketId : "";
  if (!ticketId) return null;
  return {
    ticketId,
    status: typeof details.status === "string" ? details.status : "",
    reason,
    archivedSessions: Array.isArray(details.archivedSessions)
      ? details.archivedSessions.filter((key): key is string => typeof key === "string")
      : [],
  };
}

/** The word a refusal uses for a status that cannot start work. */
function statusPhrase(status: string): string {
  return status.replaceAll("_", " ");
}

function assertCurrentCard(state: FactoryUiState, card: FactoryCard): void {
  const current = state.cards.find((candidate) => candidate.id === card.id);
  // Page hiding closes admission; an existing action still owns this revision.
  if (!current || current.updatedAt !== card.updatedAt) {
    // A card that moved while the drawer was open is reported by the status it
    // has now, not by a generic "it changed" (ob-3i5.74).
    if (current && current.status !== card.status) {
      throw new Error(`${current.id} is ${statusPhrase(current.status)} now`);
    }
    throw new Error("This card changed. Refresh its details before starting or stopping it.");
  }
}

function buildCardSessionLabel(card: FactoryCard): string {
  const suffix = card.id.trim().slice(0, 8) || "card";
  const title = card.title.trim() || "Factory card";
  const suffixText = ` (${suffix})`;
  if (title.length + suffixText.length <= FACTORY_SESSION_LABEL_MAX_CHARS) {
    return `${title}${suffixText}`;
  }
  const titleMax = FACTORY_SESSION_LABEL_MAX_CHARS - suffixText.length;
  return `${truncateUtf16Safe(title, titleMax - 3).trimEnd()}...${suffixText}`;
}

function factoryRunWasAborted(result: unknown): boolean {
  return (
    isRecord(result) &&
    (result.aborted === true || (Array.isArray(result.runIds) && result.runIds.length > 0))
  );
}

export async function startFactoryCard(
  params: FactoryClientContext & {
    card: FactoryCard;
    engine?: FactoryExecutionEngine;
    mode?: FactoryExecutionMode;
    /** Which session workflow to reuse; ordinary Start by default. */
    intent?: FactoryLaunchIntent;
    /**
     * The person already confirmed starting this ticket now. Only the shared
     * move confirmation sets it, for a deferred ticket whose stored schedule
     * would otherwise refuse an ordinary start.
     */
    startNow?: boolean;
    /**
     * Asked once when the ticket has no live session but is not open. Declining
     * leaves the ticket untouched; without a prompt the transport error stands.
     */
    askStartRecovery?: (prompt: StartRecoveryPrompt) => boolean | Promise<boolean>;
  },
): Promise<string | null> {
  const initialState = getFactoryState(params.host);
  if (!params.client || !factoryMutationsReady(initialState) || initialState.dispatching) {
    // Admission is the registry's: a duplicate Start joins the running launch
    // and a conflicting action is reported, never dropped (ob-3i5.226.5).
    return null;
  }
  const engine = params.engine;
  const intent = params.intent ?? "start";
  const mode = params.mode ?? "autonomous";
  // Each workflow owns its source statuses: Start continues open or in-progress
  // work, Resume continues work that was stopped. Anything else is reported as
  // the state the store holds now, never forced.
  const allowedStatuses: readonly string[] =
    intent === "resume"
      ? ["in_progress", "blocked", "deferred"]
      : params.startNow
        ? ["open", "in_progress", "deferred"]
        : ["open", "in_progress"];
  const model =
    engine === "codex" || engine === "claude" ? FACTORY_ENGINE_MODELS[engine] : undefined;
  const scheduledAt = params.card.metadata?.automation?.scheduledAt;
  initialState.error = null;
  // A confirmed resume from deferred is a start now: the person already chose
  // to override the stored schedule, so the scheduled-time refusal does not
  // apply to it.
  if (
    intent === "start" &&
    params.startNow !== true &&
    mode === "autonomous" &&
    (typeof scheduledAt === "number"
      ? scheduledAt > Date.now()
      : params.card.status === "deferred")
  ) {
    initialState.error = "Scheduled cards cannot start before their scheduled time.";
    notifyFactory(params.host);
    return null;
  }
  const mutationResult = await runFactoryCardMutation(
    {
      ...params,
      cardId: params.card.id,
      reconcileConflict: false,
      // A resume and a start are different intents; a model change is another.
      intent: `${intent}:${mode}:${engine ?? "default"}`,
    },
    async (state, client) => {
      const current = state.cards.find((candidate) => candidate.id === params.card.id);
      // The same admission the button uses, re-read where the write happens: a
      // ticket the snapshot already knows in another workflow's status never
      // reaches the transport, and the message names that status.
      if (current && !allowedStatuses.includes(current.status)) {
        throw new Error(`${current.id} is ${statusPhrase(current.status)} now`);
      }
      assertCurrentCard(state, params.card);
      if (mode === "autonomous") {
        // The transport owns link resolution: it resumes a live linked session
        // (or explains why it cannot) instead of launching a second one.
        const separator = model?.indexOf("/") ?? -1;
        const request = {
          id: params.card.id,
          // Resume reuses one fixed workflow prompt; only Start takes a model.
          ...(intent === "resume"
            ? {}
            : separator > 0
              ? { provider: model?.slice(0, separator), model: model?.slice(separator + 1) }
              : {}),
          ...(params.startNow ? { startNow: true } : {}),
        };
        const method = intent === "resume" ? "factory.cards.resume" : "factory.cards.start";
        let payload: unknown;
        try {
          payload = await client.request(method, request);
        } catch (error) {
          // An in-progress ticket with no live session is recoverable, but the
          // transport asks before creating a replacement. Declining writes
          // nothing and starts nothing.
          const recovery = intent === "start" ? startRecoveryOf(error) : null;
          if (!recovery || !params.askStartRecovery) throw error;
          if (!(await params.askStartRecovery(recovery))) {
            state.error =
              "This ticket is in progress and has no live session. No new session was created.";
            notifyFactory(params.host);
            console.info(`[factory] Start ${params.card.id} recovery declined; no session created`);
            return null;
          }
          payload = await client.request(method, { ...request, confirm: true });
        }
        assertCurrentCard(state, params.card);
        const card = normalizeCardPayload(payload);
        replaceCard(state, card);
        // A recorded worktree that could not be used never blocks the start in
        // auto mode, but it must stay visible: say which path and why.
        const workspaceWarning = (payload as { workspaceWarning?: unknown })?.workspaceWarning;
        if (typeof workspaceWarning === "string" && workspaceWarning) {
          state.error = workspaceWarning;
          notifyFactory(params.host);
        }
        // A stale reservation released before this Start succeeded is a note,
        // not a failure: it never blocks the launch or the open step.
        const worktreeRecovery = (payload as { worktreeRecovery?: unknown })?.worktreeRecovery;
        if (typeof worktreeRecovery === "string" && worktreeRecovery) {
          state.error = worktreeRecovery;
          notifyFactory(params.host);
        }
        // The transport returns the session it actually created or resumed.
        // The card cannot carry that link: the link lives on the session, so a
        // fresh card usually has no sessionKey yet and relying on it would
        // silently skip the open step (ob-3i5.56).
        const sessionKey =
          normalizeOptionalString((payload as { sessionKey?: unknown })?.sessionKey) ??
          factoryCardSessionKey(card);
        return sessionKey ?? null;
      }
      if (!canStartFactoryCard(params.card)) {
        throw new Error(
          "This card already has an execution. Refresh its details or use Edit to clear its session link before starting another.",
        );
      }
      const shouldClearManualSchedule = params.card.metadata?.automation?.scheduledAt !== undefined;
      const shouldUnscheduleManual = params.card.status === "deferred";
      const nextCardStatus = shouldUnscheduleManual ? "open" : params.card.status;
      const ticket = params.card.metadata?.tickets;
      let workdir = ticket?.workdir;
      if (ticket?.integrationChoice === "none") {
        const plan = await resolveSessionWorkspace({
          row: {
            repository: ticket.repository,
            worktreeMode: ticket.worktreeMode,
            worktree: ticket.worktree,
            worktreeBranch: ticket.worktreeBranch,
            integrationOverride: ticket.integrationChoice,
            integrationChoiceError: ticket.integrationChoiceError,
            hasCodeEvidence: Boolean(
              params.card.metadata?.delivery?.worktreePath ||
              params.card.metadata?.delivery?.implementationSha ||
              params.card.metadata?.delivery?.publication ||
              params.card.metadata?.delivery?.integration,
            ),
            workdir: ticket.workdir,
          },
          ticketId: params.card.id,
          policy: { mode: "off" },
          inspect: async () => ({ ok: false }),
        });
        workdir = plan.cwd;
      }
      const result = await client.request<SessionsCreateResult>("sessions.create", {
        ...(params.card.agentId ? { agentId: params.card.agentId } : {}),
        label: buildCardSessionLabel(params.card),
        ...(model ? { model } : {}),
        // ticket: a ticket that declares a directory starts its session there.
        ...(workdir ? { cwd: workdir } : {}),
      });
      const sessionKey = normalizeOptionalString(result?.key);
      if (!sessionKey) {
        throw new Error("sessions.create returned no key");
      }
      assertCurrentCard(state, params.card);
      const now = Date.now();
      const payload = await client.request("factory.cards.update", {
        id: params.card.id,
        expectedUpdatedAt: params.card.updatedAt,
        patch: {
          status: nextCardStatus,
          ...(shouldClearManualSchedule ? { scheduledAt: null } : {}),
          sessionKey,
          runId: null,
          ...(engine
            ? {
                execution: {
                  id: params.card.execution?.id ?? `${params.card.id}:agent-session`,
                  kind: "agent-session",
                  engine,
                  mode: "manual",
                  status: "idle",
                  startedAt: now,
                  updatedAt: now,
                  ...(model ? { model } : {}),
                  sessionKey,
                },
              }
            : { execution: null }),
        },
      });
      assertCurrentCard(state, params.card);
      replaceCard(state, normalizeCardPayload(payload));
      return sessionKey;
    },
  );
  return mutationResult === false ? null : mutationResult;
}

export async function stopFactoryCard(
  params: FactoryClientContext & {
    card: FactoryCard;
    session?: BoardGetParams;
  },
) {
  const linkedSessionKey = factoryCardSessionKey(params.card);
  // Stop is an operation on the exact recorded native owner, not a session
  // navigation. Keep aborting a legacy key supported without making that key
  // directly openable in the Session control.
  const session = factoryCardSessionTarget(
    params.session ?? (linkedSessionKey ? { sessionKey: linkedSessionKey } : undefined),
  );
  if (!linkedSessionKey) {
    return;
  }
  await runFactoryCardMutation(
    {
      ...params,
      cardId: params.card.id,
      reconcileConflict: false,
      intent: "stop",
    },
    async (state, client) => {
      const assertCurrent = () => assertCurrentCard(state, params.card);
      assertCurrent();
      let sessionAborted = false;
      if (session) {
        const runId = factoryCardRunId(params.card);
        const targetedAbort = await client.request("chat.abort", {
          ...session,
          ...(runId ? { runId } : {}),
        });
        assertCurrent();
        sessionAborted = factoryRunWasAborted(targetedAbort);
        // A stale card run id aborts nothing; retry session-wide before giving up.
        if (!sessionAborted && runId) {
          sessionAborted = factoryRunWasAborted(await client.request("chat.abort", session));
        }
      }
      assertCurrent();
      if (!sessionAborted) {
        if (!session) {
          throw new Error(
            "Refresh this card's session details before stopping it, or use Edit to choose its session.",
          );
        }
        return;
      }
      const payload = await client.request("factory.cards.update", {
        id: params.card.id,
        expectedUpdatedAt: params.card.updatedAt,
        patch: {
          status: "blocked",
          ...(params.card.execution
            ? {
                execution: {
                  ...params.card.execution,
                  status: "blocked",
                  updatedAt: Date.now(),
                },
              }
            : {}),
        },
      });
      assertCurrent();
      replaceCard(state, normalizeCardPayload(payload));
    },
  );
}
