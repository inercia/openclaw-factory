import { latestBlockedReport, pendingQuestions } from "../../shared/blocked-report.ts";
import { parseProgressEntries } from "../../shared/progress.ts";
import type { PassCard } from "../../shared/scheduler-pass.ts";
import type { SessionLinkIndex } from "../../shared/scheduler-discovery.ts";
import { decodeCommentsPayload, decodeListPayload, decodeShowPayload } from "../store/decode.ts";
import type { FactoryRepository } from "../store/repository.ts";
import { assertWritableStatus } from "../store/write-commands.ts";

const MAX_CANDIDATES = 8;
const MAX_RETAINED_RECORDS = 500;
const MAX_RETAINED_RECORD_BYTES = 16 * 1024;

export interface DependencyUnblockEpisodeRecord {
  readonly id: string;
  readonly workspaceId: string;
  readonly ticketId: string;
  readonly sourceCommentId: string;
  readonly ticketIds: readonly string[];
  readonly state: "reserved" | "consumed" | "unresolved";
  readonly reservedAt: string;
  readonly updatedAt: string;
  readonly dependentStatus?: string;
  readonly dependentRevision?: string;
  readonly reason?: string;
}

export interface DependencyUnblockPassSummary {
  readonly planned: number;
  readonly released: number;
  readonly consumed: number;
  readonly waiting: number;
  readonly conflicted: number;
  readonly failed: number;
  readonly skipped: number;
}

interface Candidate {
  readonly id: string;
  readonly sourceCommentId: string;
  readonly ticketIds: readonly string[];
}

export function dependencyUnblockEpisodeId(
  workspaceId: string,
  ticketId: string,
  sourceCommentId: string,
): string {
  return `dependency-unblock:${workspaceId}:${ticketId}:${sourceCommentId}`;
}

export function boundDependencyUnblockRecords(
  records: readonly DependencyUnblockEpisodeRecord[],
): readonly DependencyUnblockEpisodeRecord[] {
  const bounded = records.slice(-MAX_RETAINED_RECORDS);
  while (bounded.length > 1 && new TextEncoder().encode(JSON.stringify(bounded)).byteLength > MAX_RETAINED_RECORD_BYTES) {
    bounded.shift();
  }
  return bounded;
}

function cycleMembers(candidates: readonly Candidate[]): Set<string> {
  const graph = new Map(candidates.map((candidate) => [candidate.id, candidate.ticketIds]));
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const cyclic = new Set<string>();
  const path: string[] = [];
  const visit = (id: string) => {
    if (visited.has(id)) return;
    if (visiting.has(id)) {
      const start = path.indexOf(id);
      if (start >= 0) for (const member of path.slice(start)) cyclic.add(member);
      return;
    }
    visiting.add(id);
    path.push(id);
    for (const target of graph.get(id) ?? []) {
      if (graph.has(target)) visit(target);
    }
    path.pop();
    visiting.delete(id);
    visited.add(id);
  };
  for (const candidate of candidates) visit(candidate.id);
  return cyclic;
}

function sessionUncertain(links: SessionLinkIndex, workspaceId: string, ticketId: string): boolean {
  return [...links.values()].some((session) =>
    session.link.workspaceId === workspaceId && session.link.ticketId === ticketId &&
    (session.hasActiveRun === true || session.status === "queued" || session.status === "running" ||
      (session.archived !== true && session.hasActiveRun !== false))
  );
}

function recordReason(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.slice(0, 500);
}

