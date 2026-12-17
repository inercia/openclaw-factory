/**
 * Recovery for a managed worktree whose Gateway record is still reserved by a
 * session that no longer exists (ob-3i5.174).
 *
 * A new session cannot adopt another owner's record: only a supplied name
 * reuses or restores the caller's own entry (managed-worktrees.md, "Layout and
 * names"). The recovery therefore verifies, through Gateway reads only, that the
 * checkout is clean and already contained in its recorded base ref, then asks
 * the Gateway to remove the stale reservation without force. The archival
 * removal keeps the recovery snapshot. A dirty, ahead or unreadable checkout is
 * never touched.
 */

import {
  readArchiveSession,
  type ArchiveReadClient,
} from "./session-archive-guard.ts";

/** A named managed worktree owned by a session that is no longer present. */
export interface WorktreeOwnerConflict {
  readonly worktreeName: string;
  readonly ownerKind: string;
  readonly ownerId: string;
}

export type StaleWorktreeRecovery =
  | {
      readonly outcome: "recovered";
      readonly name: string;
      readonly ownerId: string;
      readonly snapshotRef?: string;
    }
  | {
      readonly outcome: "refused";
      /** Short, safe reason appended to the original conflict error. */
      readonly reason: string;
    };

export interface StaleWorktreeRecoveryInput {
  readonly client: ArchiveReadClient;
  readonly workspaceId: string;
  readonly name: string;
  readonly ownerId: string;
  /** Base ref recorded for the checkout, when the caller knows it. */
  readonly baseRef?: string;
}

interface WorktreeRecord {
  readonly id: string;
  readonly name: string;
  readonly path: string;
  readonly branch: string;
  readonly baseRef?: string;
  readonly ownerKind?: string;
  readonly ownerId?: string;
  readonly removedAt?: number;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  const value = record(error);
  if (value && "message" in value) return String(value.message ?? "");
  return String(error ?? "");
}

function codeOf(error: unknown): string | undefined {
  const code = record(error)?.code;
  return typeof code === "string" ? code : undefined;
}

/** One parser for the host's `worktree name is already in use by ...` refusal. */
export function parseWorktreeOwnerConflict(
  error: unknown,
  name: string | undefined,
): WorktreeOwnerConflict | undefined {
  if (!name) return undefined;
  const message = messageOf(error);
  const prefix = "worktree name is already in use by ";
  const start = message.toLowerCase().indexOf(prefix);
  if (start < 0) return undefined;
  const ownerStart = start + prefix.length;
  const marker = `: ${name};`;
  const ownerEnd = message.indexOf(marker, ownerStart);
  const ownerText = (ownerEnd < 0 ? "" : message.slice(ownerStart, ownerEnd)).trim();
  const ownerMatch = /^(\S+)\s+(.+)$/.exec(ownerText);
  const ownerKind = ownerMatch?.[1] ?? "unknown";
  const ownerId = ownerMatch?.[2]?.trim() ?? ownerText;
  if (!ownerId) return undefined;
  return { worktreeName: name, ownerKind, ownerId };
}

function parseRecord(value: unknown): WorktreeRecord | undefined {
  const row = record(value);
  if (!row) return undefined;
  if (typeof row.id !== "string" || !row.id) return undefined;
  if (typeof row.name !== "string" || !row.name) return undefined;
  if (typeof row.path !== "string" || !row.path) return undefined;
  if (typeof row.branch !== "string" || !row.branch) return undefined;
  return {
    id: row.id,
    name: row.name,
    path: row.path,
    branch: row.branch,
    ...(typeof row.baseRef === "string" && row.baseRef ? { baseRef: row.baseRef } : {}),
    ...(typeof row.ownerKind === "string" ? { ownerKind: row.ownerKind } : {}),
    ...(typeof row.ownerId === "string" ? { ownerId: row.ownerId } : {}),
    ...(typeof row.removedAt === "number" ? { removedAt: row.removedAt } : {}),
  };
}

async function readActiveRecord(
  client: ArchiveReadClient,
  input: StaleWorktreeRecoveryInput,
): Promise<WorktreeRecord | undefined | "unreadable"> {
  let payload: unknown;
  try {
    payload = await client.request("worktrees.list", {});
  } catch {
    return "unreadable";
  }
  const rows = record(payload)?.worktrees;
  if (!Array.isArray(rows)) return "unreadable";
  const matches = rows
    .map(parseRecord)
    .filter((row): row is WorktreeRecord =>
      row !== undefined &&
      row.name === input.name &&
      row.removedAt === undefined &&
      row.ownerKind === "session" &&
      typeof row.ownerId === "string" &&
      row.ownerId.toLowerCase() === input.ownerId.toLowerCase(),
    );
  if (!matches.length) return undefined;
  if (matches.length > 1) return "unreadable";
  return matches[0];
}

