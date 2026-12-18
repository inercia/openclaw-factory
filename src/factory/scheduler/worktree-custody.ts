/**
 * Durable custody for each active ticket's primary implementation worktree.
 *
 * The live session link is a convenience: an archived session, a deleted row or
 * a gateway restart can remove it while the ticket is still active. The ticket
 * therefore keeps one custody record in its Factory-owned delivery evidence
 * (`openclawDelivery.primarySession`), and a bounded reconciler verifies or
 * restores the recorded checkout before a delivery decision. Legacy
 * `metadata.worktree` / `metadata.worktreeBranch` are never written here.
 *
 * The decision is pure and the effects are injected, so the matrix (bind,
 * verified, restore, refuse) is testable without a Gateway or a real checkout.
 */

import { branchNamesTicket, ticketSlug } from "../../shared/session-link.ts";
import {
  bindPrimarySession,
  readDeliveryEvidenceMetadata,
  serializeDeliveryEvidence,
  type DeliveryEvidence,
  type DeliveryEvidenceState,
} from "../delivery/delivery-evidence.ts";

/** Stable primary-session identity; a run or process id is never custody. */
export interface CustodySession {
  readonly sessionKey: string;
  readonly agentId?: string;
}

/** The durable custody record stored with the ticket. */
export interface CustodyRecord {
  readonly session: CustodySession;
  readonly linkedAt: string;
  readonly verifiedWorktree?: string;
  readonly verifiedWorktreeBranch?: string;
}

/** One managed-worktree registry entry, live or restorable. */
export interface CustodyInventoryEntry {
  readonly id: string;
  readonly name: string;
  readonly repoRoot: string;
  readonly path: string;
  readonly branch: string;
  readonly ownerKind: string;
  readonly ownerId?: string;
  readonly baseRef?: string;
  readonly snapshotRef?: string;
  readonly removedAt?: number;
}

/** A live session link for the ticket, when the Gateway still has one. */
export interface CustodySessionLink {
  readonly sessionKey: string;
  readonly agentId?: string;
  readonly linkedAt: string;
  readonly worktreePath?: string;
  readonly worktreeBranch?: string;
  readonly archived?: boolean;
}

export interface CustodyFacts {
  readonly ticketId: string;
  readonly status: string;
  /** Canonical primary repository root from `factory.repo`; absent means non-code. */
  readonly repositoryRoot?: string;
  readonly metadata: Readonly<Record<string, unknown>>;
  readonly inventory: readonly CustodyInventoryEntry[];
  readonly session?: CustodySessionLink;
}

export type CustodyPlan =
  | { readonly action: "skip"; readonly reason: string }
  | { readonly action: "verified"; readonly record: CustodyRecord; readonly entry: CustodyInventoryEntry }
  | {
      readonly action: "bind";
      readonly session: CustodySession;
      readonly linkedAt: string;
      readonly worktree: { readonly path: string; readonly branch: string };
      readonly reason: string;
    }
  | {
      readonly action: "restore";
      readonly record: CustodyRecord;
      readonly entry: CustodyInventoryEntry;
      readonly reason: string;
    }
  | {
      readonly action: "unverified";
      readonly code: "source_unverified";
      readonly message: string;
      /** True only when a restorable entry exists but restoration failed. */
      readonly restorable?: boolean;
    };

/** Closed work is the only state whose custody may be released. */
export function isClosedTicketStatus(status: string): boolean {
  return status.trim().toLowerCase() === "closed";
}

function absolutePath(value: unknown): string | undefined {
  return typeof value === "string" && value.startsWith("/") && value.trim() === value
    ? value
    : undefined;
}

function samePath(left: string, right: string): boolean {
  const trim = (value: string) => (value.length > 1 && value.endsWith("/") ? value.slice(0, -1) : value);
  return trim(left) === trim(right);
}

/**
 * Reads the custody record from the ticket metadata.
 *
 * An absent or invalid evidence value proves nothing, and an unsupported schema
 * version is never reinterpreted: both leave the record unknown so the caller
 * refuses instead of adopting a checkout.
 */