export async function reconcileDependencyUnblocks(input: {
  readonly repository: Pick<FactoryRepository, "readFresh" | "write">;
  readonly workspaceId: string;
  readonly scopeCards: readonly PassCard[];
  readonly records: Map<string, DependencyUnblockEpisodeRecord>;
  readonly persist: (required?: boolean) => Promise<boolean>;
  readonly enabled: () => boolean;
  readonly isCurrent: () => boolean;
  readonly readLinks: () => Promise<SessionLinkIndex>;
  readonly invalidate: () => void;
  readonly now?: () => number;
  readonly log: (message: string) => void;
}): Promise<DependencyUnblockPassSummary> {
  const counts: DependencyUnblockPassSummary = {
    planned: 0,
    released: 0,
    consumed: 0,
    waiting: 0,
    conflicted: 0,
    failed: 0,
    skipped: 0,
  };
  const mutable = counts as {
    planned: number; released: number; consumed: number; waiting: number;
    conflicted: number; failed: number; skipped: number;
  };
  const { repository, workspaceId } = input;
  const prefix = `dependency unblock (${workspaceId})`;
  const now = input.now ?? (() => Date.now());
  if (!input.isCurrent() || !input.enabled()) return counts;

  const blocked = input.scopeCards.filter((card) => card.status === "blocked").slice(0, MAX_CANDIDATES);
  if (!blocked.length) return counts;
  const candidates: Candidate[] = [];
  for (const card of blocked) {
    try {
      const result = await repository.readFresh(workspaceId, { command: "comments", id: card.id });
      if (!result.ok) throw result.error;
      const comments = decodeCommentsPayload(result.value);
      const report = latestBlockedReport(comments);
      if (!report?.onTickets || report.diagnostics.length > 0 || pendingQuestions(report).length > 0) {
        mutable.skipped++;
        continue;
      }
      const source = comments.find((comment) => comment.id === report.onTickets!.commentId);
      const entries = source ? parseProgressEntries(source.text) : [];
      if (entries.filter((entry) => entry.kind === "blocked-on-tickets").length !== 1) {
        mutable.skipped++;
        continue;
      }
      candidates.push({ id: card.id, sourceCommentId: report.onTickets.commentId, ticketIds: report.onTickets.ticketIds });
    } catch (error) {
      mutable.failed++;
      input.log(`${prefix}: ${card.id}: comments unreadable: ${recordReason(error)}`);
    }
  }
  if (!candidates.length) return counts;

  mutable.planned = candidates.length;
  input.log(`${prefix}: planned=${candidates.length}`);
  const cycles = cycleMembers(candidates);
  let links: SessionLinkIndex;
  try {
    links = await input.readLinks();
  } catch (error) {
    mutable.failed++;
    input.log(`${prefix}: session links unreadable: ${recordReason(error)}`);
    return counts;
  }

  for (const candidate of candidates) {
    if (!input.isCurrent() || !input.enabled()) break;
    if (cycles.has(candidate.id)) {
      mutable.skipped++;
      input.log(`${prefix}: ${candidate.id}: cyclic ON-TICKETS report`);
      continue;
    }
    const id = dependencyUnblockEpisodeId(workspaceId, candidate.id, candidate.sourceCommentId);
    const existing = input.records.get(id);
    let fresh: ReturnType<typeof decodeShowPayload>["issues"][number] | undefined;
    try {
      const show = await repository.readFresh(workspaceId, { command: "show", id: candidate.id });
      if (!show.ok) throw show.error;
      fresh = decodeShowPayload(show.value).issues.find((issue) => issue.id === candidate.id);
      if (!fresh) throw new Error("the dependent ticket could not be decoded");
    } catch (error) {
      mutable.failed++;
      input.log(`${prefix}: ${candidate.id}: fresh read failed: ${recordReason(error)}`);
      continue;
    }

    if (existing) {
      if (existing.state === "consumed" || existing.state === "unresolved") {
        mutable.skipped++;
        continue;
      }
      if (fresh.status !== "blocked") {
        const consumed: DependencyUnblockEpisodeRecord = {
          ...existing,
          state: "consumed",
          updatedAt: new Date(now()).toISOString(),
          dependentStatus: fresh.status,
          ...(fresh.revision ? { dependentRevision: fresh.revision } : {}),
        };
        input.records.set(id, consumed);
        if (await input.persist(true)) mutable.consumed++;
        else mutable.failed++;
      } else {
        input.records.set(id, {
          ...existing,
          state: "unresolved",
          updatedAt: new Date(now()).toISOString(),
          dependentStatus: fresh.status,
          ...(fresh.revision ? { dependentRevision: fresh.revision } : {}),
          reason: "the prior reserved attempt has no proven status effect",
        });
        mutable.waiting++;
        await input.persist(true).catch(() => undefined);
      }
      continue;
    }
    if (fresh.status !== "blocked") {
      mutable.conflicted++;
      continue;
    }
    if (sessionUncertain(links, workspaceId, candidate.id)) {
      mutable.waiting++;
      input.log(`${prefix}: ${candidate.id}: active or uncertain session retained`);
      continue;
    }

    const reservedAt = new Date(now()).toISOString();
    const reservation: DependencyUnblockEpisodeRecord = {
      id,
      workspaceId,
      ticketId: candidate.id,
      sourceCommentId: candidate.sourceCommentId,
      ticketIds: candidate.ticketIds,
      state: "reserved",
      reservedAt,
      updatedAt: reservedAt,
      dependentStatus: fresh.status,
      ...(fresh.revision ? { dependentRevision: fresh.revision } : {}),
    };
    input.records.set(id, reservation);
    try {
      if (!await input.persist(true)) throw new Error("reservation persistence did not confirm durability");
    } catch (error) {
      input.records.delete(id);
      mutable.failed++;
      input.log(`${prefix}: ${candidate.id}: reservation was not durable: ${recordReason(error)}`);
      continue;
    }

    let statusWriteAttempted = false;
    let transitionConfirmed = false;
    try {
      const recheck = await repository.readFresh(workspaceId, { command: "show", id: candidate.id });
      if (!recheck.ok) throw recheck.error;
      const latest = decodeShowPayload(recheck.value).issues.find((issue) => issue.id === candidate.id);
      if (!latest || latest.status !== "blocked" || latest.assignee !== fresh.assignee) {
        if (latest && latest.status !== "blocked") {
          input.records.set(id, {
            ...reservation,
            state: "consumed",
            updatedAt: new Date(now()).toISOString(),
            dependentStatus: latest.status,
            ...(latest.revision ? { dependentRevision: latest.revision } : {}),
          });
          await input.persist(true);
          mutable.consumed++;
        } else {
          input.records.set(id, {
            ...reservation,
            state: "unresolved",
            updatedAt: new Date(now()).toISOString(),
            reason: "dependent identity changed after reservation",
          });
          mutable.conflicted++;
          await input.persist(true).catch(() => undefined);
        }
        continue;
      }
      const targets = await repository.readFresh(workspaceId, { command: "list" });
      if (!targets.ok) throw targets.error;
      const decoded = decodeListPayload(targets.value);
      if (decoded.diagnostics.some((diagnostic) => diagnostic.code === "invalid_row")) {
        throw new Error("the authoritative list is incomplete");
      }
      const rows = new Map(decoded.issues.map((issue) => [issue.id, issue]));
      const targetProblem = candidate.ticketIds.find((targetId) =>
        targetId === candidate.id || rows.get(targetId)?.status !== "closed"
      );
      if (targetProblem) {
        input.records.delete(id);
        await input.persist(true);
        mutable.waiting++;
        input.log(`${prefix}: ${candidate.id}: target ${targetProblem} is not local, distinct and closed`);
        continue;
      }
      const latestLinks = await input.readLinks();
      if (!input.isCurrent() || !input.enabled() || sessionUncertain(latestLinks, workspaceId, candidate.id)) {
        input.records.delete(id);
        await input.persist(true);
        mutable.waiting++;
        continue;
      }
      statusWriteAttempted = true;
      const result = await repository.write(workspaceId, {
        kind: "status",
        id: candidate.id,
        expectedStatus: assertWritableStatus(latest.status),
        expectedAssignee: latest.assignee ?? "",
        status: "open",
        reason: `Factory scheduler: declared ticket blockers are closed (${candidate.sourceCommentId}).`,
      });
      if (!result.ok) {
        let outcome: string | undefined;
        try {
          const observe = await repository.readFresh(workspaceId, { command: "show", id: candidate.id });
          if (observe.ok) {
            outcome = decodeShowPayload(observe.value).issues.find((issue) => issue.id === candidate.id)?.status;
          }
        } catch { /* The unresolved record is still conservative. */ }
        if (outcome !== undefined && outcome !== "blocked") {
          input.records.set(id, {
            ...reservation,
            state: "consumed",
            updatedAt: new Date(now()).toISOString(),
            dependentStatus: outcome,
          });
          if (await input.persist(true)) mutable.consumed++;
          else mutable.failed++;
        } else {
          input.records.set(id, {
            ...reservation,
            state: "unresolved",
            updatedAt: new Date(now()).toISOString(),
            reason: result.error.message,
          });
          mutable[result.error.code === "conflict" ? "conflicted" : "failed"]++;
          await input.persist(true).catch(() => undefined);
        }
        continue;
      }

      transitionConfirmed = true;
      input.records.set(id, {
        ...reservation,
        state: "consumed",
        updatedAt: new Date(now()).toISOString(),
        dependentStatus: "open",
      });
      await input.persist(true);
      mutable.released++;
      input.invalidate();
      const release = await repository.write(workspaceId, {
        kind: "comment",
        id: candidate.id,
        text: `PROGRESS: BLOCKED: RELEASED: ${candidate.sourceCommentId}`,
      });
      if (!release.ok) {
        input.log(`${prefix}: ${candidate.id}: RELEASED comment failed: ${release.error.message}`);
      }
    } catch (error) {
      if (statusWriteAttempted && !transitionConfirmed) {
        let observedStatus: string | undefined;
        try {
          const observe = await repository.readFresh(workspaceId, { command: "show", id: candidate.id });
          if (observe.ok) {
            observedStatus = decodeShowPayload(observe.value).issues.find((issue) => issue.id === candidate.id)?.status;
          }
        } catch { /* Keep the reserved attempt unresolved. */ }
        if (observedStatus && observedStatus !== "blocked") {
          input.records.set(id, {
            ...reservation,
            state: "consumed",
            updatedAt: new Date(now()).toISOString(),
            dependentStatus: observedStatus,
          });
          try { await input.persist(true); } catch { /* A reserved disk record will reconcile on restart. */ }
          mutable.consumed++;
          continue;
        }
      }
      if (transitionConfirmed) {
        mutable.failed++;
        input.log(`${prefix}: ${candidate.id}: confirmed transition could not persist or audit: ${recordReason(error)}`);
        continue;
      }
      input.records.set(id, {
        ...reservation,
        state: "unresolved",
        updatedAt: new Date(now()).toISOString(),
        reason: recordReason(error),
      });
      try { await input.persist(true); } catch { /* Preserve the in-memory diagnostic. */ }
      mutable.failed++;
      input.log(`${prefix}: ${candidate.id}: attempt unresolved: ${recordReason(error)}`);
    }
  }
  const retained = new Set(boundDependencyUnblockRecords([...input.records.values()]).map((record) => record.id));
  for (const id of input.records.keys()) if (!retained.has(id)) input.records.delete(id);
  input.log(`${prefix}: released=${counts.released} consumed=${counts.consumed} waiting=${counts.waiting} conflicted=${counts.conflicted} failed=${counts.failed} skipped=${counts.skipped}`);
  return counts;
}
