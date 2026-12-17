/**
 * What the installed host actually lets a Gateway-owned service do (ob-3i5.90).
 *
 * The scheduler needs two things no browser can provide: a timer that survives
 * every client disconnecting, and a way to create a regular session from the
 * backend. The first is a documented service capability (`apiVersion: 2`,
 * `ctx.scheduler`). The second is not: `api.runtime.gateway.request` is limited
 * to bundled or trusted official plugins, so this third-party plugin can ask
 * but must not assume.
 *
 * This module keeps that distinction explicit. A capability is `allowed` only
 * when a call actually succeeded; a refusal is recorded with its exact reason
 * instead of being translated into "unsupported" or, worse, into a launch that
 * silently does nothing.
 */

export interface SchedulerGatewayRuntime {
  isAvailable?: () => Promise<boolean>;
  request?: (method: string, params?: Record<string, unknown>, options?: { scopes?: string[] }) => Promise<unknown>;
}

export interface SchedulerSessionRuntime {
  createSessionEntry?: unknown;
  listSessionEntries?: unknown;
  getSessionEntryAsync?: unknown;
  prepareSessionEntryPatch?: unknown;
}

export interface SchedulerRuntimeLike {
  readonly config?: { readonly current?: unknown };
  readonly gateway?: SchedulerGatewayRuntime;
  readonly agent?: {
    readonly session?: SchedulerSessionRuntime;
    readonly runEmbeddedAgent?: unknown;
  };
  readonly subagent?: {
    readonly run?: unknown;
    readonly waitForRun?: unknown;
  };
  readonly worktrees?: {
    readonly resolveCheckoutRoot?: unknown;
    readonly create?: unknown;
  };
}

/** How a backend Gateway request behaves on this host. */
export type GatewayRequestOutcome = "allowed" | "denied" | "unavailable" | "unknown";

export interface SchedulerHostCapabilities {
  /** `api.registerService({ apiVersion: 2 })` was used and `ctx.scheduler` exists. */
  readonly serviceScheduler: boolean;
  /** A session can be created, linked and prompted from a service callback. */
  readonly backendLaunch: boolean;
  readonly gatewayRequest: GatewayRequestOutcome;
  readonly gatewayRequestError?: string;
  /** Public runtime helpers that exist even when backend launch is blocked. */
  readonly sessionStoreRead: boolean;
  readonly sessionCreateEntry: boolean;
  readonly embeddedAgent: boolean;
  readonly subagentRun: boolean;
  readonly sessionPatch: boolean;
  readonly worktreeCreate: boolean;
}

export interface SchedulerHostInput {
  readonly runtime?: SchedulerRuntimeLike;
  readonly serviceScheduler: boolean;
  readonly probe?: {
    readonly outcome: GatewayRequestOutcome;
    readonly error?: string;
  };
}

export function inspectSchedulerHost(input: SchedulerHostInput): SchedulerHostCapabilities {
  const gateway = input.runtime?.gateway;
  const session = input.runtime?.agent?.session;
  const gatewayRequest = input.probe?.outcome ?? "unknown";
  return {
    serviceScheduler: input.serviceScheduler,
    backendLaunch: input.serviceScheduler &&
      typeof input.runtime?.subagent?.run === "function" &&
      typeof input.runtime?.subagent?.waitForRun === "function" &&
      typeof session?.prepareSessionEntryPatch === "function" &&
      typeof session?.getSessionEntryAsync === "function" &&
      typeof input.runtime?.worktrees?.resolveCheckoutRoot === "function" &&
      typeof input.runtime?.worktrees?.create === "function",
    gatewayRequest,
    ...(input.probe?.error ? { gatewayRequestError: input.probe.error } : {}),
    sessionStoreRead: typeof session?.listSessionEntries === "function",
    sessionCreateEntry: typeof session?.createSessionEntry === "function",
    embeddedAgent: typeof input.runtime?.agent?.runEmbeddedAgent === "function",
    subagentRun: typeof input.runtime?.subagent?.run === "function",
    sessionPatch: typeof session?.prepareSessionEntryPatch === "function",
    worktreeCreate: typeof input.runtime?.worktrees?.create === "function",
  };
}

function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "object" && error !== null && "message" in error) {
    return String((error as { message?: unknown }).message ?? "");
  }
  return String(error ?? "");
}

/**
 * Classify the refusal without guessing. The trust check happens before the
 * method runs, so its message is the authorization evidence; anything else is
 * recorded as unknown and keeps the error text for the operator.
 */
export function classifyGatewayRequestError(error: unknown): {
  readonly outcome: GatewayRequestOutcome;
  readonly error: string;
} {
  const message = messageOf(error) || "backend Gateway request failed";
  if (/only available to bundled or trusted official plugins/i.test(message)) {
    return { outcome: "denied", error: message };
  }
  if (/active plugin runtime scope|no active gateway|gateway is not available/i.test(message)) {
    return { outcome: "unavailable", error: message };
  }
  return { outcome: "unknown", error: message };
}

/**
 * Read-only probe. `sessions.list` changes nothing, and a refusal here proves
 * the same trusted-plugin gate that every launch call would hit.
 */
export async function probeGatewayRequest(
  runtime: SchedulerRuntimeLike | undefined,
): Promise<{ readonly outcome: GatewayRequestOutcome; readonly error?: string }> {
  if (typeof runtime?.gateway?.request !== "function") {
    return { outcome: "unavailable", error: "api.runtime.gateway.request is not exposed" };
  }
  try {
    if (typeof runtime.gateway.isAvailable === "function") {
      const available = await runtime.gateway.isAvailable();
      if (!available) {
        return {
          outcome: "unavailable",
          error: "This process holds no active Gateway request context",
        };
      }
    }
    await runtime.gateway.request("sessions.list", { limit: 1 });
    return { outcome: "allowed" };
  } catch (error) {
    return classifyGatewayRequestError(error);
  }
}

/** The link value as stored on a session entry (`pluginExtensions[plugin][ns]`). */
export interface StoredSessionLink {
  readonly pluginId: string;
  readonly namespace: string;
  readonly value: unknown;
}

export function sessionLinkOf(
  entry: { readonly pluginExtensions?: Record<string, Record<string, unknown>> } | undefined,
  pluginId: string,
  namespace: string,
): StoredSessionLink | undefined {
  const value = entry?.pluginExtensions?.[pluginId]?.[namespace];
  return value === undefined ? undefined : { pluginId, namespace, value };
}