export function readCustodyRecord(metadata: unknown): CustodyRecord | undefined {
  const state = readDeliveryEvidenceMetadata(metadata);
  if (state.status !== "valid") return undefined;
  const primary = state.evidence.primarySession;
  if (!primary) return undefined;
  const sessionKey = primary.session.sessionKey;
  if (typeof sessionKey !== "string" || !sessionKey.trim()) return undefined;
  if (typeof primary.linkedAt !== "string" || !primary.linkedAt) return undefined;
  const worktree = absolutePath(primary.verifiedWorktree);
  return {
    session: {
      sessionKey,
      ...(typeof primary.session.agentId === "string" && primary.session.agentId
        ? { agentId: primary.session.agentId }
        : {}),
    },
    linkedAt: primary.linkedAt,
    ...(worktree ? { verifiedWorktree: worktree } : {}),
    ...(typeof primary.verifiedWorktreeBranch === "string" && primary.verifiedWorktreeBranch
      ? { verifiedWorktreeBranch: primary.verifiedWorktreeBranch }
      : {}),
  };
}

/** Registry entries that provably name this ticket inside its repository. */
function candidateEntries(facts: CustodyFacts): readonly CustodyInventoryEntry[] {
  const repositoryRoot = facts.repositoryRoot;
  if (!repositoryRoot) return [];
  return facts.inventory.filter((entry) => {
    if (!entry || typeof entry.repoRoot !== "string" || typeof entry.name !== "string") return false;
    if (!samePath(entry.repoRoot, repositoryRoot)) return false;
    if (typeof entry.branch !== "string" || !branchNamesTicket(entry.branch, facts.ticketId)) return false;
    return entry.name === ticketSlug(facts.ticketId) || entry.name.endsWith(`-${ticketSlug(facts.ticketId)}`);
  });
}

function liveEntry(entry: CustodyInventoryEntry): boolean {
  return entry.removedAt === undefined;
}

/** A restorable entry is a removed checkout with a retained snapshot. */
export function isRestorableEntry(entry: CustodyInventoryEntry): boolean {
  return entry.removedAt !== undefined && typeof entry.snapshotRef === "string" && entry.snapshotRef.length > 0;
}

function recordMatchesEntry(record: CustodyRecord, entry: CustodyInventoryEntry): boolean {
  if (record.verifiedWorktree && !samePath(record.verifiedWorktree, entry.path)) return false;
  if (record.verifiedWorktreeBranch && record.verifiedWorktreeBranch !== entry.branch) return false;
  if (entry.ownerKind !== "session") return false;
  if (entry.ownerId !== record.session.sessionKey) return false;
  return true;
}

/**
 * Decides what custody action a ticket needs. Pure: it never touches a store,
 * a session or a checkout.
 *
 * Conservatism is the point. Two candidate checkouts, a foreign owner or a
 * changed branch are refusals, never an adoption. A removed checkout is only
 * restorable when the registry still holds its snapshot.
 */