interface Inspection {
  readonly ok?: unknown;
  readonly reason?: unknown;
  readonly detail?: unknown;
  readonly currentBranch?: unknown;
  readonly dirty?: unknown;
  readonly ahead?: unknown;
}

async function inspectRecord(
  client: ArchiveReadClient,
  input: StaleWorktreeRecoveryInput,
  entry: WorktreeRecord,
): Promise<{ safe: true; baseRef: string } | { safe: false; reason: string }> {
  const baseRef = input.baseRef ?? entry.baseRef;
  if (!baseRef) return { safe: false, reason: "its recorded base ref is unavailable" };
  let payload: unknown;
  try {
    payload = await client.request("factory.viewer.worktrees.inspect", {
      workspaceId: input.workspaceId,
      worktree: entry.path,
      branch: entry.branch,
      baseRef,
    });
  } catch (error) {
    return {
      safe: false,
      reason: `its checkout could not be inspected${messageOf(error) ? `: ${messageOf(error)}` : ""}`,
    };
  }
  const value = (record(payload) ?? {}) as Inspection;
  if (value.ok !== true) {
    const detail = typeof value.detail === "string" && value.detail
      ? value.detail
      : "the recorded path is not a usable git worktree";
    return { safe: false, reason: `its checkout is not safe to remove: ${detail}` };
  }
  if (value.currentBranch !== entry.branch) {
    return {
      safe: false,
      reason: typeof value.currentBranch === "string" && value.currentBranch
        ? `it has branch "${value.currentBranch}" checked out instead of "${entry.branch}"`
        : "its HEAD is detached or its branch could not be read",
    };
  }
  if (value.dirty === true) {
    return { safe: false, reason: "it has uncommitted changes" };
  }
  if (typeof value.ahead !== "number") {
    return { safe: false, reason: `its commits beyond "${baseRef}" could not be read` };
  }
  if (value.ahead > 0) {
    return {
      safe: false,
      reason: `it has ${value.ahead} commit${value.ahead === 1 ? "" : "s"} beyond "${baseRef}"`,
    };
  }
  return { safe: true, baseRef };
}

/**
 * Releases one stale reservation only when all of these hold: the owning
 * session is confirmed absent by a fresh direct read, exactly one live record
 * matches the name and owner, and its checkout is clean and contained in the
 * base ref. Returns a refusal reason instead of throwing so the caller keeps the
 * original conflict and adds the inspected cause.
 */
export async function recoverStaleManagedWorktree(
  input: StaleWorktreeRecoveryInput,
): Promise<StaleWorktreeRecovery> {
  const owner = await readArchiveSession(input.client, input.ownerId);
  if (owner.status === "found") {
    return { outcome: "refused", reason: `its owning session ${input.ownerId} still exists` };
  }
  if (owner.status === "unreadable") {
    return { outcome: "refused", reason: "its owning session could not be verified as absent" };
  }

  const entry = await readActiveRecord(input.client, input);
  if (entry === "unreadable") {
    return { outcome: "refused", reason: "its Gateway record could not be read" };
  }
  if (!entry) {
    return { outcome: "refused", reason: "its Gateway record is no longer active" };
  }

  const inspection = await inspectRecord(input.client, input, entry);
  if (!inspection.safe) {
    return { outcome: "refused", reason: inspection.reason };
  }

  let removed: unknown;
  try {
    removed = await input.client.request("worktrees.remove", { id: entry.id });
  } catch (error) {
    if (codeOf(error) === "FORBIDDEN" || /operator\.admin|admin scope|forbidden/i.test(messageOf(error))) {
      return {
        outcome: "refused",
        reason: "releasing it needs the operator.admin permission, which this caller does not have",
      };
    }
    const message = messageOf(error);
    return {
      outcome: "refused",
      reason: `its reservation could not be released${message ? `: ${message}` : ""}`,
    };
  }
  const result = record(removed);
  if (result?.removed !== true) {
    return { outcome: "refused", reason: "its reservation could not be released" };
  }
  return {
    outcome: "recovered",
    name: entry.name,
    ownerId: input.ownerId,
    ...(typeof result.snapshotRef === "string" && result.snapshotRef
      ? { snapshotRef: result.snapshotRef }
      : {}),
  };
}

/** Short operator-facing note for a completed recovery. */
export function staleWorktreeRecoveryNote(
  recovery: Extract<StaleWorktreeRecovery, { outcome: "recovered" }>,
): string {
  return `Released stale managed worktree "${recovery.name}" left by missing session ${recovery.ownerId}` +
    `${recovery.snapshotRef ? `; the recovery snapshot ${recovery.snapshotRef} is kept` : ""}.`;
}
