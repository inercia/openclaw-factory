/**
 * One guarded session deletion, shared by the scheduler cleanup pass and the
 * post-integration cleanup (ob-3i5.110.31).
 *
 * The only supported delete is `sessions.delete` with an exact expected session
 * id, lifecycle revision and updated-at timestamp. A caller that cannot fence
 * the row must not delete it. The capability probe performs a deliberately
 * invalid call whose exact rejection proves the method exists, the caller is
 * authorized and the schema accepts every guard, without writing anything.
 */

export interface GuardedSessionDeleteClient {
  request<T = unknown>(
    method: string,
    params?: unknown,
    options?: { scopes?: string[] },
  ): Promise<T>;
}

export interface SessionDeleteFence {
  readonly expectedSessionId: string;
  readonly expectedLifecycleRevision: string;
  readonly expectedSessionUpdatedAt: number;
}

export interface SessionDeleteRow {
  readonly sessionId?: string;
  readonly lifecycleRevision?: string;
  readonly updatedAt?: number;
}

/** A fence can only be built from a complete, finite lifecycle observation. */
export function sessionDeleteFence(row: SessionDeleteRow): SessionDeleteFence | undefined {
  if (!row.sessionId?.trim() || !row.lifecycleRevision?.trim() ||
      row.updatedAt === undefined || !Number.isFinite(row.updatedAt) || row.updatedAt < 0) {
    return undefined;
  }
  return {
    expectedSessionId: row.sessionId,
    expectedLifecycleRevision: row.lifecycleRevision,
    expectedSessionUpdatedAt: row.updatedAt,
  };
}

export function sessionDeleteMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Returns undefined when the guarded delete is available, otherwise the reason
 * it is not. A blank key cannot identify a session, so the host's exact
 * `key required` rejection is the authorization/schema proof.
 */
export async function probeGuardedSessionDelete(
  client: GuardedSessionDeleteClient,
): Promise<string | undefined> {
  try {
    await client.request("sessions.delete", {
      key: " ",
      expectedSessionId: "capability-probe",
      expectedLifecycleRevision: "capability-probe",
      expectedSessionUpdatedAt: 0,
    }, { scopes: ["operator.admin"] });
    return "Gateway did not reject the guarded delete probe";
  } catch (error) {
    const message = sessionDeleteMessage(error);
    return message === "key required" ? undefined : `guarded delete unavailable: ${message}`;
  }
}

/** Deletes exactly one session under the supplied fence. */
export function guardedSessionDelete(
  client: GuardedSessionDeleteClient,
  key: string,
  guards: SessionDeleteFence,
  deleteTranscript = true,
): Promise<unknown> {
  return client.request(
    "sessions.delete",
    { key, ...guards, deleteTranscript },
    { scopes: ["operator.admin"] },
  );
}