export function planCustody(facts: CustodyFacts): CustodyPlan {
  if (isClosedTicketStatus(facts.status)) {
    return { action: "skip", reason: "the ticket is closed; ordinary cleanup may proceed" };
  }
  const repositoryRoot = facts.repositoryRoot;
  if (!repositoryRoot) {
    return { action: "skip", reason: "the ticket records no primary repository, so there is no code custody" };
  }
  const slug = ticketSlug(facts.ticketId);
  if (!slug) return { action: "unverified", code: "source_unverified", message: "The ticket id cannot name a managed checkout" };
  const candidates = candidateEntries(facts);
  if (candidates.length > 1) {
    return {
      action: "unverified",
      code: "source_unverified",
      message: `More than one managed checkout in ${repositoryRoot} names this ticket; custody is ambiguous. Inspect them and discard the foreign one explicitly.`,
    };
  }
  const record = readCustodyRecord(facts.metadata);
  const entry = candidates[0];
  const session = facts.session;

  if (record) {
    if (!entry) {
      return {
        action: "unverified",
        code: "source_unverified",
        message: "The durable primary session is recorded, but its managed checkout is not in the worktree registry. Restore the checkout from its snapshot or authorize an explicit discard; Factory does not adopt a checkout the registry cannot prove.",
      };
    }
    if (!recordMatchesEntry(record, entry) || (session && session.sessionKey !== record.session.sessionKey)) {
        const owner = entry.ownerId ? `session ${entry.ownerId}` : "another owner";
        return {
          action: "unverified",
          code: "source_unverified",
          message: `The recorded checkout is now owned by ${owner} or has a changed branch; Factory does not adopt a foreign checkout. Restore the recorded custody or authorize an explicit discard.`,
        };
    }
    if (liveEntry(entry)) {
      return {
        action: "verified",
        record: {
          ...record,
          verifiedWorktree: entry.path,
          verifiedWorktreeBranch: entry.branch,
        },
        entry,
      };
    }
    if (isRestorableEntry(entry)) {
      return {
        action: "restore",
        record,
        entry,
        reason: `the checkout was removed at ${new Date(entry.removedAt!).toISOString()} and its snapshot is still retained`,
      };
    }
    return {
      action: "unverified",
      code: "source_unverified",
      message: "The recorded checkout was removed without a retained snapshot; its work cannot be proved. Authorize an explicit discard or restore the snapshot manually.",
    };
  }

  // No durable record yet: bind the first verified checkout, never a guess.
  if (!entry) {
    return facts.metadata.worktreeMode === "managed" || session?.worktreePath
      ? { action: "unverified", code: "source_unverified", message: "No verified managed checkout is registered; restore the original checkout or authorize an explicit restart." }
      : { action: "skip", reason: "no managed checkout exists to bind" };
  }
  if (!session || entry.ownerKind !== "session" || entry.ownerId !== session.sessionKey ||
      (session.worktreePath && !samePath(session.worktreePath, entry.path)) ||
      (session.worktreeBranch && session.worktreeBranch !== entry.branch)) {
    return {
      action: "unverified",
      code: "source_unverified",
      message: "The registry checkout does not match the primary ticket session. Recover the original link or authorize an explicit discard; Factory will not adopt it.",
    };
  }
  if (!liveEntry(entry)) {
    if (isRestorableEntry(entry)) {
      return {
        action: "restore",
        record: {
          session: { sessionKey: session.sessionKey, ...(session.agentId ? { agentId: session.agentId } : {}) },
          linkedAt: session.linkedAt,
          verifiedWorktree: entry.path,
          verifiedWorktreeBranch: entry.branch,
        },
        entry,
        reason: "a restorable managed checkout exists without a durable record",
      };
    }
    return {
      action: "unverified",
      code: "source_unverified",
      message: "The managed checkout was removed without a retained snapshot; authorize an explicit discard or restore it manually.",
    };
  }
  return {
    action: "bind",
    session: { sessionKey: session.sessionKey, ...(session.agentId ? { agentId: session.agentId } : {}) },
    linkedAt: session.linkedAt,
    worktree: { path: entry.path, branch: entry.branch },
    reason: "first use of the ticket's unique managed checkout",
  };
}

/**
 * Builds the evidence to write for a binding.
 *
 * An absent record is created with the ticket's repository identity and target
 * branch. Invalid or unsupported evidence is never overwritten: that needs an
 * operator repair, not a silent rewrite.
 */
export type CustodyEvidenceResult =
  | { readonly ok: true; readonly evidence: string }
  | { readonly ok: false; readonly message: string };

export function custodyEvidenceFor(input: {
  readonly current: DeliveryEvidenceState;
  readonly repositoryRoot: string;
  readonly repositoryId: string;
  readonly targetBranch: string;
  readonly session: CustodySession;
  readonly linkedAt: string;
  readonly worktree: { readonly path: string; readonly branch: string };
}): CustodyEvidenceResult {
  const base: DeliveryEvidence | undefined = input.current.status === "valid"
    ? input.current.evidence
    : input.current.status === "absent"
      ? {
          schemaVersion: 1,
          repository: { id: input.repositoryId, root: input.repositoryRoot },
          target: { branch: input.targetBranch },
          roleSessions: [],
        }
      : undefined;
  if (!base) {
    return {
      ok: false,
      message: `The ticket delivery evidence is ${input.current.status}; repair it explicitly before custody is recorded`,
    };
  }
  if (base.repository.id !== input.repositoryId ||
      (base.repository.root && !samePath(base.repository.root, input.repositoryRoot))) {
    return { ok: false, message: "The stored custody repository differs from the ticket repository" };
  }
  const bound = bindPrimarySession(base, {
    session: input.session,
    linkedAt: input.linkedAt,
    verifiedWorktree: input.worktree.path,
  });
  if (!bound.ok) return { ok: false, message: bound.message };
  const withBranch: DeliveryEvidence = {
    ...bound.evidence,
    worktree: bound.evidence.worktree ?? {
      path: input.worktree.path,
      branch: input.worktree.branch,
      verifiedAt: input.linkedAt,
    },
    primarySession: {
      ...bound.evidence.primarySession!,
      verifiedWorktreeBranch: input.worktree.branch,
    },
  };
  const raw = input.current.status === "valid" ? input.current.raw : undefined;
  try {
    return { ok: true, evidence: serializeDeliveryEvidence(withBranch, raw) };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : "the custody evidence is invalid" };
  }
}

