/**
 * Phase-agent resolution and capability preflight for delivery.
 *
 * The store policy may name a Gateway agent for review and for integration.
 * Absent, empty and `inherit` all mean the ticket assignee, so a store without
 * the keys resolves exactly as before. Resolution is pure and shared by every
 * caller; no phase re-implements the default.
 *
 * Resolution is not capability. A named agent still has to reach the ticket
 * checkout with the access the phase needs, so `preflightPhaseAgent` returns
 * typed problems instead of silently falling back to the assignee. The
 * preflight is authoritative at dispatch time and advisory when settings are
 * saved.
 */

import type { DeliveryPolicy } from "../../shared/delivery-policy.ts";

/** Stored value that explicitly delegates the phase to the ticket assignee. */
export const DELIVERY_AGENT_INHERIT = "inherit";

export type DeliveryPhase = "review" | "integration";

/** Converts a stored value to an agent id; empty and `inherit` mean "ticket". */
export function normalizeDeliveryAgentId(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed === "" || trimmed === DELIVERY_AGENT_INHERIT ? undefined : trimmed;
}

export type DeliveryAgentSource = "ticket" | "store";

export type DeliveryAgentProblemCode =
  | "agent_unknown"
  | "agent_access_denied"
  | "agent_not_writable";

export interface DeliveryAgentProblem {
  readonly code: DeliveryAgentProblemCode;
  readonly agentId: string;
  readonly phase: DeliveryPhase;
  /** Checkout the phase needs; present for capability problems. */
  readonly path?: string;
  readonly message: string;
}

export type PhaseAgentResolution =
  | { readonly ok: true; readonly agentId: string; readonly source: DeliveryAgentSource }
  | { readonly ok: false; readonly problem: DeliveryAgentProblem };

export interface ResolvePhaseAgentInput {
  readonly policy: Pick<DeliveryPolicy, "review" | "integration">;
  readonly phase: DeliveryPhase;
  readonly assignee?: string | null;
  /**
   * Live Gateway roster. `null` or `undefined` means the roster is
   * unavailable, so only a non-empty id is required.
   */
  readonly roster?: readonly string[] | null;
}

/** Selects the agent for a phase; the single source of the inherit default. */
export function resolvePhaseAgent(input: ResolvePhaseAgentInput): PhaseAgentResolution {
  const configured = input.phase === "review"
    ? normalizeDeliveryAgentId(input.policy.review?.agent)
    : normalizeDeliveryAgentId(input.policy.integration?.agent);
  const source: DeliveryAgentSource = configured ? "store" : "ticket";
  const agentId = configured ?? normalizeDeliveryAgentId(input.assignee);
  if (!agentId) {
    return {
      ok: false,
      problem: {
        code: "agent_unknown",
        agentId: "",
        phase: input.phase,
        message: input.phase === "review"
          ? "no review agent is configured and the ticket has no assignee"
          : "no integration agent is configured and the ticket has no assignee",
      },
    };
  }
  if (input.roster != null && !input.roster.includes(agentId)) {
    return {
      ok: false,
      problem: {
        code: "agent_unknown",
        agentId,
        phase: input.phase,
        message: `${agentId} is not a Gateway agent in the live roster`,
      },
    };
  }
  return { ok: true, agentId, source };
}

export type DeliveryAgentFileAccess = "none" | "read" | "write";

