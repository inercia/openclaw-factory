import { randomUUID } from "node:crypto";
import { ISSUE_ID, METHODS, ViewerFailure, assertAllowed, assertKeys } from "./rpc.ts";
import type { WriteContext } from "./context.ts";

/** A claim a browser holds must expire even if the page never releases it. */
const CLAIM_HOLD_LIMIT_MS = 60_000;

/**
 * Host-side claim for one ticket's session resolve+create. `acquire` waits a
 * bounded time and returns a token; `release` frees it. The lock file TTL and
 * the hold limit bound a browser that disappears before releasing.
 */
export function registerSessionClaim(context: WriteContext): void {
  const { options, registerWrite, schemaVersion, authorizer, requireWritableWorkspace } = context;
  const claims = options.sessionClaim;
  if (!claims) return;
  const held = new Map<string, { release(): Promise<void>; timer: ReturnType<typeof setTimeout> }>();

  const free = async (token: string): Promise<boolean> => {
    const entry = held.get(token);
    if (!entry) return false;
    held.delete(token);
    clearTimeout(entry.timer);
    await entry.release();
    return true;
  };

  registerWrite(METHODS.sessionClaim, async (params, caller) => {
    assertKeys(params, ["workspaceId", "ticketId", "role", "action", "token"]);
    const workspaceId = await requireWritableWorkspace(params, caller);
    await assertAllowed(authorizer, caller, workspaceId);
    if (params.action === "release") {
      if (typeof params.token !== "string" || !params.token) {
        throw new ViewerFailure("INVALID_REQUEST", "token is required");
      }
      return { schemaVersion, workspaceId, released: await free(params.token) };
    }
    if (params.action !== "acquire") {
      throw new ViewerFailure("INVALID_REQUEST", "action must be acquire or release");
    }
    const ticketId = params.ticketId;
    if (typeof ticketId !== "string" || !ISSUE_ID.test(ticketId)) {
      throw new ViewerFailure("INVALID_REQUEST", "ticketId is invalid");
    }
    const role = params.role ?? "primary";
    if (role !== "primary" && role !== "reviewer" && role !== "integrator") {
      throw new ViewerFailure("INVALID_REQUEST", "role is invalid");
    }
    const handle = await claims.acquire(`${workspaceId}#${ticketId}#${role}`);
    if (!handle.held) {
      // Bounded wait elapsed: the caller proceeds and relies on convergence.
      return { schemaVersion, workspaceId, held: false };
    }
    const token = randomUUID();
    const timer = setTimeout(() => { void free(token); }, CLAIM_HOLD_LIMIT_MS);
    timer.unref?.();
    held.set(token, { release: handle.release, timer });
    return { schemaVersion, workspaceId, held: true, token };
  });
}