/** The outcome of one reconcile attempt, with an operator-facing detail. */
export type CustodyReconcileResult =
  | {
      readonly state: "verified";
      readonly record: CustodyRecord;
      readonly entry?: CustodyInventoryEntry;
      readonly restored: boolean;
      readonly detail: string;
    }
  | { readonly state: "unverified"; readonly message: string; readonly restorable: boolean }
  | { readonly state: "skipped"; readonly reason: string };

/** Effects the reconciler needs; every one is injected for testability. */
export interface CustodyPorts {
  readonly readInventory: () => Promise<readonly CustodyInventoryEntry[]>;
  readonly restoreWorktree: (entry: CustodyInventoryEntry) => Promise<{ readonly restored: boolean; readonly detail?: string }>;
  readonly writeCustody: (input: {
    readonly evidence: string;
    readonly expectedStatus: string;
    readonly expectedAssignee: string;
  }) => Promise<{ readonly ok: true } | { readonly ok: false; readonly message: string }>;
  readonly repositoryIdentity: (repositoryRoot: string) => Promise<string>;
  readonly verifyWorktree: (entry: CustodyInventoryEntry) => Promise<void>;
  readonly resolveTargetBranch: () => string;
  readonly log?: (message: string) => void;
}

export interface CustodyTicketRow {
  readonly id: string;
  readonly status: string;
  readonly assignee?: string;
  readonly metadata: Readonly<Record<string, unknown>>;
}

export interface CustodyReconcileInput {
  readonly ticket: CustodyTicketRow;
  readonly repositoryRoot?: string;
  readonly session?: CustodySessionLink;
  readonly inventory?: readonly CustodyInventoryEntry[];
  /** Attempt a snapshot restore for a removed checkout. */
  readonly restore?: boolean;
  readonly ports: CustodyPorts;
}

function recordOf(plan: Extract<CustodyPlan, { action: "verified" }>): CustodyRecord {
  return plan.record;
}

/**
 * Verifies or restores one ticket's custody, then persists a missing binding.
 *
 * Every restore is followed by a fresh registry read and the same verification
 * a live checkout gets, so a restorable record is never reported as verified
 * merely because the restore call returned.
 */
export async function reconcileTicketCustody(input: CustodyReconcileInput): Promise<CustodyReconcileResult> {
  const { ticket, ports } = input;
  if (ticket.status === "closed") return { state: "skipped", reason: "the ticket is closed" };
  if (!input.repositoryRoot) return { state: "skipped", reason: "the ticket records no primary repository" };
  const inventory = input.inventory ?? await ports.readInventory();
  const plan = planCustody({
    ticketId: ticket.id,
    status: ticket.status,
    repositoryRoot: input.repositoryRoot,
    metadata: ticket.metadata,
    inventory,
    ...(input.session ? { session: input.session } : {}),
  });
  switch (plan.action) {
    case "skip":
      return { state: "skipped", reason: plan.reason };
    case "unverified":
      return { state: "unverified", message: plan.message, restorable: plan.restorable === true };
    case "verified":
      await ports.verifyWorktree(plan.entry);
      return {
        state: "verified",
        record: recordOf(plan),
        entry: plan.entry,
        restored: false,
        detail: `The primary worktree is live at ${plan.entry.path}`,
      };
    case "bind": {
      const entry = inventory.find((candidate) => candidate.path === plan.worktree.path)!;
      await ports.verifyWorktree(entry);
      return await persistCustody(plan, ticket, input, ports, { restored: false, entry });
    }
    case "restore": {
      if (input.restore === false) {
        return {
          state: "unverified",
          message: `The recorded checkout is removed but restorable (${plan.reason}); restore it before the delivery decision.`,
          restorable: true,
        };
      }
      let restored: { restored: boolean; detail?: string };
      try {
        restored = await ports.restoreWorktree(plan.entry);
      } catch (error) {
        return {
          state: "unverified",
          message: `The recorded checkout could not be restored: ${error instanceof Error ? error.message : String(error)}. Authorize an explicit discard or restore it manually.`,
          restorable: true,
        };
      }
      if (!restored.restored) {
        return {
          state: "unverified",
          message: `The recorded checkout could not be restored${restored.detail ? `: ${restored.detail}` : ""}. Authorize an explicit discard or restore its snapshot manually.`,
          restorable: true,
        };
      }
      const after = await ports.readInventory();
      const live = after.find((entry) =>
        entry.id === plan.entry.id && liveEntry(entry) && samePath(entry.repoRoot, plan.entry.repoRoot) &&
        recordMatchesEntry(plan.record, entry),
      );
      if (!live) {
        return {
          state: "unverified",
          message: "The restore reported success but the checkout is not live in the registry; do not substitute an empty checkout.",
          restorable: true,
        };
      }
      await ports.verifyWorktree(live);
      ports.log?.(`restored ${live.path} for ${ticket.id}`);
      return await persistCustody(
        {
          action: "bind",
          session: plan.record.session,
          linkedAt: plan.record.linkedAt,
          worktree: { path: live.path, branch: live.branch },
          reason: "restored from a retained snapshot",
        },
        ticket,
        input,
        ports,
        { restored: true, entry: live },
      );
    }
  }
}