export interface DeliveryAgentAccess {
  /** Host filesystem access to the mounted checkout. */
  readonly filesystem: DeliveryAgentFileAccess;
  /** Whether the agent can run git, tests and integration commands. */
  readonly exec: boolean;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function stringList(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.filter((entry): entry is string => typeof entry === "string");
}

/**
 * Derives an agent's effective checkout access from the Gateway config.
 *
 * The session is launched with an explicit worktree `cwd`, so a different
 * agent does not need that path as its own workspace. What can still block it:
 * a sandbox with `mode: all` (or `non-main` for a non-main agent) and
 * `workspaceAccess: none | ro`, or a tool policy that denies `exec`.
 * Shell-level git policy is beyond the readable config; callers that can
 * inspect it pass an explicit `access` instead.
 */
export function readDeliveryAgentAccess(config: unknown, agentId: string): DeliveryAgentAccess {
  const agents = record(record(config)?.agents);
  const defaults = record(agents?.defaults);
  const entries = record(agents?.entries);
  const entry = record(entries?.[agentId]);
  const sandbox = record(entry?.sandbox) ?? record(defaults?.sandbox);
  const mode = typeof sandbox?.mode === "string" ? sandbox.mode : "off";
  const workspaceAccess = typeof sandbox?.workspaceAccess === "string"
    ? sandbox.workspaceAccess
    : "none";
  const sandboxed = mode === "all" || (mode === "non-main" && agentId !== "main");
  const filesystem: DeliveryAgentFileAccess = !sandboxed
    ? "write"
    : workspaceAccess === "rw"
      ? "write"
      : workspaceAccess === "ro"
        ? "read"
        : "none";

  const tools = record(entry?.tools) ?? record(defaults?.tools);
  const deny = stringList(tools?.deny) ?? [];
  const allow = stringList(tools?.allow);
  const exec = !deny.includes("exec") && (!allow || allow.includes("exec"));
  return { filesystem, exec };
}

export interface PreflightPhaseAgentInput {
  readonly phase: DeliveryPhase;
  readonly agentId: string;
  /** Verified ticket checkout the phase must reach. */
  readonly path: string;
  readonly access: DeliveryAgentAccess;
  /** Live roster; `null`/`undefined` skips the membership check. */
  readonly roster?: readonly string[] | null;
}

export type PhaseAgentPreflight =
  | { readonly ok: true }
  | { readonly ok: false; readonly problems: readonly DeliveryAgentProblem[] };

/** Returns every reason the agent cannot work on the checkout for this phase. */
export function preflightPhaseAgent(input: PreflightPhaseAgentInput): PhaseAgentPreflight {
  const problems: DeliveryAgentProblem[] = [];
  if (input.roster != null && !input.roster.includes(input.agentId)) {
    problems.push({
      code: "agent_unknown",
      agentId: input.agentId,
      phase: input.phase,
      message: `${input.agentId} is not a Gateway agent in the live roster`,
    });
    return { ok: false, problems };
  }
  const { filesystem, exec } = input.access;
  if (filesystem === "none") {
    problems.push({
      code: "agent_access_denied",
      agentId: input.agentId,
      phase: input.phase,
      path: input.path,
      message: `${input.agentId} has no filesystem access to the ticket checkout at ${input.path}`,
    });
  } else if (input.phase === "integration" && filesystem !== "write") {
    problems.push({
      code: "agent_not_writable",
      agentId: input.agentId,
      phase: input.phase,
      path: input.path,
      message: `${input.agentId} needs write access to integrate from the checkout at ${input.path}`,
    });
  }
  if (!exec) {
    problems.push({
      code: "agent_access_denied",
      agentId: input.agentId,
      phase: input.phase,
      path: input.path,
      message: input.phase === "review"
        ? `${input.agentId} cannot run git or tests in the checkout at ${input.path}`
        : `${input.agentId} cannot run git or merge commands for the checkout at ${input.path}`,
    });
  }
  return problems.length ? { ok: false, problems } : { ok: true };
}

export interface PreflightResolvedPhaseAgentInput extends ResolvePhaseAgentInput {
  readonly path: string;
  readonly access: DeliveryAgentAccess;
}

/** Resolve and preflight in one step; a resolution problem is returned as-is. */
export function preflightResolvedPhaseAgent(
  input: PreflightResolvedPhaseAgentInput,
): PhaseAgentPreflight & { readonly resolution?: PhaseAgentResolution } {
  const resolution = resolvePhaseAgent(input);
  if (!resolution.ok) return { ok: false, problems: [resolution.problem], resolution };
  return {
    ...preflightPhaseAgent({
      phase: input.phase,
      agentId: resolution.agentId,
      path: input.path,
      access: input.access,
      ...(input.roster !== undefined ? { roster: input.roster } : {}),
    }),
    resolution,
  };
}

/** Stable one-line diagnostic for a settings-save advisory. */
export function formatDeliveryAgentProblems(problems: readonly DeliveryAgentProblem[]): string {
  return problems.map((problem) => problem.message).join("; ");
}