async function persistCustody(
  plan: Extract<CustodyPlan, { action: "bind" }>,
  ticket: CustodyTicketRow,
  input: CustodyReconcileInput,
  ports: CustodyPorts,
  result: { readonly restored: boolean; readonly entry: CustodyInventoryEntry | undefined },
): Promise<CustodyReconcileResult> {
  const current = readDeliveryEvidenceMetadata(ticket.metadata);
  const repositoryRoot = input.repositoryRoot!;
  const repositoryId = await ports.repositoryIdentity(repositoryRoot);
  if (!repositoryId) {
    return { state: "unverified", message: "The repository identity could not be verified; custody was not recorded", restorable: false };
  }
  const evidence = custodyEvidenceFor({
    current,
    repositoryRoot,
    repositoryId,
    targetBranch: ports.resolveTargetBranch(),
    session: plan.session,
    linkedAt: plan.linkedAt,
    worktree: plan.worktree,
  });
  if (!evidence.ok) return { state: "unverified", message: evidence.message, restorable: false };
  if (!ticket.assignee) {
    return { state: "unverified", message: "The ticket has no assignee, so custody cannot be guarded", restorable: false };
  }
  const written = await ports.writeCustody({
    evidence: evidence.evidence,
    expectedStatus: ticket.status,
    expectedAssignee: ticket.assignee,
  });
  if (!written.ok) return { state: "unverified", message: written.message, restorable: false };
  return {
    state: "verified",
    record: {
      session: plan.session,
      linkedAt: plan.linkedAt,
      verifiedWorktree: plan.worktree.path,
      verifiedWorktreeBranch: plan.worktree.branch,
    },
    ...(result.entry ? { entry: result.entry } : {}),
    restored: result.restored,
    detail: result.restored
      ? `Restored the primary worktree at ${plan.worktree.path} for ${ticket.id}`
      : `Recorded custody for the primary worktree at ${plan.worktree.path}`,
  };
}

/**
 * The concrete next steps a resume or nudge prompt must carry. It names the
 * exact state instead of a generic "continue".
 */
export function custodyGuidance(result: CustodyReconcileResult, input: { readonly worktreePath?: string } = {}): string {
  if (result.state === "verified") {
    const path = result.record.verifiedWorktree ?? input.worktreePath ?? "its recorded checkout";
    const steps = [
      result.restored
        ? `Factory restored the primary worktree for this ticket at ${path} from its retained snapshot (branch ${result.record.verifiedWorktreeBranch ?? "recorded branch"}).`
        : `Factory verified the primary worktree for this ticket at ${path}.`,
      "Work only in that checkout, commit pending work, then post exactly one `PROGRESS: CHECK: <sha>: OK: <verified work; limitations>` for the current HEAD.",
      "Hand off according to the live policy: staged ready_to_integrate (or in_review when review is required), inline dispatch to a dedicated integrator from the current phase, or closure with rationale when integration is not required.",
      "Never substitute an empty or foreign checkout; keep the primary session and its worktree until verified completion.",
    ];
    return steps.join(" ");
  }
  if (result.state === "unverified") {
    return [
      `Factory cannot verify the primary worktree for this ticket (${result.message}).`,
      result.restorable
        ? "Restore the recorded checkout from its retained snapshot, verify its branch and HEAD, then commit pending work and post the CHECK for the current HEAD."
        : "Do not create a substitute checkout. Ask the operator for an explicit discard/restart with provenance, or recover the recorded checkout before continuing.",
      "Record the blocker with `PROGRESS: BLOCKED: QUESTION:` and keep the session and any surviving checkout.",
    ].join(" ");
  }
  return `Factory skipped custody reconciliation: ${result.reason}.`;
}

/** Actionable blocker detail for the readiness path. */
export function custodyBlockerMessage(result: CustodyReconcileResult): string {
  if (result.state === "unverified") return `${result.message} (source_unverified)`;
  if (result.state === "skipped") return `${result.reason} (source_unverified)`;
  return "No verified source worktree is linked to this ticket's primary session (source_unverified).";
}
